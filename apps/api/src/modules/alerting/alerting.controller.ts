import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  alertQuerySchema,
  createAlertIntegrationRequestSchema,
  createAlertRuleRequestSchema,
  updateAlertRuleRequestSchema,
  type AlertIntegration,
  type AlertPage,
  type AlertQuery,
  type AlertRule,
  type CreateAlertIntegrationRequest,
  type CreateAlertRuleRequest,
  type CreatedAlertIntegration,
  type UpdateAlertRuleRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { AlertRuleOutcome } from '../../common/types/alerting.types.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import {
  invalidCursor,
  ruleNotFound,
  unknownTarget,
} from '../../common/utils/incident-errors.util.js';
import { nameTaken } from '../../common/utils/project-errors.util.js';
import { AlertIntegrationsService } from './alert-integrations.service.js';
import { AlertRulesService } from './alert-rules.service.js';
import { AlertsService } from './alerts.service.js';

const INTEGRATION_NAME_TAKEN = 'This organization already has an integration with this name.';

function ruleOrThrow(outcome: AlertRuleOutcome): AlertRule {
  switch (outcome.status) {
    case 'saved':
      return outcome.rule;
    case 'not_found':
      throw ruleNotFound();
    case 'project_not_found':
      throw unknownTarget('projectId');
    case 'environment_not_found':
      throw unknownTarget('environmentId');
  }
}

/** Alert sources and the label rules that map their alerts to projects. */
@Controller('organizations/:orgId/alerting')
export class AlertingController {
  constructor(
    @Inject(AlertIntegrationsService) private readonly sources: AlertIntegrationsService,
    @Inject(AlertRulesService) private readonly rules: AlertRulesService,
  ) {}

  @Get('integrations')
  @RequirePermission('incidents.read')
  async integrations(
    @CurrentMembership() membership: MembershipContext,
  ): Promise<AlertIntegration[]> {
    return this.sources.list(membership.organizationId);
  }

  /** Connects an alert source; the answer holds its webhook URL and token (shown this once). */
  @Post('integrations')
  @RequirePermission('alerting.manage')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  async createIntegration(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(createAlertIntegrationRequestSchema))
    body: CreateAlertIntegrationRequest,
  ): Promise<CreatedAlertIntegration> {
    const created = await this.sources.create(actor, membership.organizationId, body);
    if (created === 'name_taken') throw nameTaken(INTEGRATION_NAME_TAKEN);
    return created;
  }

  @Get('rules')
  @RequirePermission('incidents.read')
  async listRules(@CurrentMembership() membership: MembershipContext): Promise<AlertRule[]> {
    return this.rules.list(membership.organizationId);
  }

  @Post('rules')
  @RequirePermission('alerting.manage')
  @HttpCode(HttpStatus.CREATED)
  async createRule(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(createAlertRuleRequestSchema)) body: CreateAlertRuleRequest,
  ): Promise<AlertRule> {
    return ruleOrThrow(await this.rules.create(actor, membership.organizationId, body));
  }

  @Patch('rules/:ruleId')
  @RequirePermission('alerting.manage')
  async updateRule(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('ruleId', new ZodValidationPipe(z.uuid())) ruleId: string,
    @Body(new ZodValidationPipe(updateAlertRuleRequestSchema)) body: UpdateAlertRuleRequest,
  ): Promise<AlertRule> {
    return ruleOrThrow(await this.rules.update(actor, membership.organizationId, ruleId, body));
  }

  @Delete('rules/:ruleId')
  @RequirePermission('alerting.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeRule(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('ruleId', new ZodValidationPipe(z.uuid())) ruleId: string,
  ): Promise<void> {
    if (!(await this.rules.remove(actor, membership.organizationId, ruleId))) throw ruleNotFound();
  }
}

/** The alerts received, newest activity first; `?mapped=false` for those no rule caught. */
@Controller('organizations/:orgId/alerts')
export class AlertsController {
  constructor(@Inject(AlertsService) private readonly alerts: AlertsService) {}

  @Get()
  @RequirePermission('incidents.read')
  async list(
    @CurrentMembership() membership: MembershipContext,
    @Query(new ZodValidationPipe(alertQuerySchema)) query: AlertQuery,
  ): Promise<AlertPage> {
    const page = await this.alerts.list(membership.organizationId, query);
    if (page === 'invalid_cursor') throw invalidCursor();
    return page;
  }
}
