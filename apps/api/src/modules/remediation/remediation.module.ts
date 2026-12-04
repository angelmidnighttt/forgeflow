import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { GithubModule } from '../github/github.module.js';
import { IncidentsModule } from '../incidents/incidents.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { TelemetryModule } from '../telemetry/telemetry.module.js';
import { ActionWebhooksService } from './action-webhooks.service.js';
import { AutomationSettingsService } from './automation-settings.service.js';
import { GithubActionsAdapterService } from './github-actions-adapter.service.js';
import { HealthChecksService } from './health-checks.service.js';
import {
  AutomationRunsController,
  IncidentRecommendationsController,
  RecommendationsController,
} from './recommendations.controller.js';
import { RecommendationsService } from './recommendations.service.js';
import {
  AutomationController,
  RemediationActionsController,
} from './remediation-actions.controller.js';
import { RemediationActionsService } from './remediation-actions.service.js';
import { RemediationExecutionService } from './remediation-execution.service.js';
import { RemediationHttpService } from './remediation-http.service.js';
import { RemediationPlansService } from './remediation-plans.service.js';
import { RemediationWorkflowService } from './remediation-workflow.service.js';
import { SimulatedAdapterService } from './simulated-adapter.service.js';
import { WebhookAdapterService } from './webhook-adapter.service.js';

/**
 * Remediation (spec 9): the actions each environment allows, recommendations and their approval,
 * the kill switches, and (in the workflow worker) the remediation workflow and its adapters:
 * GitHub Actions, a signed webhook, or simulated.
 */
@Module({
  imports: [AuditModule, IntegrationsModule, IncidentsModule, GithubModule, TelemetryModule],
  controllers: [
    IncidentRecommendationsController,
    RecommendationsController,
    AutomationRunsController,
    RemediationActionsController,
    AutomationController,
  ],
  providers: [
    AutomationSettingsService,
    ActionWebhooksService,
    RemediationActionsService,
    RemediationPlansService,
    RemediationHttpService,
    WebhookAdapterService,
    SimulatedAdapterService,
    GithubActionsAdapterService,
    HealthChecksService,
    RecommendationsService,
    RemediationExecutionService,
    RemediationWorkflowService,
  ],
  exports: [RemediationWorkflowService, RecommendationsService],
})
export class RemediationModule {}
