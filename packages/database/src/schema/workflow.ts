import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  interval,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sqlList, timestamptz } from './columns.js';
import { organizations } from './tenancy.js';

/**
 * The durable workflow engine's state (docs/adr/ADR-0004), in its own schema of ForgeFlow's
 * database: a workflow is started and signalled in the transaction of the change that calls
 * for it. Tenants (the api's role, under row-level security) start, signal, read and steer their
 * own runs; the workers claim and checkpoint runs of every organization through the SECURITY
 * DEFINER functions of migration 0028, which check the lease's fencing token on every write.
 */
export const wf = pgSchema('wf');

/**
 * - pending: waiting for a worker from available_at on (new, woken up, or retrying a step);
 * - running: a worker holds its lease until lease_expires_at (then any worker may take it over);
 * - sleeping: in ctx.sleep until available_at;
 * - waiting: in ctx.waitForSignal, until a signal or available_at (its timeout; infinity: none);
 * - completed / failed / cancelled: finished.
 */
export const RUN_STATUSES = [
  'pending',
  'running',
  'sleeping',
  'waiting',
  'completed',
  'failed',
  'cancelled',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const FINISHED_RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const;

/**
 * step: ctx.step; sleep / signal: ctx.sleep / ctx.waitForSignal; now / uuid: ctx.now / ctx.uuid;
 * cancel: where a cancellation reached the run (so a replay meets it at the same point).
 */
export const STEP_KINDS = ['step', 'sleep', 'signal', 'now', 'uuid', 'cancel'] as const;
export type StepKind = (typeof STEP_KINDS)[number];
/** scheduled: started, retrying or waiting for its time; completed: its output is final; failed: out of attempts. */
export const STEP_STATUSES = ['scheduled', 'completed', 'failed'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const wfRuns = wf.table(
  'runs',
  {
    /** Set by the caller ("investigation:<uuid>"): starting the same id twice gives the same run. */
    id: text().primaryKey(),
    organizationId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    workflowName: text().notNull(),
    workflowVersion: integer().notNull(),
    queue: text().notNull().default('default'),
    status: text().$type<RunStatus>().notNull(),
    input: jsonb().$type<unknown>().notNull(),
    output: jsonb().$type<unknown>(),
    error: jsonb().$type<Record<string, unknown>>(),
    /** When a worker may claim it: start delay, timer, retry backoff, signal timeout. */
    availableAt: timestamptz().notNull(),
    /** The signal a waiting run waits for. */
    waitingFor: text(),
    leaseOwner: text(),
    /** Fencing token: every claim increments it, and every write of a worker must carry it. */
    leaseToken: bigint({ mode: 'number' }).notNull().default(0),
    leaseExpiresAt: timestamptz(),
    /** At most one unfinished run per key in the organization (runs_concurrency_key). */
    concurrencyKey: text(),
    cancelRequested: boolean().notNull().default(false),
    /** Claims so far: a run that keeps killing its worker is failed past a limit. */
    claimCount: integer().notNull().default(0),
    /** The whole run fails at the first step boundary past it. */
    deadlineAt: timestamptz(),
    /** W3C trace context of the request that started it, so its runs continue that trace. */
    traceContext: jsonb().$type<Record<string, string>>(),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
    finishedAt: timestamptz(),
  },
  (t) => [
    // What workers claim: runs due now, in order.
    index('runs_claimable_idx')
      .on(t.queue, t.availableAt)
      .where(sql`${t.status} IN ('pending', 'sleeping', 'waiting')`),
    // Running runs whose worker may be gone.
    index('runs_leased_idx')
      .on(t.queue, t.leaseExpiresAt)
      .where(sql`${t.status} = 'running'`),
    // Per organization, so one organization's keys never block (or reveal) another's runs.
    uniqueIndex('runs_concurrency_key')
      .on(t.organizationId, t.concurrencyKey)
      .where(
        sql`${t.concurrencyKey} IS NOT NULL AND ${t.status} NOT IN ('completed', 'failed', 'cancelled')`,
      ),
    // The organization's runs, newest first (the workflow pages); finished ones for retention.
    index('runs_organization_created_idx').on(t.organizationId, t.createdAt.desc().nullsFirst()),
    index('runs_finished_idx')
      .on(t.finishedAt)
      .where(sql`${t.finishedAt} IS NOT NULL`),
    unique('runs_organization_id_key').on(t.organizationId, t.id),
    check('runs_status_check', sql`${t.status} IN (${sqlList(RUN_STATUSES)})`),
  ],
);

/** The checkpoints of a run: one row per ctx.step / sleep / waitForSignal / now / uuid, by key. */
export const wfSteps = wf.table(
  'steps',
  {
    runId: text().notNull(),
    organizationId: uuid().notNull(),
    stepKey: text().notNull(),
    /** Order of appearance in the run: a replay that calls steps in another order is caught. */
    seq: integer().notNull(),
    kind: text().$type<StepKind>().notNull(),
    status: text().$type<StepStatus>().notNull(),
    attempts: integer().notNull().default(0),
    output: jsonb().$type<unknown>(),
    error: jsonb().$type<Record<string, unknown>>(),
    /** sleep: when it ends; signal: its timeout; step: when its next attempt may run. */
    wakeAt: timestamptz(),
    startedAt: timestamptz(),
    finishedAt: timestamptz(),
  },
  (t) => [
    primaryKey({ name: 'steps_pkey', columns: [t.runId, t.stepKey] }),
    unique('steps_run_seq_key').on(t.runId, t.seq),
    foreignKey({
      name: 'steps_run_fkey',
      columns: [t.organizationId, t.runId],
      foreignColumns: [wfRuns.organizationId, wfRuns.id],
    }).onDelete('cascade'),
    check('steps_kind_check', sql`${t.kind} IN (${sqlList(STEP_KINDS)})`),
    check('steps_status_check', sql`${t.status} IN (${sqlList(STEP_STATUSES)})`),
  ],
);

/** Signals sent to runs; kept until a waitForSignal of that name takes them (even before it waits). */
export const wfSignals = wf.table(
  'signals',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    runId: text().notNull(),
    organizationId: uuid().notNull(),
    name: text().notNull(),
    payload: jsonb().$type<unknown>(),
    /** A second signal with the same key is ignored. */
    dedupKey: text().notNull(),
    /** The step that took it. */
    consumedBy: text(),
    createdAt: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('signals_run_dedup_key').on(t.runId, t.dedupKey),
    index('signals_pending_idx')
      .on(t.runId, t.name, t.id)
      .where(sql`${t.consumedBy} IS NULL`),
    foreignKey({
      name: 'signals_run_fkey',
      columns: [t.organizationId, t.runId],
      foreignColumns: [wfRuns.organizationId, wfRuns.id],
    }).onDelete('cascade'),
  ],
);

/** What happened to runs, for people (the workflow pages) and metrics; never replayed. */
export const wfEvents = wf.table(
  'events',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    runId: text().notNull(),
    organizationId: uuid().notNull(),
    type: text().notNull(),
    data: jsonb().$type<Record<string, unknown>>(),
    at: timestamptz()
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    index('events_run_idx').on(t.runId, t.id),
    // Recent events of a type (metrics: lease lost, failures).
    index('events_type_at_idx').on(t.type, t.at),
    foreignKey({
      name: 'events_run_fkey',
      columns: [t.organizationId, t.runId],
      foreignColumns: [wfRuns.organizationId, wfRuns.id],
    }).onDelete('cascade'),
  ],
);

/**
 * The engine's clock: every time it uses is wf.now(), that is the database's clock plus this
 * offset. Always zero, except in tests that move time forward.
 */
export const wfClock = wf.table(
  'clock',
  {
    id: boolean().primaryKey().default(true),
    offset: interval().notNull().default('0'),
  },
  (t) => [check('clock_single_row', sql`${t.id}`)],
);

export type RunRow = typeof wfRuns.$inferSelect;
export type StepRow = typeof wfSteps.$inferSelect;
export type SignalRow = typeof wfSignals.$inferSelect;
export type EventRow = typeof wfEvents.$inferSelect;
