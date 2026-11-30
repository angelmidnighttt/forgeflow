import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sqlList, timestamptz } from './columns.js';
import { users } from './identity.js';
import { integrations } from './integrations.js';
import { environments, projects } from './projects.js';

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const ALERT_STATUSES = ['firing', 'resolved'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];
export const INCIDENT_STATUSES = ['open', 'investigating', 'mitigating', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const INCIDENT_SOURCES = ['alert', 'manual'] as const;
export type IncidentSource = (typeof INCIDENT_SOURCES)[number];
export const NOTIFICATION_STATUSES = ['pending', 'sent', 'suppressed'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

/**
 * Which project (and environment) an alert belongs to: every label of `matchers` must equal the
 * alert's. Rules are tried by `position`; the first that matches wins.
 */
export const alertRules = pgTable(
  'alert_rules',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    name: text().notNull(),
    /** Label name → required value, e.g. { "service": "checkout" }. */
    matchers: jsonb().$type<Record<string, string>>().notNull(),
    projectId: uuid().notNull(),
    /** Null: the environment comes from the alert's `environment` / `env` label, by name. */
    environmentId: uuid(),
    position: integer().notNull(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({
      name: 'alert_rules_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'alert_rules_environment_fkey',
      columns: [t.organizationId, t.environmentId],
      foreignColumns: [environments.organizationId, environments.id],
    }).onDelete('cascade'),
    index('alert_rules_organization_position_idx').on(t.organizationId, t.position),
  ],
);

/**
 * One firing of an alert: Alertmanager's fingerprint plus when it started (a later firing of the
 * same alert is a new row). Unmapped alerts (no rule matched) have no project and no incident.
 */
export const alerts = pgTable(
  'alerts',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    integrationId: uuid().notNull(),
    fingerprint: text().notNull(),
    /** The alertname label. */
    name: text().notNull(),
    status: text().$type<AlertStatus>().notNull(),
    severity: text().$type<Severity>().notNull(),
    labels: jsonb().$type<Record<string, string>>().notNull(),
    annotations: jsonb().$type<Record<string, string>>().notNull(),
    /** Where the alert can be seen at its source (Prometheus graph). */
    sourceUrl: text(),
    projectId: uuid(),
    environmentId: uuid(),
    incidentId: uuid(),
    startsAt: timestamptz().notNull(),
    endsAt: timestamptz(),
    lastReceivedAt: timestamptz().notNull().defaultNow(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({
      name: 'alerts_integration_fkey',
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'alerts_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }),

    foreignKey({
      name: 'alerts_environment_fkey',
      columns: [t.organizationId, t.environmentId],
      foreignColumns: [environments.organizationId, environments.id],
    }),

    unique('alerts_organization_id_key').on(t.organizationId, t.id),
    uniqueIndex('alerts_firing_key').on(t.integrationId, t.fingerprint, t.startsAt),
    index('alerts_incident_idx').on(t.incidentId),
    // Newest first per organization (the unmapped list).
    index('alerts_organization_received_idx').on(
      t.organizationId,
      t.lastReceivedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    check('alerts_status_check', sql`${t.status} IN (${sqlList(ALERT_STATUSES)})`),
    check('alerts_severity_check', sql`${t.severity} IN (${sqlList(SEVERITIES)})`),
  ],
);

export const incidents = pgTable(
  'incidents',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    projectId: uuid().notNull(),
    environmentId: uuid(),
    title: text().notNull(),
    description: text(),
    status: text().$type<IncidentStatus>().notNull(),
    severity: text().$type<Severity>().notNull(),
    source: text().$type<IncidentSource>().notNull(),
    /** project:environment:alertname for incidents from alerts; at most one active per key. */
    dedupKey: text(),
    startedAt: timestamptz().notNull(),
    acknowledgedAt: timestamptz(),
    acknowledgedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    assigneeId: uuid().references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamptz(),
    resolvedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** Optimistic concurrency: every change bumps it, a change based on an older one is refused. */
    version: integer().notNull().default(1),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({
      name: 'incidents_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'incidents_environment_fkey',
      columns: [t.organizationId, t.environmentId],
      foreignColumns: [environments.organizationId, environments.id],
    }),

    unique('incidents_organization_id_key').on(t.organizationId, t.id),
    uniqueIndex('incidents_active_dedup_key')
      .on(t.organizationId, t.dedupKey)
      .where(sql`${t.status} <> 'resolved' AND ${t.dedupKey} IS NOT NULL`),
    index('incidents_organization_created_idx').on(
      t.organizationId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    check('incidents_status_check', sql`${t.status} IN (${sqlList(INCIDENT_STATUSES)})`),
    check('incidents_severity_check', sql`${t.severity} IN (${sqlList(SEVERITIES)})`),
    check('incidents_source_check', sql`${t.source} IN (${sqlList(INCIDENT_SOURCES)})`),
  ],
);

export const incidentAlerts = pgTable(
  'incident_alerts',
  {
    organizationId: uuid().notNull(),
    incidentId: uuid().notNull(),
    alertId: uuid().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.incidentId, t.alertId] }),
    foreignKey({
      name: 'incident_alerts_incident_fkey',
      columns: [t.organizationId, t.incidentId],
      foreignColumns: [incidents.organizationId, incidents.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'incident_alerts_alert_fkey',
      columns: [t.organizationId, t.alertId],
      foreignColumns: [alerts.organizationId, alerts.id],
    }).onDelete('cascade'),
  ],
);

/** The timeline of an incident: what happened to it, by whom, in order. */
export const incidentEvents = pgTable(
  'incident_events',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    incidentId: uuid().notNull(),
    /** opened, alert.firing, alert.resolved, alerts.cleared, deployment, acknowledged, status, assigned, note… */
    type: text().notNull(),
    actorUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    foreignKey({
      name: 'incident_events_incident_fkey',
      columns: [t.organizationId, t.incidentId],
      foreignColumns: [incidents.organizationId, incidents.id],
    }).onDelete('cascade'),
    index('incident_events_incident_created_idx').on(t.incidentId, t.createdAt, t.id),
  ],
);

/**
 * Who is emailed about which incidents: null project / environment means every one; only
 * incidents of `minSeverity` or worse. Recipients are members of the organization.
 */
export const notificationRules = pgTable(
  'notification_rules',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    name: text().notNull(),
    projectId: uuid(),
    environmentId: uuid(),
    minSeverity: text().$type<Severity>().notNull(),
    recipientUserIds: uuid().array().notNull(),
    enabled: boolean().notNull().default(true),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({
      name: 'notification_rules_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'notification_rules_environment_fkey',
      columns: [t.organizationId, t.environmentId],
      foreignColumns: [environments.organizationId, environments.id],
    }).onDelete('cascade'),
    unique('notification_rules_organization_id_key').on(t.organizationId, t.id),
    check('notification_rules_severity_check', sql`${t.minSeverity} IN (${sqlList(SEVERITIES)})`),
  ],
);

/** One email about one incident event to one person: recorded once, sent through the outbox. */
export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    incidentId: uuid().notNull(),
    /** The rule that sent it; kept as history when the rule is deleted. */
    ruleId: uuid().references(() => notificationRules.id, { onDelete: 'set null' }),
    /** incident.opened, incident.resolved */
    event: text().notNull(),
    recipientUserId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text().$type<NotificationStatus>().notNull(),
    /** Why it was not sent (suppressed during an alert storm) or the last sending error. */
    reason: text(),
    attempts: integer().notNull().default(0),
    createdAt: timestamptz().notNull().defaultNow(),
    sentAt: timestamptz(),
  },
  (t) => [
    foreignKey({
      name: 'notification_deliveries_incident_fkey',
      columns: [t.organizationId, t.incidentId],
      foreignColumns: [incidents.organizationId, incidents.id],
    }).onDelete('cascade'),
    uniqueIndex('notification_deliveries_once_key').on(t.incidentId, t.event, t.recipientUserId),
    index('notification_deliveries_recipient_created_idx').on(t.recipientUserId, t.createdAt),
    check(
      'notification_deliveries_status_check',
      sql`${t.status} IN (${sqlList(NOTIFICATION_STATUSES)})`,
    ),
  ],
);

export type AlertRuleRow = typeof alertRules.$inferSelect;
export type AlertRow = typeof alerts.$inferSelect;
export type IncidentRow = typeof incidents.$inferSelect;
export type IncidentEventRow = typeof incidentEvents.$inferSelect;
export type NotificationRuleRow = typeof notificationRules.$inferSelect;
export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
