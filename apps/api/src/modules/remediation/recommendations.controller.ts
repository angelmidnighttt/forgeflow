import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  IDEMPOTENCY_KEY_PATTERN,
  cancelRecommendationRequestSchema,
  createRecommendationRequestSchema,
  recommendationQuerySchema,
  voteRequestSchema,
  type AutomationRun,
  type CancelRecommendationRequest,
  type CreateRecommendationRequest,
  type RecommendationDetail,
  type RecommendationPage,
  type RecommendationPreview,
  type RecommendationQuery,
  type VoteRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import type {
  CreateRecommendationOutcome,
  PreviewOutcome,
  VoteOutcome,
} from '../../common/types/remediation.types.js';
import { incidentNotFound, invalidCursor } from '../../common/utils/incident-errors.util.js';
import {
  actionDisabled,
  alreadyVoted,
  approvalClosed,
  approvalExpired,
  approverRoleRequired,
  automationRunNotFound,
  cannotCancel,
  idempotencyKeyRequired,
  idempotencyKeyReused,
  incidentResolved,
  invalidField,
  killSwitchOn,
  notCancellable,
  recommendationNotFound,
  remediationInProgress,
  selfApprovalNotAllowed,
} from '../../common/utils/remediation-errors.util.js';
import { RecommendationsService } from './recommendations.service.js';

const uuid = new ZodValidationPipe(z.uuid());

/** The errors of a proposal that could not be made (preview or create). */
function proposalError(outcome: Exclude<PreviewOutcome, { status: 'ok' }>): Error {
  switch (outcome.status) {
    case 'incident_not_found':
      return incidentNotFound();
    case 'incident_resolved':
      return incidentResolved();
    case 'action_not_found':
      return invalidField(
        'actionId',
        'No such action for the project and environment of this incident.',
      );
    case 'action_disabled':
      return actionDisabled();
    case 'kill_switch':
      return killSwitchOn(outcome.message);
    case 'invalid':
      return invalidField(outcome.path, outcome.message);
  }
}

/** Proposing a remediation of an incident. */
@Controller('organizations/:orgId/incidents/:incidentId/recommendations')
export class IncidentRecommendationsController {
  constructor(
    @Inject(RecommendationsService) private readonly recommendations: RecommendationsService,
  ) {}

  /** The dry-run: exactly what proposing this would do, and what approving it takes. Saves nothing. */
  @Post('preview')
  @RequirePermission('remediation.propose')
  @HttpCode(HttpStatus.OK)
  async preview(
    @CurrentMembership() membership: MembershipContext,
    @Param('incidentId', uuid) incidentId: string,
    @Body(new ZodValidationPipe(createRecommendationRequestSchema))
    body: CreateRecommendationRequest,
  ): Promise<RecommendationPreview> {
    const outcome = await this.recommendations.preview(membership.organizationId, incidentId, body);
    if (outcome.status !== 'ok') throw proposalError(outcome);
    return outcome.preview;
  }

  /** Proposes it: its approval opens and its workflow starts (one per environment at a time). */
  @Post()
  @RequirePermission('remediation.propose')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('incidentId', uuid) incidentId: string,
    @Body(new ZodValidationPipe(createRecommendationRequestSchema))
    body: CreateRecommendationRequest,
  ): Promise<RecommendationDetail> {
    const outcome: CreateRecommendationOutcome = await this.recommendations.create(
      actor,
      membership,
      incidentId,
      body,
    );
    if (outcome.status === 'created') return outcome.recommendation;
    if (outcome.status === 'in_progress') throw remediationInProgress(outcome.recommendationId);
    throw proposalError(outcome);
  }
}

/** Recommendations of the organization: the Approvals page, votes, cancelling. */
@Controller('organizations/:orgId/recommendations')
export class RecommendationsController {
  constructor(
    @Inject(RecommendationsService) private readonly recommendations: RecommendationsService,
  ) {}

