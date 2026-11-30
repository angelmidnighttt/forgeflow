import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  alertmanagerPayloadSchema,
  genericAlertPayloadSchema,
  type AlertPage,
  type AlertQuery,
} from '@forgeflow/contracts';
import {
  alertRules,
  alerts,
  environments,
  integrations,
  projects,
  type AlertRow,
  type AlertRuleRow,
  type DatabaseHandle,
  type DbExecutor,
} from '@forgeflow/database';
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import type {
  AlertMention,
  AlertsReceivedPayload,
  NormalizedAlert,
} from '../../common/types/alerting.types.js';
import type { ClaimedOutboxEvent } from '../../common/types/outbox.types.js';
import {
  environmentLabelOf,
  matchRule,
  normalizeAlertmanager,
  normalizeGeneric,
  toAlert,
} from '../../common/utils/alerts.util.js';
import {
  after,
  decodeCursor,
  encodeCursor,
  preciseTimestamp,
} from '../../common/utils/cursor.util.js';
import { PermanentOutboxError } from '../../common/utils/outbox.util.js';
import { IncidentsService } from '../incidents/incidents.service.js';

/** The outbox topic forgeflow_record_alert_delivery() writes. */
export const ALERTS_RECEIVED_TOPIC = 'alerts.received';

/** What became of one alert of a delivery. Undefined: nothing (a stale or repeated state). */
interface Upserted {
  row: AlertRow;
  /** It was firing and this delivery ended it. */
  ended: boolean;
}

/** environment names (lower case) → id, per project. */
type EnvironmentIndex = Map<string, Map<string, string>>;

export function alertsReceivedPayload(event: ClaimedOutboxEvent): AlertsReceivedPayload {
  const p = event.payload;
  if (
    typeof p.deliveryId !== 'string' ||
    typeof p.integrationId !== 'string' ||
    (p.kind !== 'alertmanager' && p.kind !== 'webhook')
  ) {
    throw new PermanentOutboxError('Malformed alerts.received payload');
  }
  return { deliveryId: p.deliveryId, integrationId: p.integrationId, kind: p.kind, body: p.body };
}

/**
 * Alerts: what alert sources reported, one row per firing (source, fingerprint, start). The
 * worker maps each to a project by the label rules and puts firing ones into incidents; alerts
 * no rule maps are kept for the "unmapped" list and open nothing.
 */
