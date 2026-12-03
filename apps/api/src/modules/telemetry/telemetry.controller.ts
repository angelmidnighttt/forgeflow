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
  createDatasourceRequestSchema,
  createQueryTemplateRequestSchema,
  updateDatasourceRequestSchema,
  updateQueryTemplateRequestSchema,
  type CreateDatasourceRequest,
  type CreateQueryTemplateRequest,
  type Datasource,
  type DatasourceTestResult,
  type Investigation,
  type QueryTemplate,
  type UpdateDatasourceRequest,
  type UpdateQueryTemplateRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { RATE_LIMITS } from '../../common/constants/rate-limit.constants.js';
import { MAX_TEMPLATES_PER_PROJECT } from '../../common/constants/telemetry.constants.js';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RateLimit } from '../../common/decorators/rate-limit.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import { incidentNotFound } from '../../common/utils/incident-errors.util.js';
import { nameTaken, projectNotFound } from '../../common/utils/project-errors.util.js';
import {
  datasourceNotFound,
  invalidField,
  investigationInProgress,
  queryTemplateNotFound,
  tooManyTemplates,
} from '../../common/utils/telemetry-errors.util.js';
import { DatasourcesService, type DatasourceOutcome } from './datasources.service.js';
import { InvestigationsService } from './investigations.service.js';
import { QueryTemplatesService, type QueryTemplateOutcome } from './query-templates.service.js';

const uuid = new ZodValidationPipe(z.uuid());
const INTEGRATION_NAME_TAKEN = 'This organization already has an integration with this name.';

function datasourceOrThrow(outcome: DatasourceOutcome): Datasource {
  switch (outcome.status) {
    case 'saved':
      return outcome.datasource;
    case 'not_found':
      throw datasourceNotFound();
    case 'invalid':
      throw invalidField(outcome.path, outcome.message);
    case 'name_taken':
      throw nameTaken(INTEGRATION_NAME_TAKEN);
  }
}

function templateOrThrow(outcome: QueryTemplateOutcome): QueryTemplate {
  switch (outcome.status) {
    case 'saved':
      return outcome.template;
    case 'project_not_found':
      throw projectNotFound();
    case 'not_found':
      throw queryTemplateNotFound();
    case 'too_many':
      throw tooManyTemplates(MAX_TEMPLATES_PER_PROJECT);
    case 'invalid':
      throw invalidField(outcome.path, outcome.message);
  }
}

/**
 * The organization's telemetry datasources (Prometheus, Loki, Tempo). Their password or token is
 * write-only: no route returns it.
 */
@Controller('organizations/:orgId/telemetry/datasources')
export class DatasourcesController {
  constructor(@Inject(DatasourcesService) private readonly datasources: DatasourcesService) {}

  @Get()
  @RequirePermission('integrations.read')
  list(@CurrentMembership() membership: MembershipContext): Promise<Datasource[]> {
    return this.datasources.list(membership.organizationId);
  }

  @Post()
  @RequirePermission('integrations.manage')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(createDatasourceRequestSchema)) body: CreateDatasourceRequest,
  ): Promise<Datasource> {
    return datasourceOrThrow(await this.datasources.create(actor, membership.organizationId, body));
  }

  @Get(':datasourceId')
  @RequirePermission('integrations.read')
  async get(
    @CurrentMembership() membership: MembershipContext,
    @Param('datasourceId', uuid) datasourceId: string,
  ): Promise<Datasource> {
    const datasource = await this.datasources.get(membership.organizationId, datasourceId);
    if (!datasource) throw datasourceNotFound();
    return datasource;
  }

  @Patch(':datasourceId')
  @RequirePermission('integrations.manage')
  async update(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('datasourceId', uuid) datasourceId: string,
    @Body(new ZodValidationPipe(updateDatasourceRequestSchema)) body: UpdateDatasourceRequest,
  ): Promise<Datasource> {
    return datasourceOrThrow(
      await this.datasources.update(actor, membership.organizationId, datasourceId, body),
    );
  }

  /** Deletes the datasource and the query templates that use it. */
  @Delete(':datasourceId')
  @RequirePermission('integrations.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('datasourceId', uuid) datasourceId: string,
  ): Promise<void> {
    if (!(await this.datasources.remove(actor, membership.organizationId, datasourceId))) {
      throw datasourceNotFound();
    }
  }

  /** Tries the saved settings: whether it answers, and how fast. A failure is a 200 too. */
  @Post(':datasourceId/test')
  @RequirePermission('integrations.manage')
  @RateLimit(RATE_LIMITS.outboundPerUser)
  @HttpCode(HttpStatus.OK)
  async test(
    @CurrentMembership() membership: MembershipContext,
    @Param('datasourceId', uuid) datasourceId: string,
  ): Promise<DatasourceTestResult> {
    const result = await this.datasources.test(membership.organizationId, datasourceId);
    if (!result) throw datasourceNotFound();
    return result;
  }
}