  /** Newest first; `?active=true` for those not over; `?incidentId=` for one incident's. */
  @Get()
  @RequirePermission('remediation.read')
  async list(
    @CurrentMembership() membership: MembershipContext,
    @Query(new ZodValidationPipe(recommendationQuerySchema)) query: RecommendationQuery,
  ): Promise<RecommendationPage> {
    const page = await this.recommendations.list(membership.organizationId, query);
    if (page === 'invalid_cursor') throw invalidCursor();
    return page;
  }

  @Get(':recommendationId')
  @RequirePermission('remediation.read')
  async get(
    @CurrentMembership() membership: MembershipContext,
    @Param('recommendationId', uuid) id: string,
  ): Promise<RecommendationDetail> {
    const recommendation = await this.recommendations.get(
      membership.organizationId,
      membership,
      id,
    );
    if (!recommendation) throw recommendationNotFound();
    return recommendation;
  }

  /** Approves, with an Idempotency-Key (the same request again: the same answer, one vote). */
  @Post(':recommendationId/approve')
  @RequirePermission('remediation.approve')
  @HttpCode(HttpStatus.OK)
  async approve(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('recommendationId', uuid) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(voteRequestSchema)) body: VoteRequest,
  ): Promise<RecommendationDetail> {
    return this.vote(membership, actor, id, 'approve', key, body);
  }

  /** Rejects (one rejection closes the approval), with an Idempotency-Key. */
  @Post(':recommendationId/reject')
  @RequirePermission('remediation.approve')
  @HttpCode(HttpStatus.OK)
  async reject(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('recommendationId', uuid) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(voteRequestSchema)) body: VoteRequest,
  ): Promise<RecommendationDetail> {
    return this.vote(membership, actor, id, 'reject', key, body);
  }

  /** Cancels one that has not run yet (its proposer, an owner or an admin). */
  @Post(':recommendationId/cancel')
  @RequirePermission('remediation.propose')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('recommendationId', uuid) id: string,
    @Body(new ZodValidationPipe(cancelRecommendationRequestSchema))
    body: CancelRecommendationRequest,
  ): Promise<RecommendationDetail> {
    const outcome = await this.recommendations.cancel(actor, membership, id, body);
    switch (outcome.status) {
      case 'cancelled':
        return outcome.recommendation;
      case 'not_found':
        throw recommendationNotFound();
      case 'not_allowed':
        throw cannotCancel();
      case 'closed':
        throw notCancellable();
    }
  }

  private async vote(
    membership: MembershipContext,
    actor: AuditActor,
    id: string,
    decision: 'approve' | 'reject',
    key: string | undefined,
    body: VoteRequest,
  ): Promise<RecommendationDetail> {
    if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) throw idempotencyKeyRequired();
    const outcome: VoteOutcome = await this.recommendations.vote(
      actor,
      membership,
      id,
      decision,
      body.comment,
      key,
    );
    switch (outcome.status) {
      case 'voted':
      case 'replayed':
        return outcome.recommendation;
      case 'not_found':
        throw recommendationNotFound();
      case 'already_voted':
        throw alreadyVoted();
      case 'closed':
        throw approvalClosed();
      case 'expired':
        throw approvalExpired();
      case 'self_approval':
        throw selfApprovalNotAllowed();
      case 'role_not_allowed':
        throw approverRoleRequired();
      case 'key_reused':
        throw idempotencyKeyReused();
      case 'kill_switch':
        throw killSwitchOn(outcome.message);
    }
  }
}

/** What was executed for a recommendation (spec 7: GET /automation-runs/:id). */
@Controller('organizations/:orgId/automation-runs')
export class AutomationRunsController {
  constructor(
    @Inject(RecommendationsService) private readonly recommendations: RecommendationsService,
  ) {}

  @Get(':runId')
  @RequirePermission('remediation.read')
  async get(
    @CurrentMembership() membership: MembershipContext,
    @Param('runId', uuid) id: string,
  ): Promise<AutomationRun> {
    const run = await this.recommendations.automationRun(membership.organizationId, id);
    if (!run) throw automationRunNotFound();
    return run;
  }
}
