import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IncidentsModule } from '../incidents/incidents.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { AlertIntakeService } from './alert-intake.service.js';
import { AlertIntegrationsService } from './alert-integrations.service.js';
import { AlertRulesService } from './alert-rules.service.js';
import { AlertWebhooksController } from './alert-webhooks.controller.js';
import { AlertingController, AlertsController } from './alerting.controller.js';
import { AlertsService } from './alerts.service.js';

/**
 * Alerts in: the alert sources (Alertmanager, plain webhook) and their webhooks, the label
 * rules mapping alerts to projects, and the worker's processing of `alerts.received`.
 */
@Module({
  imports: [AuditModule, IntegrationsModule, IncidentsModule],
  controllers: [AlertingController, AlertsController, AlertWebhooksController],
  providers: [AlertIntakeService, AlertIntegrationsService, AlertRulesService, AlertsService],
  exports: [AlertsService],
})
export class AlertingModule {}
