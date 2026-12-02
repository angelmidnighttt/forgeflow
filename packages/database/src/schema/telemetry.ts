import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { sqlList, timestamptz } from './columns.js';
import { users } from './identity.js';
import { incidents } from './incidents.js';
import { integrations } from './integrations.js';
import { projects } from './projects.js';

/** What a query template asks its datasource for. */
export const EVIDENCE_KINDS = ['metric', 'log', 'trace', 'deployment'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
/** Query templates are metric, log or trace queries; deployments come from ForgeFlow itself. */
export const TEMPLATE_KINDS = ['metric', 'log', 'trace'] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const INVESTIGATION_STATUSES = ['pending', 'running', 'done', 'failed'] as const;
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];
export const INVESTIGATION_TRIGGERS = ['incident_opened', 'manual'] as const;
export type InvestigationTrigger = (typeof INVESTIGATION_TRIGGERS)[number];

/** ok: data within limits; truncated: cut at a limit; empty: nothing found; error: not obtained. */
export const EVIDENCE_STATUSES = ['ok', 'truncated', 'empty', 'error'] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

/**
 * A query a project runs against one of the organization's datasources (a Prometheus, Loki or
 * Tempo integration) when one of its incidents is investigated: PromQL, LogQL or TraceQL with
 * placeholders ({{environment}}, {{label.service}}…) filled from the incident. Run in `position`
 * order.
 */
export const queryTemplates = pgTable(
  'query_templates',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    projectId: uuid().notNull(),
    /** The datasource; deleting it deletes its templates. */
    integrationId: uuid().notNull(),
    kind: text().$type<TemplateKind>().notNull(),
    name: text().notNull(),
    query: text().notNull(),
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
      name: 'query_templates_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'query_templates_integration_fkey',
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete('cascade'),
    unique('query_templates_organization_id_key').on(t.organizationId, t.id),
    index('query_templates_project_position_idx').on(t.projectId, t.position),
    check('query_templates_kind_check', sql`${t.kind} IN (${sqlList(TEMPLATE_KINDS)})`),
  ],
);

/**
 * One gathering of evidence for an incident: when it opens, and again on request. The window is
 * the stretch of time around the incident the queries look at.
 */
export const investigations = pgTable(
  'investigations',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    incidentId: uuid().notNull(),
    status: text().$type<InvestigationStatus>().notNull(),
    trigger: text().$type<InvestigationTrigger>().notNull(),
    windowStart: timestamptz().notNull(),
    windowEnd: timestamptz().notNull(),
    requestedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** Why the whole investigation failed (a single query failing is an evidence row). */
    error: text(),
    startedAt: timestamptz(),
    finishedAt: timestamptz(),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    foreignKey({
      name: 'investigations_incident_fkey',
      columns: [t.organizationId, t.incidentId],
      foreignColumns: [incidents.organizationId, incidents.id],
    }).onDelete('cascade'),
    unique('investigations_organization_id_key').on(t.organizationId, t.id),
    index('investigations_incident_created_idx').on(t.incidentId, t.createdAt.desc().nullsFirst()),
    check('investigations_status_check', sql`${t.status} IN (${sqlList(INVESTIGATION_STATUSES)})`),
    check(
      'investigations_trigger_check',
      sql`${t.trigger} IN (${sqlList(INVESTIGATION_TRIGGERS)})`,
    ),
    check('investigations_window_check', sql`${t.windowStart} < ${t.windowEnd}`),
  ],
);

/**
 * One piece of evidence of an investigation: the bounded result of one query (metric series,
 * log lines with secrets redacted, trace summaries), or the deployments of the window. Only
 * references and excerpts: the telemetry itself stays in the user's backends. Never changed
 * once written (the api role cannot update or delete it).
 */
export const aiEvidence = pgTable(
  'ai_evidence',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    investigationId: uuid().notNull(),
    kind: text().$type<EvidenceKind>().notNull(),
    status: text().$type<EvidenceStatus>().notNull(),
    title: text().notNull(),
    /** The query as run (placeholders filled), or null for deployments. */
    query: text(),
    /** The template and datasource it came from; kept as history when they are deleted. */
    templateId: uuid().references(() => queryTemplates.id, { onDelete: 'set null' }),
    integrationId: uuid().references(() => integrations.id, { onDelete: 'set null' }),
    /** The bounded result, by kind (contracts: EvidenceData). */
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** What was cut, or why it failed. */
    note: text(),
    position: integer().notNull(),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    foreignKey({
      name: 'ai_evidence_investigation_fkey',
      columns: [t.organizationId, t.investigationId],
      foreignColumns: [investigations.organizationId, investigations.id],
    }).onDelete('cascade'),
    index('ai_evidence_investigation_position_idx').on(t.investigationId, t.position),
    check('ai_evidence_kind_check', sql`${t.kind} IN (${sqlList(EVIDENCE_KINDS)})`),
    check('ai_evidence_status_check', sql`${t.status} IN (${sqlList(EVIDENCE_STATUSES)})`),
  ],
);

export type QueryTemplateRow = typeof queryTemplates.$inferSelect;
export type InvestigationRow = typeof investigations.$inferSelect;
export type EvidenceRow = typeof aiEvidence.$inferSelect;
