import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  cancelWorkflowRunRequestSchema,
  sendWorkflowSignalRequestSchema,
  workflowRunQuerySchema,
  type CancelWorkflowRunRequest,
  type SendWorkflowSignalRequest,
  type WorkflowRunDetail,
  type WorkflowRunPage,
  type WorkflowRunQuery,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import {
  invalidWorkflowCursor,
  workflowRunBusy,
  workflowRunFinished,
  workflowRunNotFailed,
  workflowRunNotFound,
} from '../../common/utils/workflow-errors.util.js';
import { WorkflowsService } from './workflows.service.js';

const runId = new ZodValidationPipe(z.string().min(1).max(200));

/** The organization's workflow runs: what each did and is waiting for, and steering them. */
@Controller('organizations/:orgId/workflows/runs')
export class WorkflowsController {
  constructor(@Inject(WorkflowsService) private readonly workflows: WorkflowsService) {}

  @Get()
  @RequirePermission('workflows.read')
  async list(
    @CurrentMembership() membership: MembershipContext,
    @Query(new ZodValidationPipe(workflowRunQuerySchema)) query: WorkflowRunQuery,
  ): Promise<WorkflowRunPage> {
    const page = await this.workflows.list(membership.organizationId, query);
    if (page === 'invalid_cursor') throw invalidWorkflowCursor();
    return page;
  }

  @Get(':runId')
  @RequirePermission('workflows.read')
  async get(
    @CurrentMembership() membership: MembershipContext,
    @Param('runId', runId) id: string,
  ): Promise<WorkflowRunDetail> {
    const run = await this.workflows.get(membership.organizationId, id);
    if (!run) throw workflowRunNotFound();
    return run;
  }

  /** Asks the run to stop at its next step boundary (the workflow may clean up first). */
  @Post(':runId/cancel')
  @RequirePermission('workflows.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('runId', runId) id: string,
    @Body(new ZodValidationPipe(cancelWorkflowRunRequestSchema)) body: CancelWorkflowRunRequest,
  ): Promise<void> {
    const outcome = await this.workflows.cancel(
      actor,
      membership.organizationId,
      id,
      body.reason ?? null,
    );
    if (outcome === 'not_found') throw workflowRunNotFound();
    if (outcome === 'finished') throw workflowRunFinished();
  }

  /** Runs a failed run again from the step that failed. */
  @Post(':runId/retry')
  @RequirePermission('workflows.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async retry(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('runId', runId) id: string,
  ): Promise<void> {
    const outcome = await this.workflows.retry(actor, membership.organizationId, id);
    if (outcome === 'not_found') throw workflowRunNotFound();
    if (outcome === 'not_failed') throw workflowRunNotFailed();
    if (outcome === 'busy') throw workflowRunBusy();
  }

  /** Sends a signal by hand, as the code that normally sends it would. */
  @Post(':runId/signals')
  @RequirePermission('workflows.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async signal(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('runId', runId) id: string,
    @Body(new ZodValidationPipe(sendWorkflowSignalRequestSchema)) body: SendWorkflowSignalRequest,
  ): Promise<void> {
    const outcome = await this.workflows.signal(
      actor,
      membership.organizationId,
      id,
      body.name,
      body.payload,
    );
    if (outcome === 'not_found') throw workflowRunNotFound();
    if (outcome === 'finished') throw workflowRunFinished();
  }
}
