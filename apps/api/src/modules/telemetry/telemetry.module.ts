import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { DatasourceClientService } from './datasource-client.service.js';
import { DatasourcesService } from './datasources.service.js';
import { InvestigationWorkflowService } from './investigation-workflow.service.js';
import { InvestigationsService } from './investigations.service.js';
import { QueryTemplatesService } from './query-templates.service.js';
import {
  DatasourcesController,
  InvestigationsController,
  QueryTemplatesController,
} from './telemetry.controller.js';
import { TelemetryHttpService } from './telemetry-http.service.js';

/**
 * Telemetry context (Phase 4): the organization's Prometheus, Loki and Tempo datasources, the
 * projects' query templates, and the investigations that gather evidence about incidents (the
 * incident-investigation workflow, run by the workflow worker). IncidentsModule imports it to
 * start one when an incident opens, so it must not import IncidentsModule. Remediation uses its
 * datasources for health checks.
 */
@Module({
  imports: [AuditModule, IntegrationsModule],
  controllers: [DatasourcesController, QueryTemplatesController, InvestigationsController],
  providers: [
    TelemetryHttpService,
    DatasourceClientService,
    DatasourcesService,
    QueryTemplatesService,
    InvestigationsService,
    InvestigationWorkflowService,
  ],
  exports: [
    InvestigationsService,
    InvestigationWorkflowService,
    DatasourcesService,
    DatasourceClientService,
  ],
})
export class TelemetryModule {}
