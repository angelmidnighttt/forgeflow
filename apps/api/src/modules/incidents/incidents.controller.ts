import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  addIncidentNoteRequestSchema,
  createIncidentRequestSchema,
  incidentQuerySchema,
  updateIncidentRequestSchema,
  type AddIncidentNoteRequest,
  type CreateIncidentRequest,
  type Incident,
  type IncidentDetail,
  type IncidentEvent,
  type IncidentPage,
  type IncidentQuery,
  type UpdateIncidentRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { CurrentActor } from '../../common/decorators/current-actor.decorator.js';
import { CurrentMembership } from '../../common/decorators/current-membership.decorator.js';
import { RequirePermission } from '../../common/decorators/require-permission.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { MembershipContext } from '../../common/types/organization.types.js';
import {
  alertsStillFiring,
  incidentNotFound,
  invalidCursor,
  invalidTransition,
  notAMember,
  unknownTarget,
  versionConflict,
} from '../../common/utils/incident-errors.util.js';
import { IncidentsService } from './incidents.service.js';

const incidentId = new ZodValidationPipe(z.uuid());

@Controller('organizations/:orgId/incidents')
export class IncidentsController {
  constructor(@Inject(IncidentsService) private readonly incidents: IncidentsService) {}

  /** Newest first; `?active=true` for those not resolved yet. */
  @Get()
  @RequirePermission('incidents.read')
  async list(
    @CurrentMembership() membership: MembershipContext,
    @Query(new ZodValidationPipe(incidentQuerySchema)) query: IncidentQuery,
  ): Promise<IncidentPage> {
    const page = await this.incidents.list(membership.organizationId, query);
    if (page === 'invalid_cursor') throw invalidCursor();
    return page;
  }

  /** An incident with its alerts, timeline and email deliveries. */
  @Get(':incidentId')
  @RequirePermission('incidents.read')
  async get(
    @CurrentMembership() membership: MembershipContext,
    @Param('incidentId', incidentId) id: string,
  ): Promise<IncidentDetail> {
    const incident = await this.incidents.get(membership.organizationId, id);
    if (!incident) throw incidentNotFound();
    return incident;
  }

  /** Opens an incident by hand (no alert behind it). */
  @Post()
  @RequirePermission('incidents.manage')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Body(new ZodValidationPipe(createIncidentRequestSchema)) body: CreateIncidentRequest,
  ): Promise<Incident> {
    const outcome = await this.incidents.createManual(actor, membership.organizationId, body);
    switch (outcome.status) {
      case 'created':
        return outcome.incident;
      case 'project_not_found':
        throw unknownTarget('projectId');
      case 'environment_not_found':
        throw unknownTarget('environmentId');
    }
  }

  /** Status, severity or assignee, against the `version` the caller read. */
  @Patch(':incidentId')
  @RequirePermission('incidents.manage')
  async update(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('incidentId', incidentId) id: string,
    @Body(new ZodValidationPipe(updateIncidentRequestSchema)) body: UpdateIncidentRequest,
  ): Promise<Incident> {
    const outcome = await this.incidents.update(actor, membership.organizationId, id, body);
    switch (outcome.status) {
      case 'updated':
        return outcome.incident;
      case 'not_found':
        throw incidentNotFound();
      case 'version_conflict':
        throw versionConflict();
      case 'invalid_transition':
        throw invalidTransition();
      case 'alerts_firing':
        throw alertsStillFiring();
      case 'not_member':
        throw notAMember('assigneeId');
    }
  }

  @Post(':incidentId/notes')
  @RequirePermission('incidents.manage')
  @HttpCode(HttpStatus.CREATED)
  async addNote(
    @CurrentMembership() membership: MembershipContext,
    @CurrentActor() actor: AuditActor,
    @Param('incidentId', incidentId) id: string,
    @Body(new ZodValidationPipe(addIncidentNoteRequestSchema)) body: AddIncidentNoteRequest,
  ): Promise<IncidentEvent> {
    const event = await this.incidents.addNote(actor, membership.organizationId, id, body.body);
    if (!event) throw incidentNotFound();
    return event;
  }
}
