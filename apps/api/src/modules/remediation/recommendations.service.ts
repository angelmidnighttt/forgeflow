import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  FINAL_RECOMMENDATION_STATUSES,
  can,
  type AutomationRun,
  type CancelRecommendationRequest,
  type CreateRecommendationRequest,
  type HealthCheckResult,
  type PolicyProblem,
  type Recommendation,
  type RecommendationDetail,
  type RecommendationPage,
  type RecommendationQuery,
  type RecommendationStatus,
  type RemediationPlan,
} from '@forgeflow/contracts';
import {
  approvalRequests,
  approvalVotes,
  automationRuns,
  environments,
  idempotencyKeys,
  incidents,
  projects,
  recommendations,
  users,
  type ApprovalRequestRow,
  type AutomationRunRow,
  type DatabaseHandle,
  type DbExecutor,
  type EnvironmentRow,
  type IncidentRow,
  type RecommendationRow,
  type RemediationActionRow,
} from '@forgeflow/database';
import { signalWorkflow, startWorkflow } from '@forgeflow/workflow-engine';
import { and, desc, eq, gt, inArray, notInArray, sql } from 'drizzle-orm';
import { CLOCK, DATABASE } from '../../common/constants/injection-tokens.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { Clock } from '../../common/types/clock.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import type {
  CancelOutcome,
  CreateRecommendationOutcome,
  PreviewOutcome,
  ProposalProblem,
  VoteOutcome,
} from '../../common/types/remediation.types.js';
import {
  after,
  decodeCursor,
  encodeCursor,
  preciseTimestamp,
} from '../../common/utils/cursor.util.js';
import {
  planHash,
  stableStringify,
  voteProblemOf,
} from '../../common/utils/remediation-plan.util.js';
import {
  APPROVAL_SIGNAL,
  remediationConcurrencyKey,
  remediationRunId,
  remediationWorkflow,
} from '../../common/workflows/remediation.workflow.js';
import { AuditService } from '../audit/audit.service.js';
import { IncidentsService } from '../incidents/incidents.service.js';
import { AutomationSettingsService } from './automation-settings.service.js';
import { RemediationActionsService } from './remediation-actions.service.js';
import { RemediationPlansService } from './remediation-plans.service.js';

type Person = { id: string; name: string | null; email: string };
type Viewer = Pick<MembershipContext, 'userId' | 'role'>;

/** Statuses of a recommendation that has not run yet (it may still be stopped). */
const NOT_STARTED: readonly RecommendationStatus[] = ['awaiting_approval', 'approved'];

/** A vote refused: thrown to roll the vote (and its Idempotency-Key) back. */
class Refusal extends Error {
  constructor(readonly outcome: VoteOutcome) {
    super('vote refused');
  }
}

/**
 * Recommendations (proposed remediations) and their approvals. Proposing saves the plan people
 * approve, opens the approval and starts the remediation workflow, in one transaction; a vote is
 * one atomic UPDATE (spec 9.4), and the vote that decides signals the workflow in the same
 * transaction. The database is what decides: the signal only wakes the workflow up.
 */
