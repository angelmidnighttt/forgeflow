import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import {
  createActionWebhookRequestSchema,
  createRemediationActionRequestSchema,
  setKillSwitchRequestSchema,
  updateActionWebhookRequestSchema,
  updateAutomationSettingsRequestSchema,
  updateRemediationActionRequestSchema,
  type ActionWebhook,
  type AutomationSettings,
  type CreateActionWebhookRequest,
  type CreatedActionWebhook,
  type CreateRemediationActionRequest,
  type RemediationAction,
  type SetKillSwitchRequest,
  type UpdateActionWebhookRequest,
  type UpdateAutomationSettingsRequest,
  type UpdateRemediationActionRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import type {
  ActionOutcomeStatus,
  ActionWebhookOutcome,
} from '../../common/types/remediation.types.js';
import { nameTaken, projectNotFound } from '../../common/utils/project-errors.util.js';
import {
  actionWebhookNotFound,
  invalidField,
  remediationActionNotFound,
  webhookInUse,
} from '../../common/utils/remediation-errors.util.js';
import { ActionWebhooksService } from './action-webhooks.service.js';
import { AutomationSettingsService } from './automation-settings.service.js';
import { RemediationActionsService } from './remediation-actions.service.js';

const uuid = new ZodValidationPipe(z.uuid());

function actionResult(outcome: ActionOutcomeStatus): RemediationAction {
  switch (outcome.status) {
    case 'saved':
      return outcome.action;
    case 'not_found':
      throw remediationActionNotFound();
    case 'environment_not_found':
      throw invalidField('environmentId', 'No such environment in this project.');
    case 'name_taken':
      throw nameTaken('Another action of this environment already has this name.');
    case 'invalid':
      throw invalidField(outcome.path, outcome.message);
  }
}

/** The actions a project's environments allow (the allowlist, configured by managers). */
@Controller('organizations/:orgId/projects/:projectId/remediation-actions')
export class RemediationActionsController {
  constructor(
    @Inject(RemediationActionsService) private readonly actions: RemediationActionsService,
  ) {}

  @Get()
  @RequirePermission('remediation.read')
  async list(
    @CurrentMembership() membership: MembershipContext,
    @Param('projectId', uuid) projectId: string,
  ): Promise<RemediationAction[]> {
    const list = await this.actions.list(membership.organizationId, projectId);
    if (!list) throw projectNotFound();
    return list;
  }

  @Post()
  @RequirePermission('remediation.configure')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('projectId', uuid) projectId: string,
    @Body(new ZodValidationPipe(createRemediationActionRequestSchema))
    body: CreateRemediationActionRequest,
  ): Promise<RemediationAction> {
    return actionResult(
      await this.actions.create(actor, membership.organizationId, projectId, body),
    );
  }

  /** Name, settings, verification, on/off (the type, adapter and environment stay). */
  @Patch(':actionId')
  @RequirePermission('remediation.configure')
  async update(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('projectId', uuid) projectId: string,
    @Param('actionId', uuid) actionId: string,
    @Body(new ZodValidationPipe(updateRemediationActionRequestSchema))
    body: UpdateRemediationActionRequest,
  ): Promise<RemediationAction> {
    return actionResult(
      await this.actions.update(actor, membership.organizationId, projectId, actionId, body),
    );
  }

  @Delete(':actionId')
  @RequirePermission('remediation.configure')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('projectId', uuid) projectId: string,
    @Param('actionId', uuid) actionId: string,
  ): Promise<void> {
    const removed = await this.actions.remove(
      actor,
      membership.organizationId,
      projectId,
      actionId,
    );
    if (!removed) throw remediationActionNotFound();
  }
}

function webhookResult(outcome: ActionWebhookOutcome): ActionWebhook | CreatedActionWebhook {
  switch (outcome.status) {
    case 'saved':
      return outcome.webhook;
    case 'created':
      return outcome.created;
    case 'not_found':
      throw actionWebhookNotFound();
    case 'name_taken':
      throw nameTaken('Another integration of the organization already has this name.');
    case 'invalid':
      throw invalidField(outcome.path, outcome.message);
    case 'in_use':
      throw webhookInUse(outcome.actions);
  }
}

/** The organization's automation: policy, kill switch, and the webhooks actions are sent to. */
@Controller('organizations/:orgId/automation')
export class AutomationController {
  constructor(
    @Inject(AutomationSettingsService) private readonly settings: AutomationSettingsService,
    @Inject(ActionWebhooksService) private readonly webhooks: ActionWebhooksService,
  ) {}

  @Get('settings')
  @RequirePermission('remediation.read')
  async getSettings(
    @CurrentMembership() membership: MembershipContext,
  ): Promise<AutomationSettings> {
    return this.settings.get(membership.organizationId);
  }

  @Patch('settings')
  @RequirePermission('remediation.configure')
  async updateSettings(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(updateAutomationSettingsRequestSchema))
    body: UpdateAutomationSettingsRequest,
  ): Promise<AutomationSettings> {
    return this.settings.update(actor, membership.organizationId, body);
  }

  /** On: no remediation of the organization executes, whatever was approved. */
  @Put('kill-switch')
  @RequirePermission('automation.kill_switch')
  async setKillSwitch(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(setKillSwitchRequestSchema)) body: SetKillSwitchRequest,
  ): Promise<AutomationSettings> {
    return this.settings.setKillSwitch(actor, membership.organizationId, body);
  }

  @Get('webhooks')
  @RequirePermission('remediation.read')
  async listWebhooks(@CurrentMembership() membership: MembershipContext): Promise<ActionWebhook[]> {
    return this.webhooks.list(membership.organizationId);
  }

  /** A new webhook, with its signing secret shown this once. */
  @Post('webhooks')
  @RequirePermission('remediation.configure')
  @HttpCode(HttpStatus.CREATED)
  async createWebhook(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(createActionWebhookRequestSchema)) body: CreateActionWebhookRequest,
  ): Promise<CreatedActionWebhook> {
    return webhookResult(
      await this.webhooks.create(actor, membership.organizationId, body),
    ) as CreatedActionWebhook;
  }

  @Patch('webhooks/:webhookId')
  @RequirePermission('remediation.configure')
  async updateWebhook(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('webhookId', uuid) webhookId: string,
    @Body(new ZodValidationPipe(updateActionWebhookRequestSchema)) body: UpdateActionWebhookRequest,
  ): Promise<ActionWebhook> {
    return webhookResult(
      await this.webhooks.update(actor, membership.organizationId, webhookId, body),
    ) as ActionWebhook;
  }

  /** Only a webhook no action sends to (409 with their names otherwise). */
  @Delete('webhooks/:webhookId')
  @RequirePermission('remediation.configure')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeWebhook(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('webhookId', uuid) webhookId: string,
  ): Promise<void> {
    const outcome = await this.webhooks.remove(actor, membership.organizationId, webhookId);
    if (outcome === 'not_found') throw actionWebhookNotFound();
    if (outcome !== 'removed') throw webhookInUse(outcome.inUse);
  }
}
