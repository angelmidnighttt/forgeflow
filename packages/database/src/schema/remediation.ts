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
import { incidents } from './incidents.js';
import { integrations } from './integrations.js';
import { environments, projects } from './projects.js';
import { ORGANIZATION_ROLES, organizations, type OrganizationRole } from './tenancy.js';

/** The allowlist (same as ACTION_TYPES in contracts): nothing else can be stored or executed. */
export const ACTION_TYPES = ['rollback_deployment', 'call_webhook'] as const;
export type ActionType = (typeof ACTION_TYPES)[number];
export const ACTION_ADAPTERS = ['github_actions', 'webhook', 'simulated'] as const;
export type ActionAdapter = (typeof ACTION_ADAPTERS)[number];
export const RECOMMENDATION_STATUSES = [
  'awaiting_approval',
  'approved',
  'rejected',
  'expired',
  'cancelled',
  'blocked',
  'executing',
  'verifying',
  'succeeded',
  'failed',
] as const;
export type RecommendationStatus = (typeof RECOMMENDATION_STATUSES)[number];
export const RECOMMENDATION_SOURCES = ['manual', 'ai'] as const;
export type RecommendationSource = (typeof RECOMMENDATION_SOURCES)[number];
export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export const VOTE_DECISIONS = ['approve', 'reject'] as const;
export type VoteDecision = (typeof VOTE_DECISIONS)[number];
export const AUTOMATION_RUN_STATUSES = ['executing', 'verifying', 'succeeded', 'failed'] as const;
export type AutomationRunStatus = (typeof AUTOMATION_RUN_STATUSES)[number];

/**
 * What ForgeFlow may do to one environment of a project, set up beforehand by the organization's
 * managers: an action of the allowlist, the adapter that carries it out (and the integration it
 * goes through: a GitHub installation, an action webhook; none when simulated), its settings and
 * how recovery is verified. A proposal only picks one and gives its parameters.
 */
export const remediationActions = pgTable(
  'remediation_actions',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    projectId: uuid().notNull(),
    environmentId: uuid().notNull(),
    name: text().notNull(),
    actionType: text().$type<ActionType>().notNull(),
    adapter: text().$type<ActionAdapter>().notNull(),
    integrationId: uuid(),
    /** The adapter's settings (contracts: ACTION_CONFIG_SCHEMAS); never secrets. */
    config: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** contracts: Verification. */
    verification: jsonb().$type<Record<string, unknown>>().notNull(),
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
      name: 'remediation_actions_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'remediation_actions_environment_fkey',
      columns: [t.organizationId, t.environmentId],
      foreignColumns: [environments.organizationId, environments.id],
    }).onDelete('cascade'),
    // The api refuses to delete a webhook actions send to; a GitHub installation that goes takes
    // its actions with it (they could not run any more).
    foreignKey({
      name: 'remediation_actions_integration_fkey',
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete('cascade'),
    unique('remediation_actions_organization_id_key').on(t.organizationId, t.id),
    uniqueIndex('remediation_actions_environment_name_key').on(
      t.environmentId,
      sql`lower(${t.name})`,
    ),
    index('remediation_actions_project_idx').on(t.organizationId, t.projectId),
    check('remediation_actions_type_check', sql`${t.actionType} IN (${sqlList(ACTION_TYPES)})`),
    check('remediation_actions_adapter_check', sql`${t.adapter} IN (${sqlList(ACTION_ADAPTERS)})`),
    check(
      'remediation_actions_integration_check',
      sql`(${t.adapter} = 'simulated') = (${t.integrationId} IS NULL)`,
    ),
  ],
);

/**
 * An organization's approval policy and kill switch (one row, made on first change; missing
 * means the defaults). The kill switch stops every remediation of the organization before it
 * executes, whatever was approved.
 */
export const automationSettings = pgTable(
  'automation_settings',
  {
    organizationId: uuid()
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    killSwitch: boolean().notNull().default(false),
    killSwitchReason: text(),
    killSwitchChangedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    killSwitchChangedAt: timestamptz(),
    /** Approvals a remediation of an environment that is not protected needs. */
    approvals: integer().notNull().default(1),
    /** Approvals (owners and admins) a remediation of a protected environment needs. */
    protectedApprovals: integer().notNull().default(2),
    approvalTtlMinutes: integer().notNull().default(60),
    allowSelfApproval: boolean().notNull().default(false),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('automation_settings_approvals_check', sql`${t.approvals} BETWEEN 1 AND 5`),
    check(
      'automation_settings_protected_approvals_check',
      sql`${t.protectedApprovals} BETWEEN 1 AND 5`,
    ),
    check('automation_settings_ttl_check', sql`${t.approvalTtlMinutes} BETWEEN 5 AND 1440`),
  ],
);

