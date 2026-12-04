import { Inject, Injectable } from '@nestjs/common';
import type {
  ActionAdapter,
  HealthCheckResult,
  RecommendationStatus,
  RemediationPlan,
} from '@forgeflow/contracts';
import {
  approvalVotes,
  automationRuns,
  incidents,
  recommendations,
  remediationActions,
  type AutomationRunRow,
  type DatabaseHandle,
  type DbExecutor,
  type RecommendationRow,
} from '@forgeflow/database';
import { NonRetryableError, type StepInfo } from '@forgeflow/workflow-engine';
import { and, eq, sql } from 'drizzle-orm';
import { CLOCK, DATABASE } from '../../common/constants/injection-tokens.js';
import type { Clock } from '../../common/types/clock.types.js';
import type {
  ActionExecution,
  ActionOutcome,
  DeploymentActionAdapter,
  ExecutionResult,
  FollowResult,
  ValidationResult,
} from '../../common/types/remediation.types.js';
import { ActionError } from '../../common/utils/remediation-errors.util.js';
import { AuditService } from '../audit/audit.service.js';
import { IncidentsService } from '../incidents/incidents.service.js';
import { AutomationSettingsService } from './automation-settings.service.js';
import { GithubActionsAdapterService } from './github-actions-adapter.service.js';
import { HealthChecksService } from './health-checks.service.js';
import { approvalOf, RecommendationsService } from './recommendations.service.js';
import { RemediationPlansService } from './remediation-plans.service.js';
import { SimulatedAdapterService } from './simulated-adapter.service.js';
import { WebhookAdapterService } from './webhook-adapter.service.js';

/**
 * The steps of the remediation workflow (RemediationWorkflowService), each in its own
 * transaction(s) and safe to run again: a step that died half-way is run again by another worker
 * with the same idempotency key, and every write checks the state it moves from.
 */