@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);

  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(IncidentsService) private readonly incidents: IncidentsService,
  ) {}

  /** Newest activity first; `mapped=false` lists the alerts no rule caught. */
  async list(organizationId: string, query: AlertQuery): Promise<AlertPage | 'invalid_cursor'> {
    const position = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (position === null) return 'invalid_cursor';
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select({
          alert: alerts,
          project: projects.name,
          environment: environments.name,
          at: preciseTimestamp(alerts.lastReceivedAt),
        })
        .from(alerts)
        .leftJoin(projects, eq(projects.id, alerts.projectId))
        .leftJoin(environments, eq(environments.id, alerts.environmentId))
        .where(
          and(
            eq(alerts.organizationId, organizationId),
            query.mapped === 'true' ? isNotNull(alerts.projectId) : undefined,
            query.mapped === 'false' ? isNull(alerts.projectId) : undefined,
            query.status ? eq(alerts.status, query.status) : undefined,
            position ? after(alerts.lastReceivedAt, alerts.id, position) : undefined,
          ),
        )
        .orderBy(desc(alerts.lastReceivedAt), desc(alerts.id))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        alerts: page.map((r) => toAlert(r.alert, r.project, r.environment)),
        nextCursor:
          rows.length > query.limit && last
            ? encodeCursor({ at: last.at, id: last.alert.id })
            : null,
      };
    });
  }

  /**
   * The worker's handler of `alerts.received`: one delivery, in one transaction. Idempotent: a
   * reclaimed event finds its alerts in the state it left them and changes nothing more.
   */
  async handle(event: ClaimedOutboxEvent): Promise<void> {
    const payload = alertsReceivedPayload(event);
    const organizationId = event.organizationId;
    if (!organizationId) throw new PermanentOutboxError('alerts.received without an organization');
    const now = new Date();
    let normalized: NormalizedAlert[];
    if (payload.kind === 'alertmanager') {
      const parsed = alertmanagerPayloadSchema.safeParse(payload.body);
      if (!parsed.success) throw new PermanentOutboxError('Invalid Alertmanager payload');
      normalized = normalizeAlertmanager(parsed.data);
    } else {
      const parsed = genericAlertPayloadSchema.safeParse(payload.body);
      if (!parsed.success) throw new PermanentOutboxError('Invalid alert webhook payload');
      normalized = normalizeGeneric(parsed.data, now);
    }

    await this.database.withTenant({ organizationId }, async (tx) => {
      const [integration] = await tx
        .select({ id: integrations.id })
        .from(integrations)
        .where(eq(integrations.id, payload.integrationId));
      if (!integration) {
        this.logger.log(
          { integrationId: payload.integrationId },
          'Alerts of a removed integration; ignored',
        );
        return;
      }
      const rules = await tx
        .select()
        .from(alertRules)
        .where(eq(alertRules.organizationId, organizationId))
        .orderBy(asc(alertRules.position), asc(alertRules.createdAt), asc(alertRules.id));
      const environmentIndex = await this.environmentIndex(tx, rules);

      const joined = new Map<string, AlertMention[]>();
      const ended = new Map<string, AlertMention[]>();
      for (const alert of normalized) {
        const upserted = await this.upsert(tx, organizationId, payload.integrationId, alert, now);
        if (!upserted) continue;
        let row = upserted.row;
        // Mapped once; an alert no rule caught is tried again on each delivery, so a rule
        // added later picks up what still fires.
        if (row.projectId === null) {
          const target = mapTarget(rules, environmentIndex, row.labels);
          if (target) {
            const [mapped] = await tx
              .update(alerts)
              .set(target)
              .where(eq(alerts.id, row.id))
              .returning();
            if (mapped) row = mapped;
          }
        }
        if (row.status === 'firing' && row.projectId && !row.incidentId) {
          const attachment = await this.incidents.attachFiringAlert(tx, row, alert);
          if (!attachment.opened) push(joined, attachment.incidentId, row);
        }
        if (upserted.ended && row.incidentId) push(ended, row.incidentId, row);
      }
      for (const [incidentId, list] of joined) {
        await this.incidents.noteJoinedAlerts(tx, incidentId, list);
      }
      for (const [incidentId, list] of ended) {
        await this.incidents.onAlertsResolved(tx, incidentId, list);
      }
    });
  }

  /**
   * Writes one alert's new state. A firing is identified by (source, fingerprint, start); once
   * resolved it stays resolved, so an old "firing" arriving late changes nothing.
   */
  private async upsert(
    tx: DbExecutor,
    organizationId: string,
    integrationId: string,
    alert: NormalizedAlert,
    now: Date,
  ): Promise<Upserted | undefined> {
    const fields = {
      name: alert.name,
      severity: alert.severity,
      labels: alert.labels,
      annotations: alert.annotations,
      sourceUrl: alert.sourceUrl,
      lastReceivedAt: now,
    };
    const returning = { ...getTableColumns(alerts), inserted: sql<boolean>`(xmax = 0)` };

    if (alert.startsAt === null) {
      // The plain webhook without a start: it continues the firing on record, if any.
      const [current] = await tx
        .select()
        .from(alerts)
        .where(
          and(
            eq(alerts.integrationId, integrationId),
            eq(alerts.fingerprint, alert.fingerprint),
            eq(alerts.status, 'firing'),
          ),
        )
        .orderBy(desc(alerts.startsAt))
        .limit(1)
        .for('update');
      if (alert.status === 'resolved') {
        if (!current) return undefined;
        const [row] = await tx
          .update(alerts)
          .set({ ...fields, status: 'resolved', endsAt: alert.endsAt ?? now })
          .where(eq(alerts.id, current.id))
          .returning();
        return row ? { row, ended: true } : undefined;
      }
      if (current) {
        const [row] = await tx
          .update(alerts)
          .set(fields)
          .where(eq(alerts.id, current.id))
          .returning();
        return row ? { row, ended: false } : undefined;
      }
      const [row] = await tx
        .insert(alerts)
        .values({
          ...fields,
          organizationId,
          integrationId,
          fingerprint: alert.fingerprint,
          status: 'firing',
          startsAt: now,
        })
        .onConflictDoNothing()
        .returning();
      return row ? { row, ended: false } : undefined;
    }

    const key = {
      organizationId,
      integrationId,
      fingerprint: alert.fingerprint,
      startsAt: alert.startsAt,
    };
    const target = [alerts.integrationId, alerts.fingerprint, alerts.startsAt];
    if (alert.status === 'firing') {
      const [row] = await tx
        .insert(alerts)
        .values({ ...fields, ...key, status: 'firing' })
        .onConflictDoUpdate({ target, set: fields, setWhere: eq(alerts.status, 'firing') })
        .returning();
      return row ? { row, ended: false } : undefined;
    }
    const endsAt = alert.endsAt ?? now;
    const [result] = await tx
      .insert(alerts)
      .values({ ...fields, ...key, status: 'resolved', endsAt })
      .onConflictDoUpdate({
        target,
        set: { ...fields, status: 'resolved', endsAt },
        setWhere: eq(alerts.status, 'firing'),
      })
      .returning(returning);
    if (!result) return undefined;
    const { inserted, ...row } = result;
    // Inserted: an alert whose firing was never seen (kept for the record, opens nothing).
    return { row, ended: !inserted };
  }

  private async environmentIndex(tx: DbExecutor, rules: AlertRuleRow[]): Promise<EnvironmentIndex> {
    const index: EnvironmentIndex = new Map();
    const projectIds = [...new Set(rules.map((r) => r.projectId))];
    if (projectIds.length === 0) return index;
    const rows = await tx
      .select({ id: environments.id, projectId: environments.projectId, name: environments.name })
      .from(environments)
      .where(inArray(environments.projectId, projectIds));
    for (const row of rows) {
      let names = index.get(row.projectId);
      if (!names) {
        names = new Map();
        index.set(row.projectId, names);
      }
      names.set(row.name.toLowerCase(), row.id);
    }
    return index;
  }
}

/**
 * The project (and environment) of an alert: the first matching rule's, with the environment
 * the rule names or else the one its `environment` / `env` / `namespace` label names.
 */
function mapTarget(
  rules: AlertRuleRow[],
  environmentIndex: EnvironmentIndex,
  labels: Record<string, string>,
): { projectId: string; environmentId: string | null } | undefined {
  const rule = matchRule(rules, labels);
  if (!rule) return undefined;
  if (rule.environmentId) return { projectId: rule.projectId, environmentId: rule.environmentId };
  const name = environmentLabelOf(labels)?.toLowerCase();
  return {
    projectId: rule.projectId,
    environmentId: name ? (environmentIndex.get(rule.projectId)?.get(name) ?? null) : null,
  };
}

function push(map: Map<string, AlertMention[]>, incidentId: string, row: AlertRow): void {
  const list = map.get(incidentId);
  const mention = { id: row.id, name: row.name };
  if (list) list.push(mention);
  else map.set(incidentId, [mention]);
}