/** A project's query templates, run when its incidents are investigated. */
@Controller('organizations/:orgId/projects/:projectId/query-templates')
export class QueryTemplatesController {
  constructor(@Inject(QueryTemplatesService) private readonly templates: QueryTemplatesService) {}

  @Get()
  @RequirePermission('projects.read')
  async list(
    @CurrentMembership() membership: MembershipContext,
    @Param('projectId', uuid) projectId: string,
  ): Promise<QueryTemplate[]> {
    const templates = await this.templates.list(membership.organizationId, projectId);
    if (!templates) throw projectNotFound();
    return templates;
  }

  @Post()
  @RequirePermission('projects.manage')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('projectId', uuid) projectId: string,
    @Body(new ZodValidationPipe(createQueryTemplateRequestSchema))
    body: CreateQueryTemplateRequest,
  ): Promise<QueryTemplate> {
    return templateOrThrow(
      await this.templates.create(actor, membership.organizationId, projectId, body),
    );
  }

  @Patch(':templateId')
  @RequirePermission('projects.manage')
  async update(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('projectId', uuid) projectId: string,
    @Param('templateId', uuid) templateId: string,
    @Body(new ZodValidationPipe(updateQueryTemplateRequestSchema))
    body: UpdateQueryTemplateRequest,
  ): Promise<QueryTemplate> {
    return templateOrThrow(
      await this.templates.update(actor, membership.organizationId, projectId, templateId, body),
    );
  }

  @Delete(':templateId')
  @RequirePermission('projects.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('projectId', uuid) projectId: string,
    @Param('templateId', uuid) templateId: string,
  ): Promise<void> {
    const removed = await this.templates.remove(
      actor,
      membership.organizationId,
      projectId,
      templateId,
    );
    if (!removed) throw queryTemplateNotFound();
  }
}

/** The evidence gathered about an incident (on opening, and again on request). */
@Controller('organizations/:orgId/incidents/:incidentId/investigations')
export class InvestigationsController {
  constructor(
    @Inject(InvestigationsService) private readonly investigations: InvestigationsService,
  ) {}

  /** The latest investigation with its evidence, or null when there is none. */
  @Get('latest')
  @RequirePermission('incidents.read')
  async latest(
    @CurrentMembership() membership: MembershipContext,
    @Param('incidentId', uuid) incidentId: string,
  ): Promise<Investigation | null> {
    const latest = await this.investigations.latest(membership.organizationId, incidentId);
    if (latest === 'incident_not_found') throw incidentNotFound();
    return latest;
  }

  /** Gathers the evidence again (202: the worker does it; the incident stream tells when done). */
  @Post()
  @RequirePermission('incidents.manage')
  @RateLimit(RATE_LIMITS.outboundPerUser)
  @HttpCode(HttpStatus.ACCEPTED)
  async request(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('incidentId', uuid) incidentId: string,
  ): Promise<Investigation> {
    const outcome = await this.investigations.request(actor, membership.organizationId, incidentId);
    if (outcome.status === 'incident_not_found') throw incidentNotFound();
    if (outcome.status === 'in_progress') throw investigationInProgress();
    return outcome.investigation;
  }
}