/**
 * Switches of the whole ForgeFlow installation, set by its operators (a script, never the HTTP
 * API): `automation_kill_switch` stops every remediation of every organization. The api's role
 * reads them; only forgeflow_set_platform_flag() changes them.
 */
export const platformFlags = pgTable('platform_flags', {
  name: text().primaryKey(),
  enabled: boolean().notNull().default(false),
  reason: text(),
  changedBy: text(),
  changedAt: timestamptz(),
});

/**
 * A proposed remediation of an incident: an action with its parameters and the exact plan
 * (dry-run) people approve, then the record of what happened. Its remediation workflow
 * (`remediation:<id>`) is started in the same transaction.
 */
export const recommendations = pgTable(
  'recommendations',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    incidentId: uuid().notNull(),
    projectId: uuid().notNull(),
    environmentId: uuid().notNull(),
    /** Null once the action is deleted; what it was stays in the columns below and the plan. */
    actionId: uuid().references(() => remediationActions.id, { onDelete: 'set null' }),
    actionType: text().$type<ActionType>().notNull(),
    adapter: text().$type<ActionAdapter>().notNull(),
    actionName: text().notNull(),
    parameters: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** contracts: RemediationPlan, as approved. Executing checks it still is what would run. */
    plan: jsonb().$type<Record<string, unknown>>().notNull(),
    planHash: text().notNull(),
    title: text().notNull(),
    rationale: text(),
    source: text().$type<RecommendationSource>().notNull().default('manual'),
    status: text().$type<RecommendationStatus>().notNull(),
    statusReason: text(),
    requestedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    workflowRunId: text().notNull(),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    finishedAt: timestamptz(),
  },
  (t) => [
    foreignKey({
      name: 'recommendations_incident_fkey',
      columns: [t.organizationId, t.incidentId],
      foreignColumns: [incidents.organizationId, incidents.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'recommendations_project_fkey',
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'recommendations_environment_fkey',
      columns: [t.organizationId, t.environmentId],
      foreignColumns: [environments.organizationId, environments.id],
    }).onDelete('cascade'),
    unique('recommendations_organization_id_key').on(t.organizationId, t.id),
    index('recommendations_organization_created_idx').on(
      t.organizationId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('recommendations_incident_idx').on(t.incidentId, t.createdAt),
    check(
      'recommendations_status_check',
      sql`${t.status} IN (${sqlList(RECOMMENDATION_STATUSES)})`,
    ),
    check('recommendations_source_check', sql`${t.source} IN (${sqlList(RECOMMENDATION_SOURCES)})`),
    check('recommendations_type_check', sql`${t.actionType} IN (${sqlList(ACTION_TYPES)})`),
    check('recommendations_adapter_check', sql`${t.adapter} IN (${sqlList(ACTION_ADAPTERS)})`),
  ],
);

/**
 * The approval a recommendation needs (one each). Votes move it with one conditional UPDATE
 * (spec 9.4): the vote that reaches `required_approvals` turns it approved, and signals the
 * workflow, in the same transaction; any later or concurrent vote finds it no longer pending.
 */
export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    recommendationId: uuid().notNull(),
    status: text().$type<ApprovalStatus>().notNull().default('pending'),
    requiredApprovals: integer().notNull(),
    /** Roles whose approvals count (owners and admins for a protected environment). */
    approverRoles: text().array().$type<OrganizationRole[]>().notNull(),
    allowSelfApproval: boolean().notNull(),
    requestedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    approvals: integer().notNull().default(0),
    /** Bumped by every vote. */
    version: integer().notNull().default(1),
    expiresAt: timestamptz().notNull(),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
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
      name: 'approval_requests_recommendation_fkey',
      columns: [t.organizationId, t.recommendationId],
      foreignColumns: [recommendations.organizationId, recommendations.id],
    }).onDelete('cascade'),
    unique('approval_requests_organization_id_key').on(t.organizationId, t.id),
    uniqueIndex('approval_requests_recommendation_key').on(t.recommendationId),
    check('approval_requests_status_check', sql`${t.status} IN (${sqlList(APPROVAL_STATUSES)})`),
    check('approval_requests_required_check', sql`${t.requiredApprovals} BETWEEN 1 AND 5`),
    check('approval_requests_approvals_check', sql`${t.approvals} >= 0`),
    check(
      'approval_requests_roles_check',
      sql`${t.approverRoles} <@ ARRAY[${sqlList(ORGANIZATION_ROLES)}]::text[]`,
    ),
  ],
);