@Injectable()
export class RecommendationsService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IncidentsService) private readonly incidents: IncidentsService,
    @Inject(RemediationPlansService) private readonly plans: RemediationPlansService,
    @Inject(RemediationActionsService) private readonly actions: RemediationActionsService,
    @Inject(AutomationSettingsService) private readonly settings: AutomationSettingsService,
  ) {}

  // ------------------------------------------------------------------------------- proposing

  /** What proposing would do (the dry-run), saving nothing. */
  async preview(
    organizationId: string,
    incidentId: string,
    body: CreateRecommendationRequest,
  ): Promise<PreviewOutcome> {
    return this.database.withTenant({ organizationId }, async (tx): Promise<PreviewOutcome> => {
      const proposal = await this.proposal(tx, organizationId, incidentId, body, null, false);
      if (proposal.status !== 'ok') return proposal;
      return {
        status: 'ok',
        preview: {
          title: proposal.title,
          plan: proposal.plan,
          policy: await this.plans.policyCheck(
            tx,
            organizationId,
            proposal.environment,
            proposal.problems,
          ),
        },
      };
    });
  }

  /**
   * Proposes a remediation: saves it with its plan, opens its approval (the policy of the
   * environment now) and starts its workflow, at most one per environment at a time.
   */
  async create(
    actor: AuditActor,
    membership: MembershipContext,
    incidentId: string,
    body: CreateRecommendationRequest,
  ): Promise<CreateRecommendationOutcome> {
    const organizationId = membership.organizationId;
    const id = randomUUID();
    return this.database.withTenant(
      { organizationId, userId: actor.userId },
      async (tx): Promise<CreateRecommendationOutcome> => {
        const proposal = await this.proposal(tx, organizationId, incidentId, body, id, true);
        if (proposal.status !== 'ok') return proposal;
        const { action, environment, incident, plan, title } = proposal;
        const started = await startWorkflow(
          tx,
          remediationWorkflow,
          { recommendationId: id },
          { id: remediationRunId(id), concurrencyKey: remediationConcurrencyKey(environment.id) },
        );
        if (started.status === 'busy') {
          const busyWith = started.activeRunId?.replace(/^remediation:/, '') ?? null;
          return { status: 'in_progress', recommendationId: busyWith };
        }
        const policy = await this.plans.approvalPolicy(tx, organizationId, environment);
        const now = this.now();
        const [row] = await tx
          .insert(recommendations)
          .values({
            id,
            organizationId,
            incidentId: incident.id,
            projectId: action.projectId,
            environmentId: environment.id,
            actionId: action.id,
            actionType: action.actionType,
            adapter: action.adapter,
            actionName: action.name,
            parameters: body.parameters,
            plan: plan as unknown as Record<string, unknown>,
            planHash: planHash(plan),
            title,
            rationale: body.rationale || null,
            source: 'manual',
            status: 'awaiting_approval',
            requestedBy: actor.userId,
            workflowRunId: remediationRunId(id),
          })
          .returning();
        if (!row) throw new Error('Recommendation insert returned no row');
        await tx.insert(approvalRequests).values({
          organizationId,
          recommendationId: id,
          requiredApprovals: policy.requiredApprovals,
          approverRoles: policy.approverRoles,
          allowSelfApproval: policy.allowSelfApproval,
          requestedBy: actor.userId,
          expiresAt: new Date(now.getTime() + policy.approvalTtlMinutes * 60_000),
        });
        await this.incidents.noteRemediation(
          tx,
          incident.id,
          'remediation.proposed',
          actor.userId,
          {
            recommendationId: id,
            title,
            action: action.name,
            environment: environment.name,
            requiredApprovals: policy.requiredApprovals,
          },
        );
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'recommendation.created',
          target: { type: 'recommendation', id },
          metadata: {
            title,
            incident: incident.title,
            action: action.name,
            type: action.actionType,
            adapter: action.adapter,
            environment: environment.name,
            requiredApprovals: policy.requiredApprovals,
          },
        });
        const detail = await this.detail(tx, organizationId, membership, id);
        return { status: 'created', recommendation: detail! };
      },
    );
  }

  /** Checks a proposal and makes its plan. */
  private async proposal(
    tx: DbExecutor,
    organizationId: string,
    incidentId: string,
    body: CreateRecommendationRequest,
    recommendationId: string | null,
    strict: boolean,
  ): Promise<
    | {
        status: 'ok';
        incident: IncidentRow;
        action: RemediationActionRow;
        environment: EnvironmentRow;
        plan: RemediationPlan;
        title: string;
        problems: PolicyProblem[];
      }
    | ProposalProblem
  > {
    const [incident] = await tx
      .select()
      .from(incidents)
      .where(and(eq(incidents.organizationId, organizationId), eq(incidents.id, incidentId)));
    if (!incident) return { status: 'incident_not_found' };
    if (incident.status === 'resolved') return { status: 'incident_resolved' };
    const action = await this.actions.find(tx, organizationId, body.actionId);
    // Only an action of the incident's project, and of its environment when it has one.
    if (
      !action ||
      action.projectId !== incident.projectId ||
      (incident.environmentId !== null && action.environmentId !== incident.environmentId)
    ) {
      return { status: 'action_not_found' };
    }
    const [environment] = await tx
      .select()
      .from(environments)
      .where(eq(environments.id, action.environmentId));
    if (!environment) return { status: 'action_not_found' };
    const problems = await this.plans.actionProblems(tx, organizationId, action);
    if (strict) {
      const killSwitch = await this.settings.killSwitchProblem(tx, organizationId);
      if (killSwitch) return { status: 'kill_switch', message: killSwitch.message };
      if (!action.enabled) return { status: 'action_disabled' };
      const other = problems.find((p) => p.code !== 'action_disabled');
      if (other) return { status: 'invalid', path: 'actionId', message: other.message };
    }
    const built = await this.plans.buildPlan(tx, {
      organizationId,
      action,
      incident,
      environment,
      parameters: body.parameters,
      recommendationId,
    });
    if (!built.ok) return { status: 'invalid', path: built.path, message: built.message };
    return {
      status: 'ok',
      incident,
      action,
      environment,
      plan: built.plan,
      title: built.title,
      problems,
    };
  }

  // ---------------------------------------------------------------------------------- voting

  /**
   * Approves or rejects, once per person, with the request's Idempotency-Key: the same request
   * again gives the same answer and casts nothing more. The vote and the approval's move happen
   * in one conditional UPDATE: of concurrent votes, exactly one turns it approved (or rejected),
   * and that one signals the workflow in the same transaction.
   */
  async vote(
    actor: AuditActor,
    membership: MembershipContext,
    recommendationId: string,
    decision: 'approve' | 'reject',
    comment: string | undefined,
    key: string,
  ): Promise<VoteOutcome> {
    const organizationId = membership.organizationId;
    const requestHash = createHash('sha256')
      .update(stableStringify({ decision, comment: comment ?? null }))
      .digest('hex');
    const scope = `recommendation.vote:${recommendationId}:${actor.userId}`;
    try {
      return await this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<VoteOutcome> => {
          // A concurrent request with the same key waits here until this one commits.
          const [claimed] = await tx
            .insert(idempotencyKeys)
            .values({ organizationId, scope, key, requestHash })
            .onConflictDoNothing()
            .returning({ id: idempotencyKeys.id });
          if (!claimed) {
            const [earlier] = await tx
              .select()
              .from(idempotencyKeys)
              .where(
                and(
                  eq(idempotencyKeys.organizationId, organizationId),
                  eq(idempotencyKeys.scope, scope),
                  eq(idempotencyKeys.key, key),
                ),
              );
            if (!earlier?.resourceId || earlier.requestHash !== requestHash) {
              return { status: 'key_reused' };
            }
            const detail = await this.detail(tx, organizationId, membership, recommendationId);
            return detail
              ? { status: 'replayed', recommendation: detail }
              : { status: 'not_found' };
          }

          const [recommendation] = await tx
            .select()
            .from(recommendations)
            .where(
              and(
                eq(recommendations.organizationId, organizationId),
                eq(recommendations.id, recommendationId),
              ),
            );
          if (!recommendation) throw new Refusal({ status: 'not_found' });
          const approval = await approvalOf(tx, recommendation.id);
          const [mine] = await tx
            .select({ id: approvalVotes.id })
            .from(approvalVotes)
            .where(
              and(
                eq(approvalVotes.approvalRequestId, approval.id),
                eq(approvalVotes.userId, actor.userId),
              ),
            );
          const killSwitch =
            decision === 'approve'
              ? await this.settings.killSwitchProblem(tx, organizationId)
              : null;
          const problem = voteProblemOf({
            status: approval.status,
            expiresAt: approval.expiresAt,
            now: this.now(),
            alreadyVoted: mine !== undefined,
            voterId: actor.userId,
            voterRole: membership.role,
            requestedBy: recommendation.requestedBy,
            allowSelfApproval: approval.allowSelfApproval,
            approverRoles: approval.approverRoles,
            killSwitch: killSwitch !== null,
          });
          switch (problem) {
            case null:
              break;
            case 'not_pending':
              throw new Refusal({ status: 'closed' });
            case 'kill_switch':
              throw new Refusal({ status: 'kill_switch', message: killSwitch!.message });
            case 'self_approval':
            case 'role_not_allowed':
            case 'already_voted':
            case 'expired':
              throw new Refusal({ status: problem });
          }

          const [vote] = await tx
            .insert(approvalVotes)
            .values({
              organizationId,
              approvalRequestId: approval.id,
              userId: actor.userId,
              decision,
              role: membership.role,
              comment: comment || null,
            })
            .onConflictDoNothing()
            .returning({ id: approvalVotes.id });
          if (!vote) throw new Refusal({ status: 'already_voted' });

          // Spec 9.4: only a pending, unexpired approval moves; the row lock orders concurrent
          // votes, and each sees the others' counts.
          const moved = await tx.execute<{
            status: string;
            approvals: number;
            required_approvals: number;
          }>(
            decision === 'approve'
              ? sql`
                UPDATE approval_requests
                   SET approvals = approvals + 1,
                       version = version + 1,
                       status = CASE WHEN approvals + 1 >= required_approvals
                                     THEN 'approved' ELSE status END,
                       decided_at = CASE WHEN approvals + 1 >= required_approvals
                                         THEN now() ELSE decided_at END,
                       decided_by = CASE WHEN approvals + 1 >= required_approvals
                                         THEN ${actor.userId}::uuid ELSE decided_by END,
                       updated_at = now()
                 WHERE id = ${approval.id} AND status = 'pending' AND expires_at > now()
                RETURNING status, approvals, required_approvals`
              : sql`
                UPDATE approval_requests
                   SET status = 'rejected', version = version + 1, decided_at = now(),
                       decided_by = ${actor.userId}::uuid, updated_at = now()
                 WHERE id = ${approval.id} AND status = 'pending' AND expires_at > now()
                RETURNING status, approvals, required_approvals`,
          );
          const after = moved.rows[0];
          if (!after) {
            const [now] = await tx
              .select({ status: approvalRequests.status })
              .from(approvalRequests)
              .where(eq(approvalRequests.id, approval.id));
            throw new Refusal({ status: now?.status === 'pending' ? 'expired' : 'closed' });
          }

          const target = { type: 'recommendation' as const, id: recommendation.id };
          await this.audit.record(tx, {
            organizationId,
            actor,
            action: 'recommendation.voted',
            target,
            metadata: {
              title: recommendation.title,
              decision,
              role: membership.role,
              approvals: after.approvals,
              required: after.required_approvals,
            },
          });
          if (after.status === 'approved' || after.status === 'rejected') {
            const status = after.status;
            await tx
              .update(recommendations)
              .set(
                status === 'approved'
                  ? { status: 'approved' }
                  : { status: 'rejected', statusReason: comment || null, finishedAt: new Date() },
              )
              .where(eq(recommendations.id, recommendation.id));
            await this.incidents.noteRemediation(
              tx,
              recommendation.incidentId,
              `remediation.${status}`,
              actor.userId,
              {
                recommendationId: recommendation.id,
                title: recommendation.title,
                ...(comment ? { comment } : {}),
              },
            );
            await this.audit.record(tx, {
              organizationId,
              actor,
              action: status === 'approved' ? 'recommendation.approved' : 'recommendation.rejected',
              target,
              metadata: { title: recommendation.title, approvals: after.approvals },
            });
            await signalWorkflow(
              tx,
              recommendation.workflowRunId,
              APPROVAL_SIGNAL,
              { status },
              {
                dedupKey: `approval:${approval.id}`,
              },
            );
          } else {
            await this.incidents.noteRemediation(
              tx,
              recommendation.incidentId,
              'remediation.voted',
              actor.userId,
              {
                recommendationId: recommendation.id,
                title: recommendation.title,
                decision,
                approvals: after.approvals,
                required: after.required_approvals,
                ...(comment ? { comment } : {}),
              },
            );
          }
          await tx
            .update(idempotencyKeys)
            .set({ resourceId: vote.id })
            .where(eq(idempotencyKeys.id, claimed.id));
          const detail = await this.detail(tx, organizationId, membership, recommendation.id);
          return { status: 'voted', recommendation: detail! };
        },
      );
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // Expired but still pending (the workflow has not got to it yet): close it now.
      if (error.outcome.status === 'expired')
        await this.expireIfDue(organizationId, recommendationId);
      return error.outcome;
    }
  }

  /**
   * Cancels a remediation that has not run yet: by the person who proposed it, or an owner or
   * admin. The workflow is woken up and ends without doing anything.
   */
  async cancel(
    actor: AuditActor,
    membership: MembershipContext,
    recommendationId: string,
    body: CancelRecommendationRequest,
  ): Promise<CancelOutcome> {
    const organizationId = membership.organizationId;
    return this.database.withTenant(
      { organizationId, userId: actor.userId },
      async (tx): Promise<CancelOutcome> => {
        const [recommendation] = await tx
          .select()
          .from(recommendations)
          .where(
            and(
              eq(recommendations.organizationId, organizationId),
              eq(recommendations.id, recommendationId),
            ),
          )
          .for('update');
        if (!recommendation) return { status: 'not_found' };
        if (!canCancel(recommendation, membership)) return { status: 'not_allowed' };
        if (!NOT_STARTED.includes(recommendation.status)) return { status: 'closed' };
        await this.close(tx, recommendation, 'cancelled', body.reason || null, actor, true);
        const detail = await this.detail(tx, organizationId, membership, recommendation.id);
        return { status: 'cancelled', recommendation: detail! };
      },
    );
  }

  /** Closes an approval whose time ran out while it was pending (true: it did). */
  async expireIfDue(organizationId: string, recommendationId: string): Promise<boolean> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [recommendation] = await tx
        .select()
        .from(recommendations)
        .where(eq(recommendations.id, recommendationId))
        .for('update');
      if (!recommendation || recommendation.status !== 'awaiting_approval') return false;
      const approval = await approvalOf(tx, recommendation.id);
      if (approval.status !== 'pending' || approval.expiresAt.getTime() > this.now().getTime()) {
        return false;
      }
      await this.close(tx, recommendation, 'expired', null, 'system', true);
      return true;
    });
  }

  /**
   * Ends a recommendation that did not run (expired, cancelled, blocked): its approval closes if
   * still pending, the timeline and audit trail say why, and `wake` signals its workflow so a
   * run waiting for the approval ends now. The caller holds the recommendation locked.
   */
  async close(
    tx: DbExecutor,
    recommendation: RecommendationRow,
    status: 'expired' | 'cancelled' | 'blocked',
    reason: string | null,
    actor: AuditActor | 'system',
    wake: boolean,
  ): Promise<void> {
    await tx
      .update(approvalRequests)
      .set({
        status: status === 'expired' ? 'expired' : 'cancelled',
        decidedAt: new Date(),
        version: sql`${approvalRequests.version} + 1`,
      })
      .where(
        and(
          eq(approvalRequests.recommendationId, recommendation.id),
          eq(approvalRequests.status, 'pending'),
        ),
      );
    await tx
      .update(recommendations)
      .set({ status, statusReason: reason, finishedAt: new Date() })
      .where(eq(recommendations.id, recommendation.id));
    await this.incidents.noteRemediation(
      tx,
      recommendation.incidentId,
      `remediation.${status}`,
      actor === 'system' ? null : actor.userId,
      { recommendationId: recommendation.id, title: recommendation.title, reason },
    );
    await this.audit.record(tx, {
      organizationId: recommendation.organizationId,
      actor,
      action:
        status === 'blocked'
          ? 'remediation.blocked'
          : status === 'expired'
            ? 'recommendation.expired'
            : 'recommendation.cancelled',
      target: { type: 'recommendation', id: recommendation.id },
      metadata: { title: recommendation.title, ...(reason ? { reason } : {}) },
    });
    if (wake) {
      await signalWorkflow(
        tx,
        recommendation.workflowRunId,
        APPROVAL_SIGNAL,
        { status },
        {
          dedupKey: `close:${recommendation.id}`,
        },
      );
    }
  }

  // --------------------------------------------------------------------------------- reading

  /** Newest first; `awaitingApproval` counts those still waiting for votes. */
  async list(
    organizationId: string,
    query: RecommendationQuery,
  ): Promise<RecommendationPage | 'invalid_cursor'> {
    const position = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (position === null) return 'invalid_cursor';
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select({ row: recommendations, at: preciseTimestamp(recommendations.createdAt) })
        .from(recommendations)
        .where(
          and(
            eq(recommendations.organizationId, organizationId),
            query.status ? eq(recommendations.status, query.status) : undefined,
            query.active === 'true'
              ? notInArray(recommendations.status, [...FINAL_RECOMMENDATION_STATUSES])
              : undefined,
            query.active === 'false'
              ? inArray(recommendations.status, [...FINAL_RECOMMENDATION_STATUSES])
              : undefined,
            query.incidentId ? eq(recommendations.incidentId, query.incidentId) : undefined,
            position ? after(recommendations.createdAt, recommendations.id, position) : undefined,
          ),
        )
        .orderBy(desc(recommendations.createdAt), desc(recommendations.id))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      const [waiting] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(recommendations)
        .innerJoin(approvalRequests, eq(approvalRequests.recommendationId, recommendations.id))
        .where(
          and(
            eq(recommendations.organizationId, organizationId),
            eq(recommendations.status, 'awaiting_approval'),
            eq(approvalRequests.status, 'pending'),
            gt(approvalRequests.expiresAt, this.now()),
          ),
        );
      return {
        recommendations: await this.views(
          tx,
          page.map((r) => r.row),
        ),
        awaitingApproval: waiting?.n ?? 0,
        nextCursor:
          rows.length > query.limit && last ? encodeCursor({ at: last.at, id: last.row.id }) : null,
      };
    });
  }

  async get(
    organizationId: string,
    viewer: Viewer,
    recommendationId: string,
  ): Promise<RecommendationDetail | undefined> {
    return this.database.withTenant({ organizationId }, (tx) =>
      this.detail(tx, organizationId, viewer, recommendationId),
    );
  }

  async automationRun(organizationId: string, runId: string): Promise<AutomationRun | undefined> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [row] = await tx
        .select({ run: automationRuns, incidentId: recommendations.incidentId })
        .from(automationRuns)
        .innerJoin(recommendations, eq(recommendations.id, automationRuns.recommendationId))
        .where(
          and(eq(automationRuns.organizationId, organizationId), eq(automationRuns.id, runId)),
        );
      return row ? toAutomationRun(row.run, row.incidentId) : undefined;
    });
  }

  /** A recommendation with what `viewer` may do now and the policy as it stands. */
  async detail(
    tx: DbExecutor,
    organizationId: string,
    viewer: Viewer,
    recommendationId: string,
  ): Promise<RecommendationDetail | undefined> {
    const [row] = await tx
      .select()
      .from(recommendations)
      .where(
        and(
          eq(recommendations.organizationId, organizationId),
          eq(recommendations.id, recommendationId),
        ),
      );
    if (!row) return undefined;
    const [view] = await this.views(tx, [row]);
    const [environment] = await tx
      .select()
      .from(environments)
      .where(eq(environments.id, row.environmentId));
    const action = row.actionId
      ? await this.actions.find(tx, organizationId, row.actionId)
      : undefined;
    const problems: PolicyProblem[] = action
      ? await this.plans.actionProblems(tx, organizationId, action)
      : [{ code: 'action_missing', message: 'The action was deleted.' }];
    // Not run yet: what the check right before running would find too, so approvers see it now.
    if (action && problems.length === 0 && NOT_STARTED.includes(row.status)) {
      const [incident] = await tx.select().from(incidents).where(eq(incidents.id, row.incidentId));
      if (incident?.status === 'resolved') {
        problems.push({
          code: 'incident_resolved',
          message: 'The incident was resolved meanwhile.',
        });
      } else if (incident) {
        const changed = await this.plans.planProblem(tx, row, action, environment!, incident);
        if (changed) problems.push(changed);
      }
    }
    const policy = await this.plans.policyCheck(tx, organizationId, environment!, problems);
    const killSwitch = policy.problems.some(
      (p) => p.code === 'kill_switch' || p.code === 'global_kill_switch',
    );
    const approval = view!.approval;
    return {
      ...view!,
      viewer: {
        voteProblem: can(viewer.role, 'remediation.approve')
          ? voteProblemOf({
              status: approval.status,
              expiresAt: new Date(approval.expiresAt),
              now: this.now(),
              alreadyVoted: approval.votes.some((v) => v.user?.id === viewer.userId),
              voterId: viewer.userId,
              voterRole: viewer.role,
              requestedBy: view!.requestedBy?.id ?? null,
              allowSelfApproval: approval.allowSelfApproval,
              approverRoles: approval.approverRoles,
              killSwitch,
            })
          : 'role_not_allowed',
        canCancel: NOT_STARTED.includes(view!.status) && canCancel(row, viewer),
      },
      policy,
    };
  }

  /** API views: incident, project, environment, people, the approval with its votes, the run. */
  private async views(tx: DbExecutor, rows: RecommendationRow[]): Promise<Recommendation[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const incidentRows = await tx
      .select({ id: incidents.id, title: incidents.title, status: incidents.status })
      .from(incidents)
      .where(inArray(incidents.id, [...new Set(rows.map((r) => r.incidentId))]));
    const incidentOf = new Map(incidentRows.map((i) => [i.id, i]));
    const projectRows = await tx
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, [...new Set(rows.map((r) => r.projectId))]));
    const projectName = new Map(projectRows.map((p) => [p.id, p.name]));
    const environmentRows = await tx
      .select({ id: environments.id, name: environments.name, protected: environments.protected })
      .from(environments)
      .where(inArray(environments.id, [...new Set(rows.map((r) => r.environmentId))]));
    const environmentOf = new Map(environmentRows.map((e) => [e.id, e]));
    const approvalRows = await tx
      .select()
      .from(approvalRequests)
      .where(inArray(approvalRequests.recommendationId, ids));
    const approvalOfRec = new Map(approvalRows.map((a) => [a.recommendationId, a]));
    const voteRows =
      approvalRows.length === 0
        ? []
        : await tx
            .select()
            .from(approvalVotes)
            .where(
              inArray(
                approvalVotes.approvalRequestId,
                approvalRows.map((a) => a.id),
              ),
            )
            .orderBy(approvalVotes.createdAt, approvalVotes.id);
    const runRows = await tx
      .select()
      .from(automationRuns)
      .where(inArray(automationRuns.recommendationId, ids))
      .orderBy(desc(automationRuns.startedAt));
    const runOf = new Map<string, AutomationRunRow>();
    for (const run of runRows)
      if (!runOf.has(run.recommendationId)) runOf.set(run.recommendationId, run);
    const people = await peopleOf(tx, [
      ...rows.map((r) => r.requestedBy),
      ...voteRows.map((v) => v.userId),
      ...approvalRows.map((a) => a.decidedBy),
    ]);
    const personOf = (id: string | null) => (id ? (people.get(id) ?? null) : null);
    const now = this.now();

    return rows.map((row) => {
      const approval = approvalOfRec.get(row.id);
      if (!approval) throw new Error(`Recommendation ${row.id} has no approval`);
      // Past its time but not closed yet (the workflow closes it): shown as it is in effect.
      const lapsed = approval.status === 'pending' && approval.expiresAt.getTime() <= now.getTime();
      const incident = incidentOf.get(row.incidentId);
      const environment = environmentOf.get(row.environmentId);
      const run = runOf.get(row.id);
      return {
        id: row.id,
        incident: {
          id: row.incidentId,
          title: incident?.title ?? '',
          status: incident?.status ?? 'resolved',
        },
        project: { id: row.projectId, name: projectName.get(row.projectId) ?? '' },
        environment: {
          id: row.environmentId,
          name: environment?.name ?? '',
          protected: environment?.protected ?? false,
        },
        action: {
          id: row.actionId,
          name: row.actionName,
          type: row.actionType,
          adapter: row.adapter,
        },
        parameters: row.parameters,
        title: row.title,
        rationale: row.rationale,
        source: row.source,
        status: lapsed && row.status === 'awaiting_approval' ? 'expired' : row.status,
        statusReason: row.statusReason,
        requestedBy: personOf(row.requestedBy),
        approval: {
          id: approval.id,
          status: lapsed ? 'expired' : approval.status,
          requiredApprovals: approval.requiredApprovals,
          approverRoles: approval.approverRoles,
          allowSelfApproval: approval.allowSelfApproval,
          approvals: approval.approvals,
          expiresAt: approval.expiresAt.toISOString(),
          decidedAt: approval.decidedAt?.toISOString() ?? null,
          decidedBy: personOf(approval.decidedBy),
          version: approval.version,
          votes: voteRows
            .filter((v) => v.approvalRequestId === approval.id)
            .map((v) => ({
              user: personOf(v.userId),
              decision: v.decision,
              role: v.role,
              comment: v.comment,
              createdAt: v.createdAt.toISOString(),
            })),
        },
        plan: row.plan as unknown as RemediationPlan,
        automationRun: run ? toAutomationRun(run, row.incidentId) : null,
        workflowRunId: row.workflowRunId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
      };
    });
  }
}

