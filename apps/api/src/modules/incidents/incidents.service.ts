import { Inject, Injectable } from '@nestjs/common';
import {
  canTransition,
  severityRank,
  type CreateIncidentRequest,
  type Incident,
  type IncidentDetail,
  type IncidentEvent,
  type IncidentPage,
  type IncidentQuery,
  type UpdateIncidentRequest,
} from '@forgeflow/contracts';
import {
  alerts,
  deployments,
  environments,
  incidentAlerts,
  incidentEvents,
  incidents,
  notificationDeliveries,
  projects,
  users,
  type AlertRow,
  type DatabaseHandle,
  type DbExecutor,
  type IncidentEventRow,
  type IncidentRow,
} from '@forgeflow/database';
import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import { OPENED_INVESTIGATION_DELAY_SECONDS } from '../../common/constants/telemetry.constants.js';
import type {
  AlertMention,
  CreateIncidentOutcome,
  IncidentAttachment,
  NormalizedAlert,
  UpdateIncidentOutcome,
} from '../../common/types/alerting.types.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import { dedupKeyOf, incidentTitleOf, toAlert } from '../../common/utils/alerts.util.js';
import {
  after,
  decodeCursor,
  encodeCursor,
  preciseTimestamp,
} from '../../common/utils/cursor.util.js';
import { announceIncident } from '../../common/utils/incident-stream.util.js';
import { nonMembers, targetProblem } from '../../common/utils/organization-scope.util.js';
import { AuditService } from '../audit/audit.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { InvestigationsService } from '../telemetry/investigations.service.js';

/** Deployments of the environment this long before an incident starts join its timeline. */
export const DEPLOYMENT_WINDOW_MINUTES = 60;
/** At most this many alerts are named in one timeline entry (the count says how many in all). */
const MENTIONED_ALERTS = 20;

type Person = { id: string; name: string | null; email: string };

/**
 * Incidents: opened from alerts (one active per project, environment and alert name) or by
 * hand, worked through open → investigating → mitigating → resolved. Every change bumps
 * `version`, and a change based on an older version is refused. Changes add to the timeline,
 * are audited when people make them, and are announced to live streams at commit.
 */
