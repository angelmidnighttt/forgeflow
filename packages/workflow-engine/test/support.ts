import { randomUUID } from 'node:crypto';
import {
  createDatabase,
  organizations,
  type DatabaseHandle,
  type DatabaseTransaction,
} from '@forgeflow/database';
import { sql } from 'drizzle-orm';

function env(name: 'TEST_DATABASE_URL' | 'TEST_MIGRATION_DATABASE_URL'): string {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set: run the tests through Jest (npm test)`);
  return url;
}

/** The api's role (what the engine runs as) and the owner (fixtures, assertions, the clock). */
export function databases(): { app: DatabaseHandle; owner: DatabaseHandle } {
  return {
    app: createDatabase(env('TEST_DATABASE_URL'), { max: 12, onIdleClientError: () => {} }),
    owner: createDatabase(env('TEST_MIGRATION_DATABASE_URL'), {
      max: 3,
      onIdleClientError: () => {},
    }),
  };
}

export async function createOrganization(owner: DatabaseHandle): Promise<string> {
  const [org] = await owner.db
    .insert(organizations)
    .values({ name: `wf-${randomUUID().slice(0, 8)}` })
    .returning({ id: organizations.id });
  return org!.id;
}

/** A queue no other test file uses, so its workers only ever see its own runs. */
export function uniqueQueue(): string {
  return `test-${randomUUID().slice(0, 8)}`;
}

export function inTenant<T>(
  app: DatabaseHandle,
  organizationId: string,
  work: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  return app.withTenant({ organizationId }, work);
}

export interface RunState {
  status: string;
  output: unknown;
  error: Record<string, unknown> | null;
  available_at: Date;
  waiting_for: string | null;
  lease_token: string;
  claim_count: number;
}

export async function runState(owner: DatabaseHandle, runId: string): Promise<RunState> {
  const result = await owner.db.execute<RunState & Record<string, unknown>>(
    sql`select status, output, error, available_at, waiting_for, lease_token, claim_count from wf.runs where id = ${runId}`,
  );
  const row = result.rows[0];
  if (!row) throw new Error(`No run ${runId}`);
  return row;
}

export async function stepsOf(owner: DatabaseHandle, runId: string) {
  const result = await owner.db.execute<{
    step_key: string;
    seq: number;
    kind: string;
    status: string;
    attempts: number;
    output: unknown;
  }>(
    sql`select step_key, seq, kind, status, attempts, output from wf.steps where run_id = ${runId} order by seq`,
  );
  return result.rows;
}

export async function eventTypes(owner: DatabaseHandle, runId: string): Promise<string[]> {
  const result = await owner.db.execute<{ type: string }>(
    sql`select type from wf.events where run_id = ${runId} order by id`,
  );
  return result.rows.map((r) => r.type);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `tick` until the run is in one of `statuses` (or the time is up). */
export async function until(
  owner: DatabaseHandle,
  runId: string,
  statuses: string[],
  tick: () => Promise<unknown>,
  timeoutMs = 15_000,
): Promise<RunState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await tick();
    const state = await runState(owner, runId);
    if (statuses.includes(state.status)) return state;
    if (Date.now() > deadline) {
      throw new Error(
        `Run ${runId} is ${state.status}, not ${statuses.join('/')}, after ${timeoutMs} ms`,
      );
    }
    await sleep(50);
  }
}