/** The proposer may cancel their own; owners and admins any. */
function canCancel(recommendation: RecommendationRow, viewer: Viewer): boolean {
  return (
    viewer.role === 'owner' ||
    viewer.role === 'admin' ||
    (recommendation.requestedBy === viewer.userId && can(viewer.role, 'remediation.propose'))
  );
}

export async function approvalOf(
  tx: DbExecutor,
  recommendationId: string,
): Promise<ApprovalRequestRow> {
  const [approval] = await tx
    .select()
    .from(approvalRequests)
    .where(eq(approvalRequests.recommendationId, recommendationId));
  if (!approval) throw new Error(`Recommendation ${recommendationId} has no approval`);
  return approval;
}

async function peopleOf(tx: DbExecutor, ids: (string | null)[]): Promise<Map<string, Person>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await tx
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r]));
}

export function toAutomationRun(row: AutomationRunRow, incidentId: string): AutomationRun {
  return {
    id: row.id,
    recommendationId: row.recommendationId,
    incidentId,
    actionType: row.actionType,
    adapter: row.adapter,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    attempts: row.attempts,
    external:
      row.externalId || row.externalUrl || row.externalStatus
        ? { id: row.externalId, url: row.externalUrl, status: row.externalStatus }
        : null,
    result: row.result,
    checks: row.checks as unknown as HealthCheckResult[],
    error: row.error,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}
