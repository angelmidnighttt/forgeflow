import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { Attributes } from '@opentelemetry/api';
import type { DatabaseHandle } from '@forgeflow/database';
import {
  WorkflowWorker,
  type ClaimedRun,
  type RunOutcome,
  type RunSettledInfo,
  type StepSettledInfo,
  type WorkflowObserver,
} from '@forgeflow/workflow-engine';
import { API_ENV, DATABASE } from '../../common/constants/injection-tokens.js';
import {
  serveWorkflowMetrics,
  type WorkflowMetrics,
} from '../../common/utils/workflow-metrics.util.js';
import type { ApiEnv } from '../../config/env.js';
import { ErrorReporterService } from '../ops/error-reporter.service.js';
import { RemediationWorkflowService } from '../remediation/remediation-workflow.service.js';
import { InvestigationWorkflowService } from '../telemetry/investigation-workflow.service.js';

/** The compose healthcheck reads its age (as the outbox worker's). */
export const WORKFLOW_ALIVE_FILE = join(tmpdir(), 'forgeflow-workflow-worker.alive');

/** Runs ended this way are reported to the operators (by email, throttled). */
const REPORTED = new Set([
  'non_determinism',
  'too_many_claims',
  'output_too_large',
  'error',
  'step_failed',
  'deadline_exceeded',
]);

/**
 * The workflow worker process (workflow-worker.ts): executes ForgeFlow's workflows with the
 * durable engine (packages/workflow-engine), logs what happens to runs, emails the operators
 * when one fails, and serves Prometheus metrics (WORKFLOW_METRICS_PORT): runs by state, queue
 * lag, step durations and retries, lost leases, non-determinism, finished runs by status.
 */
@Injectable()
export class WorkflowWorkerService implements OnApplicationShutdown {
  private readonly logger = new Logger(WorkflowWorkerService.name);
  private readonly worker: WorkflowWorker;
  private readonly metrics: WorkflowMetrics | undefined;
  private alive: NodeJS.Timeout | undefined;

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(DATABASE) database: DatabaseHandle,
    @Inject(ErrorReporterService) private readonly reporter: ErrorReporterService,
    @Inject(InvestigationWorkflowService) investigation: InvestigationWorkflowService,
    @Inject(RemediationWorkflowService) remediation: RemediationWorkflowService,
  ) {
    // Read at each scrape, once the worker below exists.
    this.metrics =
      env.WORKFLOW_METRICS_PORT === 0
        ? undefined
        : serveWorkflowMetrics(env.WORKFLOW_METRICS_PORT, () => this.worker.store.stats());
    this.metrics?.ready.catch((error: unknown) =>
      this.logger.error({ err: error }, 'Workflow metrics could not listen'),
    );
    this.worker = new WorkflowWorker({
      pool: database.pool,
      workflows: [investigation.workflow as never, remediation.workflow as never],
      // All the queues of these workflows unless WORKFLOW_QUEUES names some (a worker per queue).
      ...(env.WORKFLOW_QUEUES.length ? { queues: env.WORKFLOW_QUEUES } : {}),
      leaseSeconds: env.WORKFLOW_LEASE_SECONDS,
      concurrency: env.WORKFLOW_CONCURRENCY,
      retentionDays: env.WORKFLOW_RETENTION_DAYS,
      // Evidence of a busy log query can be a few hundred kilobytes.
      maxOutputBytes: 1024 * 1024,
      observer: this.observer(),
    });
  }

  async start(): Promise<void> {
    await this.worker.start();
    // Touched while the process runs its loop; the healthcheck fails when it goes stale.
    const beat = () => void writeFile(WORKFLOW_ALIVE_FILE, '').catch(() => undefined);
    beat();
    this.alive = setInterval(beat, 5_000);
    this.logger.log(`Workflow worker started (concurrency ${this.env.WORKFLOW_CONCURRENCY})`);
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.alive);
    await this.worker.stop(20_000);
    await this.metrics?.shutdown();
    this.logger.log('Workflow worker stopped');
  }

  private observer(): WorkflowObserver {
    const metrics = this.metrics;
    return {
      runClaimed: (run: ClaimedRun) => {
        if (run.reclaimed) {
          metrics?.leaseLost.add(1, { workflow: run.workflowName });
          this.logger.warn(
            { runId: run.id, workflow: run.workflowName, claims: run.claimCount },
            'Took over a workflow run whose lease had run out',
          );
        }
      },
      stepSettled: (run: ClaimedRun, step: StepSettledInfo) => {
        const labels: Attributes = {
          workflow: run.workflowName,
          kind: step.kind,
          outcome: step.status,
        };
        metrics?.stepDuration.record(step.durationMs / 1000, labels);
        if (step.status === 'retry') metrics?.stepRetries.add(1, { workflow: run.workflowName });
        if (step.status !== 'completed') {
          this.logger.warn(
            { runId: run.id, stepKey: step.key, attempt: step.attempt, err: step.error },
            step.status === 'retry' ? 'Workflow step failed; retrying' : 'Workflow step failed',
          );
        }
      },
      runSettled: (run: ClaimedRun, outcome: RunOutcome, info: RunSettledInfo) => {
        const fields = {
          runId: run.id,
          workflow: run.workflowName,
          version: run.workflowVersion,
          leaseToken: run.leaseToken,
          outcome,
          ms: Math.round(info.durationMs),
        };
        if (outcome === 'completed' || outcome === 'failed' || outcome === 'cancelled') {
          metrics?.finished.add(1, { workflow: run.workflowName, status: outcome });
        }
        if (outcome === 'lease_lost') {
          this.logger.warn(fields, 'Lost the lease of a workflow run; another worker has it');
          return;
        }
        if (outcome !== 'failed') {
          this.logger.log(fields, `Workflow run ${outcome}`);
          return;
        }
        const type = typeof info.error?.type === 'string' ? info.error.type : 'error';
        if (type === 'non_determinism')
          metrics?.nondeterminism.add(1, { workflow: run.workflowName });
        this.logger.error({ ...fields, error: info.error }, 'Workflow run failed');
        if (REPORTED.has(type)) {
          const error = new Error(String(info.error?.message ?? type));
          error.name = `Workflow${type.replace(/(^|_)(\w)/g, (_, __, c: string) => c.toUpperCase())}`;
          this.reporter.report(error, {
            kind: 'workflow',
            process: 'workflow-worker',
            workflow: run.workflowName,
            runId: run.id,
            organizationId: run.organizationId,
            attempts: run.claimCount,
          });
        }
      },
      workerError: (message: string, error: unknown) => {
        this.logger.warn({ err: error }, message);
      },
    };
  }
}
