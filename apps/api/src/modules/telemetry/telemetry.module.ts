import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { DatasourceClientService } from './datasource-client.service.js';
import { DatasourcesService } from './datasources.service.js';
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
 * projects' query templates, and the investigations that gather evidence about incidents (in the
 * worker, topic investigation.collect). IncidentsModule imports it to start one when an incident
 * opens, so it must not import IncidentsModule.
 */
@Module({
  imports: [AuditModule, IntegrationsModule, OutboxModule],
  controllers: [DatasourcesController, QueryTemplatesController, InvestigationsController],
  providers: [
    TelemetryHttpService,
    DatasourceClientService,
    DatasourcesService,
    QueryTemplatesService,
    InvestigationsService,
  ],
  exports: [InvestigationsService],
})
export class TelemetryModule {}