@Injectable()
export class RemediationExecutionService {
  private readonly adapters: Record<ActionAdapter, DeploymentActionAdapter>;

  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IncidentsService) private readonly incidents: IncidentsService,
    @Inject(RecommendationsService) private readonly recommendations: RecommendationsService,
    @Inject(RemediationPlansService) private readonly plans: RemediationPlansService,
    @Inject(AutomationSettingsService) private readonly settings: AutomationSettingsService,
    @Inject(HealthChecksService) private readonly health: HealthChecksService,
    @Inject(GithubActionsAdapterService) github: GithubActionsAdapterService,
    @Inject(WebhookAdapterService) webhook: WebhookAdapterService,
    @Inject(SimulatedAdapterService) simulated: SimulatedAdapterService,
  ) {
    this.adapters = { github_actions: github, webhook, simulated };
  }

  /**
   * "validate": the recommendation is still to be done, its target the tenant's and the policy
   * allows it now; otherwise it ends here (blocked). Votes may already be in: the API takes them
   * whether or not a worker has started the run.
   */
  async validate(organizationId: string, recommendationId: string): Promise<ValidationResult> {
    return this.database.withTenant({ organizationId }, async (tx): Promise<ValidationResult> => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      // Gone with its incident.
      if (!recommendation) return { status: 'cancelled' };
      if (recommendation.status !== 'awaiting_approval' && recommendation.status !== 'approved') {
        return { status: finalOf(recommendation.status) };
      }
      const approval = await approvalOf(tx, recommendation.id);
      const problem = await this.startProblem(tx, recommendation);
      if (problem) {
        await this.recommendations.close(tx, recommendation, 'blocked', problem, 'system', false);
        return { status: 'blocked' };
      }
      const plan = recommendation.plan as unknown as RemediationPlan;
      return {
        status: 'ok',
        expiresAt: approval.expiresAt.toISOString(),
        verification: plan.verification,
        adapter: recommendation.adapter,
      };
    });
  }

  /** What stops a remediation from going ahead at all: the kill switches, the action, the target. */
  private async startProblem(
    tx: DbExecutor,
    recommendation: RecommendationRow,
  ): Promise<string | null> {
    const organizationId = recommendation.organizationId;
    const killSwitch = await this.settings.killSwitchProblem(tx, organizationId);
    if (killSwitch) return killSwitch.message;
    const [incident] = await tx
      .select()
      .from(incidents)
      .where(eq(incidents.id, recommendation.incidentId));
    if (!incident || incident.status === 'resolved') return 'The incident was resolved meanwhile.';
    if (incident.projectId !== recommendation.projectId) return 'The target is not the incident’s.';
    return null;
  }

  /**
   * After a wake-up (a vote that decided, a cancel, the deadline): what the approval says now.
   * One still pending past its time is closed here as expired.
   */
  async decision(
    organizationId: string,
    recommendationId: string,
  ): Promise<'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'blocked'> {
    const expired = await this.recommendations.expireIfDue(organizationId, recommendationId);
    if (expired) return 'expired';
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [recommendation] = await tx
        .select()
        .from(recommendations)
        .where(eq(recommendations.id, recommendationId));
      if (!recommendation) return 'cancelled';
      switch (recommendation.status) {
        case 'awaiting_approval':
          return 'pending';
        case 'approved':
        case 'executing':
        case 'verifying':
          return 'approved';
        case 'rejected':
        case 'expired':
        case 'cancelled':
        case 'blocked':
          return recommendation.status;
        case 'succeeded':
        case 'failed':
          return 'cancelled';
      }
    });
  }

  /**
   * "revalidate", right before executing: the approval is not a permanent authorization, so
   * everything is checked again as it is now (RemediationPlansService.revalidate). Anything but
   * "ok": it was blocked here, or ended meanwhile (cancelled).
   */
  async revalidate(
    organizationId: string,
    recommendationId: string,
  ): Promise<'ok' | ReturnType<typeof finalOf>> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      if (!recommendation) return 'cancelled';
      // A retry of a run that got further: nothing to check again.
      if (recommendation.status === 'executing' || recommendation.status === 'verifying') {
        return 'ok';
      }
      if (recommendation.status !== 'approved') return finalOf(recommendation.status);
      const approval = await approvalOf(tx, recommendation.id);
      const [incident] = await tx
        .select()
        .from(incidents)
        .where(eq(incidents.id, recommendation.incidentId));
      const problems = await this.plans.revalidate(tx, recommendation, approval, incident!);
      if (problems.length > 0) {
        await this.recommendations.close(
          tx,
          recommendation,
          'blocked',
          problems[0]!.message,
          'system',
          false,
        );
        return 'blocked';
      }
      return 'ok';
    });
  }

  /**
   * "execute": carries the approved plan out through its adapter, with the step's idempotency
   * key. The automation run (one per key) is written before the adapter is called, so an attempt
   * after a crash knows one came before it: it looks for what that one started (when the
   * adapter can tell) and otherwise calls again with the same key, for the other side to
   * deduplicate. The kill switch is checked again at every attempt.
   */
  async execute(
    organizationId: string,
    recommendationId: string,
    info: Pick<StepInfo, 'idempotencyKey' | 'attempt' | 'signal'>,
  ): Promise<ExecutionResult> {
    const prepared = await this.database.withTenant({ organizationId }, async (tx) => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      if (!recommendation) return { stop: 'cancelled' as const };
      if (recommendation.status !== 'approved' && recommendation.status !== 'executing') {
        return { stop: finalOf(recommendation.status) };
      }
      const killSwitch = await this.settings.killSwitchProblem(tx, organizationId);
      if (killSwitch) {
        if (recommendation.status === 'approved') {
          await this.recommendations.close(
            tx,
            recommendation,
            'blocked',
            killSwitch.message,
            'system',
            false,
          );
          return { stop: 'blocked' as const };
        }
        throw new NonRetryableError(
          `${killSwitch.message} It was turned on while the action was being carried out: whether the first attempt took effect is not known.`,
        );
      }
      const inserted = await tx
        .insert(automationRuns)
        .values({
          organizationId,
          recommendationId,
          idempotencyKey: info.idempotencyKey,
          actionType: recommendation.actionType,
          adapter: recommendation.adapter,
          status: 'executing',
        })
        .onConflictDoNothing()
        .returning();
      let run = inserted[0];
      if (run) {
        await tx
          .update(recommendations)
          .set({ status: 'executing' })
          .where(eq(recommendations.id, recommendation.id));
        await this.incidents.noteRemediation(
          tx,
          recommendation.incidentId,
          'remediation.executing',
          null,
          {
            recommendationId,
            title: recommendation.title,
            adapter: recommendation.adapter,
            automationRunId: run.id,
          },
        );
        await this.audit.record(tx, {
          organizationId,
          actor: 'system',
          action: 'remediation.started',
          target: { type: 'automation_run', id: run.id },
          metadata: {
            recommendation: recommendationId,
            title: recommendation.title,
            adapter: recommendation.adapter,
            idempotencyKey: info.idempotencyKey,
          },
        });
      } else {
        [run] = await tx
          .update(automationRuns)
          .set({ attempts: sql`${automationRuns.attempts} + 1` })
          .where(
            and(
              eq(automationRuns.organizationId, organizationId),
              eq(automationRuns.idempotencyKey, info.idempotencyKey),
            ),
          )
          .returning();
      }
      return { recommendation, run: run!, first: inserted.length > 0 };
    });
    if (prepared.stop !== undefined) return { outcome: 'stopped', status: prepared.stop };

    const { recommendation, run, first } = prepared;
    const execution: ActionExecution = {
      organizationId,
      recommendationId,
      idempotencyKey: info.idempotencyKey,
      attempt: info.attempt,
      plan: recommendation.plan as unknown as RemediationPlan,
      integrationId: await this.integrationOf(recommendation),
      signal: info.signal,
    };
    const adapter = this.adapters[recommendation.adapter];

    // An earlier attempt got an answer and recorded it, then died before the step completed.
    if (run.externalId && run.result) {
      return {
        outcome: 'executed',
        automationRunId: run.id,
        running: isRunning(run),
        externalId: run.externalId,
      };
    }
    let outcome: ActionOutcome | null = null;
    try {
      if (!first) outcome = await adapter.find(execution);
      outcome ??= await adapter.execute(execution);
    } catch (error) {
      const failure =
        error instanceof ActionError
          ? error
          : new ActionError('The action failed unexpectedly.', true);
      await this.database.withTenant({ organizationId }, (tx) =>
        tx
          .update(automationRuns)
          .set({ error: failure.message })
          .where(eq(automationRuns.id, run.id)),
      );
      if (!failure.retryable) throw new NonRetryableError(failure.message);
      throw failure;
    }

    await this.database.withTenant({ organizationId }, async (tx) => {
      await tx
        .update(automationRuns)
        .set({
          externalId: outcome.external?.id ?? null,
          externalUrl: outcome.external?.url ?? null,
          externalStatus: outcome.external?.status ?? null,
          result: { ...outcome.result, running: outcome.running },
          error: null,
        })
        .where(eq(automationRuns.id, run.id));
      await this.audit.record(tx, {
        organizationId,
        actor: 'system',
        action: 'remediation.executed',
        target: { type: 'automation_run', id: run.id },
        metadata: {
          recommendation: recommendationId,
          adapter: recommendation.adapter,
          attempts: run.attempts,
          ...(outcome.external?.url ? { url: outcome.external.url } : {}),
        },
      });
    });
    return {
      outcome: 'executed',
      automationRunId: run.id,
      running: outcome.running,
      externalId: outcome.external?.id ?? null,
    };
  }

  /** A look at a running action (a GitHub Actions run); past its time limit it has failed. */
  async follow(organizationId: string, recommendationId: string): Promise<FollowResult> {
    const { recommendation, run } = await this.current(organizationId, recommendationId);
    const plan = recommendation.plan as unknown as RemediationPlan;
    const execution: ActionExecution = {
      organizationId,
      recommendationId,
      idempotencyKey: run.idempotencyKey,
      attempt: 1,
      plan,
      integrationId: await this.integrationOf(recommendation),
      signal: AbortSignal.timeout(30_000),
    };
    let progress;
    try {
      progress = await this.adapters[recommendation.adapter].progress(execution, run.externalId!);
    } catch (error) {
      if (error instanceof ActionError && !error.retryable) {
        return { done: true, succeeded: false, detail: error.message };
      }
      throw error;
    }
    await this.database.withTenant({ organizationId }, (tx) =>
      tx
        .update(automationRuns)
        .set({ externalStatus: progress.status, externalUrl: progress.url ?? run.externalUrl })
        .where(eq(automationRuns.id, run.id)),
    );
    if (progress.done)
      return { done: true, succeeded: progress.succeeded, detail: progress.detail };
    const timeoutMinutes =
      plan.request.kind === 'github_dispatch' ? plan.request.timeoutMinutes : 30;
    if (this.now().getTime() - run.startedAt.getTime() > timeoutMinutes * 60_000) {
      return {
        done: true,
        succeeded: false,
        detail: `The run did not finish within ${timeoutMinutes} minutes.`,
      };
    }
    return { done: false, succeeded: false, detail: progress.detail };
  }

  /** "verifying": the action is done; health checks follow. */
  async startVerifying(organizationId: string, recommendationId: string): Promise<void> {
    await this.database.withTenant({ organizationId }, async (tx) => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      if (!recommendation || recommendation.status !== 'executing') return;
      await tx
        .update(recommendations)
        .set({ status: 'verifying' })
        .where(eq(recommendations.id, recommendation.id));
      await tx
        .update(automationRuns)
        .set({ status: 'verifying' })
        .where(
          and(
            eq(automationRuns.recommendationId, recommendation.id),
            eq(automationRuns.status, 'executing'),
          ),
        );
      await this.incidents.noteRemediation(
        tx,
        recommendation.incidentId,
        'remediation.verifying',
        null,
        { recommendationId, title: recommendation.title },
      );
    });
  }

  /** Health check number `index`, recorded on the automation run. */
  async check(
    organizationId: string,
    recommendationId: string,
    index: number,
    signal: AbortSignal,
  ): Promise<HealthCheckResult> {
    const { recommendation, run } = await this.current(organizationId, recommendationId);
    const plan = recommendation.plan as unknown as RemediationPlan;
    const result = await this.health.check(
      organizationId,
      recommendation.incidentId,
      plan.verification,
      signal,
    );
    const check: HealthCheckResult = { index, ...result, at: this.now().toISOString() };
    await this.database.withTenant({ organizationId }, (tx) =>
      tx
        .update(automationRuns)
        .set({
          // Once per index, whatever the retries.
          checks: sql`(SELECT coalesce(jsonb_agg(c), '[]'::jsonb) FROM jsonb_array_elements(${automationRuns.checks}) c WHERE (c ->> 'index')::int <> ${index}) || ${JSON.stringify([check])}::jsonb`,
        })
        .where(eq(automationRuns.id, run.id)),
    );
    return check;
  }

  /** Recovered: the remediation succeeded and the incident is resolved. */
  async succeed(organizationId: string, recommendationId: string): Promise<void> {
    await this.database.withTenant({ organizationId }, async (tx) => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      if (!recommendation || recommendation.status !== 'verifying') return;
      const finishedAt = new Date();
      await tx
        .update(recommendations)
        .set({ status: 'succeeded', statusReason: null, finishedAt })
        .where(eq(recommendations.id, recommendation.id));
      const [run] = await tx
        .update(automationRuns)
        .set({ status: 'succeeded', finishedAt, error: null })
        .where(eq(automationRuns.recommendationId, recommendation.id))
        .returning();
      await this.incidents.noteRemediation(
        tx,
        recommendation.incidentId,
        'remediation.succeeded',
        null,
        { recommendationId, title: recommendation.title },
      );
      await this.audit.record(tx, {
        organizationId,
        actor: 'system',
        action: 'remediation.succeeded',
        target: { type: 'automation_run', id: run?.id ?? recommendation.id },
        metadata: { recommendation: recommendationId, title: recommendation.title },
      });
      await this.incidents.resolveByRemediation(tx, recommendation.incidentId, {
        recommendationId,
        title: recommendation.title,
      });
    });
  }

  /**
   * Failed (the action, or the environment did not recover): the incident stays open, and the
   * people of its notification rules, who proposed and who approved are told (escalation).
   */
  async fail(organizationId: string, recommendationId: string, reason: string): Promise<void> {
    await this.database.withTenant({ organizationId }, async (tx) => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      if (
        !recommendation ||
        (recommendation.status !== 'executing' && recommendation.status !== 'verifying')
      ) {
        return;
      }
      const finishedAt = new Date();
      await tx
        .update(recommendations)
        .set({ status: 'failed', statusReason: reason, finishedAt })
        .where(eq(recommendations.id, recommendation.id));
      const [run] = await tx
        .update(automationRuns)
        .set({ status: 'failed', finishedAt, error: reason })
        .where(eq(automationRuns.recommendationId, recommendation.id))
        .returning();
      await this.incidents.noteRemediation(
        tx,
        recommendation.incidentId,
        'remediation.failed',
        null,
        { recommendationId, title: recommendation.title, reason },
      );
      await this.audit.record(tx, {
        organizationId,
        actor: 'system',
        action: 'remediation.failed',
        target: { type: 'automation_run', id: run?.id ?? recommendation.id },
        metadata: { recommendation: recommendationId, title: recommendation.title, reason },
      });
      const approval = await approvalOf(tx, recommendation.id);
      const voters = await tx
        .select({ userId: approvalVotes.userId })
        .from(approvalVotes)
        .where(
          and(
            eq(approvalVotes.approvalRequestId, approval.id),
            eq(approvalVotes.decision, 'approve'),
          ),
        );
      const people = [recommendation.requestedBy, ...voters.map((v) => v.userId)].filter(
        (id): id is string => id !== null,
      );
      await this.incidents.escalate(tx, recommendation.incidentId, people);
    });
  }

  /**
   * The run stopped on something else than the remediation's own outcome (cancelled from the
   * Workflows page, a step out of attempts): a remediation that had not run is cancelled, one
   * under way fails (and escalates). Returns where it ended.
   */
  async abort(
    organizationId: string,
    recommendationId: string,
    reason: string,
  ): Promise<RecommendationStatus> {
    const status = await this.database.withTenant({ organizationId }, async (tx) => {
      const recommendation = await lock(tx, organizationId, recommendationId);
      if (!recommendation) return 'cancelled' as const;
      if (recommendation.status === 'awaiting_approval' || recommendation.status === 'approved') {
        await this.recommendations.close(tx, recommendation, 'cancelled', reason, 'system', false);
        return 'cancelled' as const;
      }
      return recommendation.status;
    });
    if (status === 'executing' || status === 'verifying') {
      await this.fail(organizationId, recommendationId, reason);
      return 'failed';
    }
    return status;
  }

  private async current(
    organizationId: string,
    recommendationId: string,
  ): Promise<{ recommendation: RecommendationRow; run: AutomationRunRow }> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [recommendation] = await tx
        .select()
        .from(recommendations)
        .where(eq(recommendations.id, recommendationId));
      const [run] = await tx
        .select()
        .from(automationRuns)
        .where(eq(automationRuns.recommendationId, recommendationId));
      if (!recommendation || !run) throw new NonRetryableError('The remediation is gone.');
      return { recommendation, run };
    });
  }

  /** The integration the action goes through (null when simulated, or the action is gone). */
  private async integrationOf(recommendation: RecommendationRow): Promise<string | null> {
    if (recommendation.adapter === 'simulated' || !recommendation.actionId) return null;
    const [action] = await this.database.withTenant(
      { organizationId: recommendation.organizationId },
      (tx) =>
        tx
          .select({ integrationId: remediationActions.integrationId })
          .from(remediationActions)
          .where(eq(remediationActions.id, recommendation.actionId!)),
    );
    return action?.integrationId ?? null;
  }
}

async function lock(
  tx: DbExecutor,
  organizationId: string,
  recommendationId: string,
): Promise<RecommendationRow | undefined> {
  const [row] = await tx
    .select()
    .from(recommendations)
    .where(
      and(
        eq(recommendations.organizationId, organizationId),
        eq(recommendations.id, recommendationId),
      ),
    )
    .for('update');
  return row;
}

/** Where a recommendation that will not run ended, for the workflow's output. */
function finalOf(
  status: RecommendationStatus,
): 'cancelled' | 'rejected' | 'expired' | 'blocked' | 'succeeded' | 'failed' {
  switch (status) {
    case 'rejected':
    case 'expired':
    case 'blocked':
    case 'succeeded':
    case 'failed':
      return status;
    default:
      return 'cancelled';
  }
}

/** Whether the recorded outcome of an execution is still running over there. */
function isRunning(run: AutomationRunRow): boolean {
  return (run.result as { running?: unknown } | null)?.running === true;
}