@Injectable()
export class IncidentsService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(InvestigationsService) private readonly investigations: InvestigationsService,
  ) {}

  // ------------------------------------------------------------------------- from alerts (worker)

  /**
   * Puts a firing alert (mapped to a project) into the active incident of its key, or opens one.
   * Two alerts racing for the same key end in the same incident: the partial unique index lets
   * one insert win, and the other waits for it and then finds it.
   */
  async attachFiringAlert(
    tx: DbExecutor,
    alert: AlertRow,
    normalized: NormalizedAlert,
  ): Promise<IncidentAttachment> {
    const organizationId = alert.organizationId;
    const projectId = alert.projectId;
    if (!projectId) throw new Error('Only an alert mapped to a project opens an incident');
    const dedupKey = dedupKeyOf(projectId, alert.environmentId, alert.name);
    const inserted = await tx.execute<{ id: string }>(sql`
      INSERT INTO incidents (organization_id, project_id, environment_id, title, description,
                             status, severity, source, dedup_key, started_at)
      VALUES (${organizationId}, ${projectId}, ${alert.environmentId}, ${incidentTitleOf(normalized)},
              ${normalized.annotations.description ?? null}, 'open', ${alert.severity}, 'alert',
              ${dedupKey}, ${alert.startsAt.toISOString()}::timestamptz)
      ON CONFLICT (organization_id, dedup_key) WHERE status <> 'resolved' AND dedup_key IS NOT NULL
      DO NOTHING
      RETURNING id`);
    const openedId = inserted.rows[0]?.id;
    const [row] = openedId
      ? await tx.select().from(incidents).where(eq(incidents.id, openedId))
      : await tx
          .select()
          .from(incidents)
          .where(
            and(
              eq(incidents.organizationId, organizationId),
              eq(incidents.dedupKey, dedupKey),
              ne(incidents.status, 'resolved'),
            ),
          )
          .for('update');
    if (!row) throw new Error(`No active incident for ${dedupKey} although the insert conflicted`);

    await tx
      .insert(incidentAlerts)
      .values({ organizationId, incidentId: row.id, alertId: alert.id })
      .onConflictDoNothing();
    await tx.update(alerts).set({ incidentId: row.id }).where(eq(alerts.id, alert.id));

    if (openedId) {
      await this.event(tx, row, 'opened', null, {
        alert: { id: alert.id, name: alert.name },
        severity: alert.severity,
        summary: normalized.annotations.summary ?? null,
      });
      await this.linkRecentDeployments(tx, row);
      await this.audit.record(tx, {
        organizationId,
        actor: 'system',
        action: 'incident.created',
        target: { type: 'incident', id: row.id },
        metadata: { title: row.title, severity: row.severity, source: 'alert', alert: alert.name },
      });
      await this.notifications.onIncidentEvent(tx, row, 'incident.opened');
      // Evidence of the moment it fired, once the backends have had it for a bit.
      await this.investigations.schedule(
        tx,
        row,
        'incident_opened',
        null,
        OPENED_INVESTIGATION_DELAY_SECONDS,
      );
    } else if (severityRank(alert.severity) > severityRank(row.severity)) {
      // A worse alert makes the incident worse; a milder one never makes it milder.
      await tx
        .update(incidents)
        .set({ severity: alert.severity, version: sql`${incidents.version} + 1` })
        .where(eq(incidents.id, row.id));
      await this.event(tx, row, 'severity', null, {
        from: row.severity,
        to: alert.severity,
        alert: { id: alert.id, name: alert.name },
      });
    }
    await announceIncident(tx, organizationId, row.id, openedId ? 'created' : 'updated');
    return { incidentId: row.id, opened: openedId !== undefined };
  }

  /** One timeline entry for the alerts of a delivery that joined an incident already open. */
  async noteJoinedAlerts(
    tx: DbExecutor,
    incidentId: string,
    joined: AlertMention[],
  ): Promise<void> {
    const [row] = await tx.select().from(incidents).where(eq(incidents.id, incidentId));
    if (!row || joined.length === 0) return;
    await this.event(tx, row, 'alerts.firing', null, mention(joined));
    await announceIncident(tx, row.organizationId, row.id, 'updated');
  }

  /**
   * Records that alerts of an incident ended. When none fires any more the timeline says so, as
   * a hint: resolving stays a person's decision.
   */
  async onAlertsResolved(tx: DbExecutor, incidentId: string, ended: AlertMention[]): Promise<void> {
    const [row] = await tx.select().from(incidents).where(eq(incidents.id, incidentId));
    if (!row || ended.length === 0) return;
    await this.event(tx, row, 'alerts.resolved', null, mention(ended));
    if (row.status !== 'resolved' && (await this.firingCount(tx, row.id)) === 0) {
      await this.event(tx, row, 'alerts.cleared', null, {});
    }
    await announceIncident(tx, row.organizationId, row.id, 'updated');
  }

  private async linkRecentDeployments(tx: DbExecutor, incident: IncidentRow): Promise<void> {
    const since = new Date(incident.startedAt.getTime() - DEPLOYMENT_WINDOW_MINUTES * 60_000);
    const rows = await tx
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.organizationId, incident.organizationId),
          eq(deployments.projectId, incident.projectId),
          eq(deployments.kind, 'deployment'),
          incident.environmentId
            ? eq(deployments.environmentId, incident.environmentId)
            : undefined,
          gte(deployments.createdAt, since),
          lte(deployments.createdAt, incident.startedAt),
        ),
      )
      .orderBy(desc(deployments.createdAt))
      .limit(5);
    for (const d of rows.reverse()) {
      await this.event(tx, incident, 'deployment', null, {
        deploymentId: d.id,
        version: d.version ?? d.sha?.slice(0, 7) ?? null,
        // A GitHub deployment of a branch has the branch as its version: the commit tells which.
        sha: d.sha?.slice(0, 7) ?? null,
        status: d.status,
        environment: d.environmentName,
        creator: d.creator,
        deployedAt: d.createdAt.toISOString(),
        url: d.url,
      });
    }
  }

  // ------------------------------------------------------------------------------- by people

  async createManual(
    actor: AuditActor,
    organizationId: string,
    body: CreateIncidentRequest,
  ): Promise<CreateIncidentOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const problem = await targetProblem(tx, organizationId, body.projectId, body.environmentId);
      if (problem) return { status: problem };
      const [row] = await tx
        .insert(incidents)
        .values({
          organizationId,
          projectId: body.projectId,
          environmentId: body.environmentId,
          title: body.title,
          description: body.description || null,
          status: 'open',
          severity: body.severity,
          source: 'manual',
          startedAt: new Date(),
          createdBy: actor.userId,
        })
        .returning();
      if (!row) throw new Error('Incident insert returned no row');
      await this.event(tx, row, 'opened', actor.userId, { severity: row.severity });
      await this.linkRecentDeployments(tx, row);
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'incident.created',
        target: { type: 'incident', id: row.id },
        metadata: { title: row.title, severity: row.severity, source: 'manual' },
      });
      await this.notifications.onIncidentEvent(tx, row, 'incident.opened');
      await this.investigations.schedule(tx, row, 'incident_opened', actor.userId);
      await announceIncident(tx, organizationId, row.id, 'created');
      const [incident] = await this.views(tx, [row]);
      return { status: 'created' as const, incident: incident! };
    });
  }

  async update(
    actor: AuditActor,
    organizationId: string,
    incidentId: string,
    body: UpdateIncidentRequest,
  ): Promise<UpdateIncidentOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const [row] = await tx
        .select()
        .from(incidents)
        .where(and(eq(incidents.organizationId, organizationId), eq(incidents.id, incidentId)))
        .for('update');
      if (!row) return { status: 'not_found' as const };
      if (row.version !== body.version) return { status: 'version_conflict' as const };

      const changes: Partial<typeof incidents.$inferInsert> = {};
      const now = new Date();
      if (body.status !== undefined && body.status !== row.status) {
        if (!canTransition(row.status, body.status))
          return { status: 'invalid_transition' as const };
        if (
          body.status === 'resolved' &&
          !body.confirm &&
          (await this.firingCount(tx, row.id)) > 0
        ) {
          return { status: 'alerts_firing' as const };
        }
        changes.status = body.status;
        // Taking it up acknowledges it (moving straight to mitigating does too).
        if (body.status !== 'resolved' && !row.acknowledgedAt) {
          changes.acknowledgedAt = now;
          changes.acknowledgedBy = actor.userId;
        }
        if (body.status === 'resolved') {
          changes.resolvedAt = now;
          changes.resolvedBy = actor.userId;
        }
      }
      if (body.assigneeId !== undefined && body.assigneeId !== row.assigneeId) {
        if (body.assigneeId !== null) {
          const outsiders = await nonMembers(tx, organizationId, [body.assigneeId]);
          if (outsiders.length > 0) return { status: 'not_member' as const };
        }
        changes.assigneeId = body.assigneeId;
      }
      if (body.severity !== undefined && body.severity !== row.severity) {
        changes.severity = body.severity;
      }
      if (Object.keys(changes).length === 0) {
        const [unchanged] = await this.views(tx, [row]);
        return { status: 'updated' as const, incident: unchanged! };
      }

      const [updated] = await tx
        .update(incidents)
        .set({ ...changes, version: row.version + 1 })
        .where(eq(incidents.id, row.id))
        .returning();
      if (!updated) throw new Error('Incident update returned no row');

      const target = { type: 'incident' as const, id: row.id };
      if (changes.status) {
        await this.event(tx, updated, 'status', actor.userId, {
          from: row.status,
          to: changes.status,
          ...(changes.acknowledgedAt ? { acknowledged: true } : {}),
          ...(changes.status === 'resolved' && body.confirm ? { confirmed: true } : {}),
        });
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'incident.status_changed',
          target,
          metadata: { title: row.title, from: row.status, to: changes.status },
        });
        if (changes.status === 'resolved') {
          await this.notifications.onIncidentEvent(tx, updated, 'incident.resolved');
        }
      }
      if (changes.severity) {
        await this.event(tx, updated, 'severity', actor.userId, {
          from: row.severity,
          to: changes.severity,
        });
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'incident.severity_changed',
          target,
          metadata: { title: row.title, from: row.severity, to: changes.severity },
        });
      }
      if (changes.assigneeId !== undefined) {
        await this.event(tx, updated, 'assigned', actor.userId, { assigneeId: changes.assigneeId });
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'incident.assigned',
          target,
          metadata: { title: row.title, from: row.assigneeId, to: changes.assigneeId },
        });
      }
      await announceIncident(tx, organizationId, row.id, 'updated');
      const [incident] = await this.views(tx, [updated]);
      return { status: 'updated' as const, incident: incident! };
    });
  }

  /** Adds a note to the timeline (notes are not audited: the timeline is their record). */
  async addNote(
    actor: AuditActor,
    organizationId: string,
    incidentId: string,
    body: string,
  ): Promise<IncidentEvent | undefined> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const [row] = await tx
        .select()
        .from(incidents)
        .where(and(eq(incidents.organizationId, organizationId), eq(incidents.id, incidentId)));
      if (!row) return undefined;
      const event = await this.event(tx, row, 'note', actor.userId, { body });
      await announceIncident(tx, organizationId, row.id, 'updated');
      const [view] = await this.eventViews(tx, [event]);
      return view;
    });
  }

  // ------------------------------------------------------------------------------ remediation

  /**
   * A remediation's step on the incident's timeline (proposed, voted, approved, executing…),
   * announced to live streams at commit. `actorUserId` null: ForgeFlow did it.
   */
  async noteRemediation(
    tx: DbExecutor,
    incidentId: string,
    type: string,
    actorUserId: string | null,
    data: Record<string, unknown>,
  ): Promise<void> {
    const [row] = await tx.select().from(incidents).where(eq(incidents.id, incidentId));
    if (!row) return;
    await this.event(tx, row, type, actorUserId, data);
    await announceIncident(tx, row.organizationId, row.id, 'updated');
  }

  /**
   * Resolves the incident once a remediation verified the environment recovered: by ForgeFlow
   * (no person), recorded on the timeline with the remediation, audited and notified like a
   * person's resolution. False when it was resolved already.
   */
  async resolveByRemediation(
    tx: DbExecutor,
    incidentId: string,
    remediation: { recommendationId: string; title: string },
  ): Promise<boolean> {
    const [row] = await tx
      .select()
      .from(incidents)
      .where(eq(incidents.id, incidentId))
      .for('update');
    if (!row || row.status === 'resolved') return false;
    const [updated] = await tx
      .update(incidents)
      .set({
        status: 'resolved',
        resolvedAt: new Date(),
        resolvedBy: null,
        version: row.version + 1,
      })
      .where(eq(incidents.id, row.id))
      .returning();
    if (!updated) throw new Error('Incident update returned no row');
    await this.event(tx, updated, 'status', null, {
      from: row.status,
      to: 'resolved',
      remediation,
    });
    await this.audit.record(tx, {
      organizationId: row.organizationId,
      actor: 'system',
      action: 'incident.status_changed',
      target: { type: 'incident', id: row.id },
      metadata: { title: row.title, from: row.status, to: 'resolved', remediation },
    });
    await this.notifications.onIncidentEvent(tx, updated, 'incident.resolved');
    await announceIncident(tx, row.organizationId, row.id, 'updated');
    return true;
  }

  /**
   * A remediation failed and the incident stays open: the timeline says so (the caller did),
   * and the people of the matching notification rules plus `people` (who proposed and approved
   * it) are emailed, once per incident each.
   */
  async escalate(tx: DbExecutor, incidentId: string, people: string[]): Promise<void> {
    const [row] = await tx.select().from(incidents).where(eq(incidents.id, incidentId));
    if (!row || row.status === 'resolved') return;
    await this.notifications.onIncidentEvent(tx, row, 'remediation.failed', people);
  }

  // --------------------------------------------------------------------------------- reading

  async list(
    organizationId: string,
    query: IncidentQuery,
  ): Promise<IncidentPage | 'invalid_cursor'> {
    const position = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (position === null) return 'invalid_cursor';
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select({ row: incidents, at: preciseTimestamp(incidents.createdAt) })
        .from(incidents)
        .where(
          and(
            eq(incidents.organizationId, organizationId),
            query.status ? eq(incidents.status, query.status) : undefined,
            query.active === 'true' ? ne(incidents.status, 'resolved') : undefined,
            query.active === 'false' ? eq(incidents.status, 'resolved') : undefined,
            query.severity ? eq(incidents.severity, query.severity) : undefined,
            query.projectId ? eq(incidents.projectId, query.projectId) : undefined,
            position ? after(incidents.createdAt, incidents.id, position) : undefined,
          ),
        )
        .orderBy(desc(incidents.createdAt), desc(incidents.id))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        incidents: await this.views(
          tx,
          page.map((r) => r.row),
        ),
        nextCursor:
          rows.length > query.limit && last ? encodeCursor({ at: last.at, id: last.row.id }) : null,
      };
    });
  }

  async get(organizationId: string, incidentId: string): Promise<IncidentDetail | undefined> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const [row] = await tx
        .select()
        .from(incidents)
        .where(and(eq(incidents.organizationId, organizationId), eq(incidents.id, incidentId)));
      if (!row) return undefined;
      const [view] = await this.views(tx, [row]);
      const alertRows = await tx
        .select({ alert: alerts, project: projects.name, environment: environments.name })
        .from(incidentAlerts)
        .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
        .leftJoin(projects, eq(projects.id, alerts.projectId))
        .leftJoin(environments, eq(environments.id, alerts.environmentId))
        .where(eq(incidentAlerts.incidentId, row.id))
        .orderBy(desc(alerts.startsAt), desc(alerts.id));
      const events = await tx
        .select()
        .from(incidentEvents)
        .where(eq(incidentEvents.incidentId, row.id))
        .orderBy(asc(incidentEvents.createdAt), asc(incidentEvents.id));
      const deliveries = await tx
        .select({ delivery: notificationDeliveries, name: users.name, email: users.email })
        .from(notificationDeliveries)
        .innerJoin(users, eq(users.id, notificationDeliveries.recipientUserId))
        .where(eq(notificationDeliveries.incidentId, row.id))
        .orderBy(asc(notificationDeliveries.createdAt), asc(notificationDeliveries.id));
      return {
        ...view!,
        alertList: alertRows.map((r) => toAlert(r.alert, r.project, r.environment)),
        timeline: await this.eventViews(tx, events),
        notifications: deliveries.map(({ delivery, name, email }) => ({
          id: delivery.id,
          event: delivery.event,
          recipient: { id: delivery.recipientUserId, name, email },
          status: delivery.status,
          reason: delivery.reason,
          sentAt: delivery.sentAt?.toISOString() ?? null,
          createdAt: delivery.createdAt.toISOString(),
        })),
      };
    });
  }

  // --------------------------------------------------------------------------------- helpers

  private async firingCount(tx: DbExecutor, incidentId: string): Promise<number> {
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(incidentAlerts)
      .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
      .where(and(eq(incidentAlerts.incidentId, incidentId), eq(alerts.status, 'firing')));
    return row?.n ?? 0;
  }

  private async event(
    tx: DbExecutor,
    incident: Pick<IncidentRow, 'id' | 'organizationId'>,
    type: string,
    actorUserId: string | null,
    data: Record<string, unknown>,
  ): Promise<IncidentEventRow> {
    const [row] = await tx
      .insert(incidentEvents)
      .values({
        organizationId: incident.organizationId,
        incidentId: incident.id,
        type,
        actorUserId,
        data,
      })
      .returning();
    if (!row) throw new Error('Incident event insert returned no row');
    return row;
  }

  private async people(tx: DbExecutor, ids: (string | null)[]): Promise<Map<string, Person>> {
    const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
    if (wanted.length === 0) return new Map();
    const rows = await tx
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(inArray(users.id, wanted));
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async eventViews(tx: DbExecutor, rows: IncidentEventRow[]): Promise<IncidentEvent[]> {
    const people = await this.people(
      tx,
      rows.map((r) => r.actorUserId),
    );
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      actor: r.actorUserId ? (people.get(r.actorUserId) ?? null) : null,
      data: r.data,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** API views of incident rows: project and environment names, people, alert counts. */
  private async views(tx: DbExecutor, rows: IncidentRow[]): Promise<Incident[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const projectRows = await tx
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, [...new Set(rows.map((r) => r.projectId))]));
    const projectNames = new Map(projectRows.map((p) => [p.id, p.name]));
    const environmentIds = [
      ...new Set(rows.map((r) => r.environmentId).filter((id): id is string => id !== null)),
    ];
    const environmentRows =
      environmentIds.length === 0
        ? []
        : await tx
            .select({ id: environments.id, name: environments.name })
            .from(environments)
            .where(inArray(environments.id, environmentIds));
    const environmentNames = new Map(environmentRows.map((e) => [e.id, e.name]));
    const countRows = await tx
      .select({
        incidentId: incidentAlerts.incidentId,
        firing: sql<number>`(count(*) filter (where ${alerts.status} = 'firing'))::int`,
        resolved: sql<number>`(count(*) filter (where ${alerts.status} = 'resolved'))::int`,
      })
      .from(incidentAlerts)
      .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
      .where(inArray(incidentAlerts.incidentId, ids))
      .groupBy(incidentAlerts.incidentId);
    const counts = new Map(countRows.map((c) => [c.incidentId, c]));
    const people = await this.people(
      tx,
      rows.flatMap((r) => [r.acknowledgedBy, r.assigneeId, r.resolvedBy]),
    );
    const personOf = (id: string | null) => (id ? (people.get(id) ?? null) : null);
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      status: r.status,
      severity: r.severity,
      source: r.source,
      project: { id: r.projectId, name: projectNames.get(r.projectId) ?? '' },
      environment: r.environmentId
        ? { id: r.environmentId, name: environmentNames.get(r.environmentId) ?? '' }
        : null,
      startedAt: r.startedAt.toISOString(),
      acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
      acknowledgedBy: personOf(r.acknowledgedBy),
      assignee: personOf(r.assigneeId),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
      resolvedBy: personOf(r.resolvedBy),
      alerts: {
        firing: counts.get(r.id)?.firing ?? 0,
        resolved: counts.get(r.id)?.resolved ?? 0,
      },
      version: r.version,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }
}

function mention(list: AlertMention[]): Record<string, unknown> {
  return { count: list.length, alerts: list.slice(0, MENTIONED_ALERTS) };
}