/** One person's vote on an approval: at most one each (unique), never changed (migration 0030). */
export const approvalVotes = pgTable(
  'approval_votes',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    approvalRequestId: uuid().notNull(),
    /** Null once that account is gone; the vote stays as history. */
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    decision: text().$type<VoteDecision>().notNull(),
    /** The voter's role when voting. */
    role: text().$type<OrganizationRole>().notNull(),
    comment: text(),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    foreignKey({
      name: 'approval_votes_approval_fkey',
      columns: [t.organizationId, t.approvalRequestId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete('cascade'),
    uniqueIndex('approval_votes_voter_key').on(t.approvalRequestId, t.userId),
    check('approval_votes_decision_check', sql`${t.decision} IN (${sqlList(VOTE_DECISIONS)})`),
    check('approval_votes_role_check', sql`${t.role} IN (${sqlList(ORGANIZATION_ROLES)})`),
  ],
);

/**
 * The execution of an approved recommendation: one per idempotency key (the workflow step's), so
 * a step run again after a crash finds it and counts an attempt instead of starting another.
 * Then the health checks that verify recovery, and how it ended.
 */
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: uuid().notNull(),
    recommendationId: uuid().notNull(),
    idempotencyKey: text().notNull(),
    actionType: text().$type<ActionType>().notNull(),
    adapter: text().$type<ActionAdapter>().notNull(),
    status: text().$type<AutomationRunStatus>().notNull(),
    attempts: integer().notNull().default(1),
    /** What the adapter answered (summarized, no secrets). */
    result: jsonb().$type<Record<string, unknown>>(),
    externalId: text(),
    externalUrl: text(),
    externalStatus: text(),
    /** contracts: HealthCheckResult[]. */
    checks: jsonb().$type<Record<string, unknown>[]>().notNull().default([]),
    error: text(),
    startedAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
    finishedAt: timestamptz(),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({
      name: 'automation_runs_recommendation_fkey',
      columns: [t.organizationId, t.recommendationId],
      foreignColumns: [recommendations.organizationId, recommendations.id],
    }).onDelete('cascade'),
    unique('automation_runs_organization_id_key').on(t.organizationId, t.id),
    uniqueIndex('automation_runs_idempotency_key').on(t.organizationId, t.idempotencyKey),
    index('automation_runs_recommendation_idx').on(t.recommendationId),
    check(
      'automation_runs_status_check',
      sql`${t.status} IN (${sqlList(AUTOMATION_RUN_STATUSES)})`,
    ),
    check('automation_runs_type_check', sql`${t.actionType} IN (${sqlList(ACTION_TYPES)})`),
    check('automation_runs_adapter_check', sql`${t.adapter} IN (${sqlList(ACTION_ADAPTERS)})`),
  ],
);

/**
 * The "other side" of the simulated adapter: what it would have done, once per idempotency key,
 * and how often it was called with that key (a retry after a crash calls it again).
 */
export const simulatedExecutions = pgTable(
  'simulated_executions',
  {
    organizationId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    idempotencyKey: text().notNull(),
    outcome: text().$type<'success' | 'failure'>().notNull(),
    calls: integer().notNull().default(1),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
    lastCalledAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.idempotencyKey] }),
    check('simulated_executions_outcome_check', sql`${t.outcome} IN ('success', 'failure')`),
  ],
);

export type RemediationActionRow = typeof remediationActions.$inferSelect;
export type AutomationSettingsRow = typeof automationSettings.$inferSelect;
export type RecommendationRow = typeof recommendations.$inferSelect;
export type ApprovalRequestRow = typeof approvalRequests.$inferSelect;
export type ApprovalVoteRow = typeof approvalVotes.$inferSelect;
export type AutomationRunRow = typeof automationRuns.$inferSelect;
