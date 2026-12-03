import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  WorkflowRun,
  WorkflowRunDetail,
  WorkflowRunPage,
  WorkflowRunQuery,
} from '@forgeflow/contracts';
import {
  wfEvents,
  wfRuns,
  wfSignals,
  wfSteps,
  type DatabaseHandle,
  type RunRow,
} from '@forgeflow/database';
import {
  cancelWorkflow,
  retryWorkflow,
  signalWorkflow,
  type CancelOutcome,
  type RetryOutcome,
  type SignalOutcome,
} from '@forgeflow/workflow-engine';
import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import { redactForDisplay } from '../../common/utils/redact-json.util.js';
import { AuditService } from '../audit/audit.service.js';

const iso = (date: Date | null) =>
  date && Number.isFinite(date.getTime()) ? date.toISOString() : null;

/** A position in the list (created_at, id descending); created_at at microsecond precision. */
function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`).toString('base64url');
}
function decodeCursor(cursor: string): { at: string; id: string } | null {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|(.{1,200})$/.exec(text);
  return match ? { at: match[1]!, id: match[2]! } : null;
}

function toRun(row: RunRow): WorkflowRun {
  return {
    id: row.id,
    workflow: row.workflowName,
    version: row.workflowVersion,
    queue: row.queue,
    status: row.status,
    waitingFor: row.waitingFor,
    // 'infinity' (waiting for a signal without timeout) reads as an invalid Date.
    availableAt: ['pending', 'sleeping', 'waiting'].includes(row.status)
      ? iso(row.availableAt)
      : null,
    cancelRequested: row.cancelRequested,
    claimCount: row.claimCount,
    error: row.error ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: iso(row.finishedAt),
  };
}

/**
 * The organization's workflow runs, for its managers: read under row-level security, and steered
 * (cancel, retry, signal) through the engine's tenant functions, every action audited.
 */
@Injectable()
export class WorkflowsService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(
    organizationId: string,
    query: WorkflowRunQuery,
  ): Promise<WorkflowRunPage | 'invalid_cursor'> {
    const position = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (position === null) return 'invalid_cursor';
    return this.database.withTenant({ organizationId }, async (tx) => {
      const at = sql<string>`to_char(${wfRuns.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const rows = await tx
        .select({ run: wfRuns, at })
        .from(wfRuns)
        .where(
          and(
            eq(wfRuns.organizationId, organizationId),
            query.status ? eq(wfRuns.status, query.status) : undefined,
            query.workflow ? eq(wfRuns.workflowName, query.workflow) : undefined,
            position
              ? sql`(${wfRuns.createdAt}, ${wfRuns.id}) < (${position.at}::timestamptz, ${position.id})`
              : undefined,
          ),
        )
        .orderBy(desc(wfRuns.createdAt), desc(wfRuns.id))
        .limit(query.limit + 1);
      const counts = await tx
        .select({ status: wfRuns.status, n: count() })
        .from(wfRuns)
        .where(eq(wfRuns.organizationId, organizationId))
        .groupBy(wfRuns.status);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        runs: page.map((r) => toRun(r.run)),
        counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        nextCursor: rows.length > query.limit && last ? encodeCursor(last.at, last.run.id) : null,
      };
    });
  }

  async get(organizationId: string, runId: string): Promise<WorkflowRunDetail | undefined> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [run] = await tx
        .select()
        .from(wfRuns)
        .where(and(eq(wfRuns.organizationId, organizationId), eq(wfRuns.id, runId)));
      if (!run) return undefined;
      const steps = await tx
        .select()
        .from(wfSteps)
        .where(eq(wfSteps.runId, runId))
        .orderBy(asc(wfSteps.seq));
      const events = await tx
        .select()
        .from(wfEvents)
        .where(eq(wfEvents.runId, runId))
        .orderBy(desc(wfEvents.id))
        .limit(200);
      const signals = await tx
        .select()
        .from(wfSignals)
        .where(eq(wfSignals.runId, runId))
        .orderBy(asc(wfSignals.id));
      const summary = toRun(run);
      // The engine keeps why a run was cancelled on its cancel_requested event, not in the run's
      // error ({ type: 'cancelled', reason: null }): show it there, where the page looks.
      const reason = events.find((e) => e.type === 'cancel_requested')?.data?.reason;
      if (
        summary.status === 'cancelled' &&
        summary.error?.reason == null &&
        typeof reason === 'string'
      ) {
        summary.error = { ...summary.error, type: 'cancelled', reason };
      }
      return {
        ...summary,
        input: redactForDisplay(run.input).value,
        output: redactForDisplay(run.output).value,
        steps: steps.map((s) => {
          const output = redactForDisplay(s.output);
          return {
            key: s.stepKey,
            seq: s.seq,
            kind: s.kind,
            status: s.status,
            attempts: s.attempts,
            output: output.value,
            truncated: output.truncated,
            error: s.error ?? null,
            wakeAt: iso(s.wakeAt),
            startedAt: iso(s.startedAt),
            finishedAt: iso(s.finishedAt),
          };
        }),
        events: events.reverse().map((e) => ({
          type: e.type,
          data: e.data ?? null,
          at: e.at.toISOString(),
        })),
        signals: signals.map((g) => ({
          name: g.name,
          dedupKey: g.dedupKey,
          payload: redactForDisplay(g.payload, 1_000).value,
          consumedBy: g.consumedBy,
          createdAt: g.createdAt.toISOString(),
        })),
      };
    });
  }

  async cancel(
    actor: AuditActor,
    organizationId: string,
    runId: string,
    reason: string | null,
  ): Promise<CancelOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const outcome = await cancelWorkflow(tx, runId, reason);
      if (outcome === 'requested') {
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'workflow.cancel_requested',
          target: { type: 'workflow_run', id: runId },
          metadata: { run: runId, reason },
        });
      }
      return outcome;
    });
  }

  async retry(actor: AuditActor, organizationId: string, runId: string): Promise<RetryOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const outcome = await retryWorkflow(tx, runId);
      if (outcome === 'retried') {
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'workflow.retried',
          target: { type: 'workflow_run', id: runId },
          metadata: { run: runId },
        });
      }
      return outcome;
    });
  }

  async signal(
    actor: AuditActor,
    organizationId: string,
    runId: string,
    name: string,
    payload: unknown,
  ): Promise<SignalOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const outcome = await signalWorkflow(tx, runId, name, payload ?? null, {
        dedupKey: `manual:${randomUUID()}`,
      });
      if (outcome === 'sent') {
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'workflow.signal_sent',
          target: { type: 'workflow_run', id: runId },
          metadata: { run: runId, signal: name },
        });
      }
      return outcome;
    });
  }
}
