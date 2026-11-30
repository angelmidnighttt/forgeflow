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
} from '@nestjs/common';
import {
  createNotificationRuleRequestSchema,
  updateNotificationRuleRequestSchema,
  type CreateNotificationRuleRequest,
  type NotificationRule,
  type UpdateNotificationRuleRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { NotificationRuleOutcome } from '../../common/types/alerting.types.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import {
  notAMember,
  ruleNotFound,
  unknownTarget,
} from '../../common/utils/incident-errors.util.js';
import { NotificationRulesService } from './notification-rules.service.js';

function ruleOrThrow(outcome: NotificationRuleOutcome): NotificationRule {
  switch (outcome.status) {
    case 'saved':
      return outcome.rule;
    case 'not_found':
      throw ruleNotFound();
    case 'project_not_found':
      throw unknownTarget('projectId');
    case 'environment_not_found':
      throw unknownTarget('environmentId');
    case 'not_member':
      throw notAMember('recipientUserIds');
  }
}

/** Email notification rules: who hears of which incidents. */
@Controller('organizations/:orgId/alerting/notification-rules')
export class NotificationRulesController {
  constructor(@Inject(NotificationRulesService) private readonly rules: NotificationRulesService) {}

  @Get()
  @RequirePermission('incidents.read')
  async list(@CurrentMembership() membership: MembershipContext): Promise<NotificationRule[]> {
    return this.rules.list(membership.organizationId);
  }

  @Post()
  @RequirePermission('alerting.manage')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(createNotificationRuleRequestSchema))
    body: CreateNotificationRuleRequest,
  ): Promise<NotificationRule> {
    return ruleOrThrow(await this.rules.create(actor, membership.organizationId, body));
  }

  @Patch(':ruleId')
  @RequirePermission('alerting.manage')
  async update(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('ruleId', new ZodValidationPipe(z.uuid())) ruleId: string,
    @Body(new ZodValidationPipe(updateNotificationRuleRequestSchema))
    body: UpdateNotificationRuleRequest,
  ): Promise<NotificationRule> {
    return ruleOrThrow(await this.rules.update(actor, membership.organizationId, ruleId, body));
  }

  @Delete(':ruleId')
  @RequirePermission('alerting.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('ruleId', new ZodValidationPipe(z.uuid())) ruleId: string,
  ): Promise<void> {
    if (!(await this.rules.remove(actor, membership.organizationId, ruleId))) throw ruleNotFound();
  }
}
