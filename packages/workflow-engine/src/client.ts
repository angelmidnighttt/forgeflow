import { context, propagation } from '@opentelemetry/api';
import type { DbExecutor } from '@forgeflow/database';
import { sql } from 'drizzle-orm';
import type { WorkflowRef } from './define.js';
import { toMilliseconds, type Duration } from './duration.js';

/**
 * What the api does with workflows, always inside the caller's transaction and for the
 * organization of its tenant context (DatabaseHandle.withTenant): a run starts, or a signal is
 * kept, exactly when the change that calls for it commits.
 */

export interface StartOptions {
  /** The run's id, chosen by the caller ("investigation:<uuid>"): starting it again is harmless. */
  id: string;
  /** At most one unfinished run of the organization per key. */
  concurrencyKey?: string;
  /** Not before this long from now. */
  delay?: Duration;
}

export type StartResult =
  | { status: 'started' | 'existing'; runId: string }
  /** Another unfinished run holds the concurrency key (null: it just finished; try again). */
  | { status: 'busy'; activeRunId: string | null };

/** Max length of a run id. */
const MAX_ID = 200;

export async function startWorkflow<I>(
  tx: DbExecutor,
  workflow: WorkflowRef<I>,
  input: I,
  options: StartOptions,
): Promise<StartResult> {
  if (!options.id || options.id.length > MAX_ID) throw new Error('A run id of 1 to 200 characters');
  const parsed = workflow.input.parse(input);
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  const result = await tx.execute<{
    run_id: string | null;
    created: boolean;
    busy_with: string | null;
  }>(sql`
    select * from wf.start_run(
      ${options.id}, ${workflow.name}, ${workflow.version}, ${workflow.queue},
      ${JSON.stringify(parsed ?? null)}::jsonb, ${options.concurrencyKey ?? null},
      ${options.delay === undefined ? 0 : toMilliseconds(options.delay)},
      ${workflow.deadline === undefined ? null : toMilliseconds(workflow.deadline)},
      ${carrier.traceparent ? JSON.stringify(carrier) : null}::jsonb)`);
  const row = result.rows[0];
  if (!row) throw new Error('wf.start_run returned no row');
  if (row.run_id) return { status: row.created ? 'started' : 'existing', runId: row.run_id };
  return { status: 'busy', activeRunId: row.busy_with || null };
}

export type SignalOutcome = 'sent' | 'duplicate' | 'not_found' | 'finished';

/**
 * Sends signal `name` to a run. It waits until a waitForSignal of that name takes it; one with the
 * same `dedupKey` again is ignored ("duplicate").
 */
export async function signalWorkflow(
  tx: DbExecutor,
  runId: string,
  name: string,
  payload: unknown,
  options: { dedupKey: string },
): Promise<SignalOutcome> {
  const result = await tx.execute<{ outcome: SignalOutcome }>(
    sql`select wf.signal_run(${runId}, ${name}, ${JSON.stringify(payload ?? null)}::jsonb, ${options.dedupKey}) as outcome`,
  );
  return result.rows[0]!.outcome;
}

export type CancelOutcome = 'requested' | 'already_requested' | 'not_found' | 'finished';

/** Asks a run to stop at its next step boundary (the workflow may clean up first). */
export async function cancelWorkflow(
  tx: DbExecutor,
  runId: string,
  reason: string | null,
): Promise<CancelOutcome> {
  const result = await tx.execute<{ outcome: CancelOutcome }>(
    sql`select wf.cancel_run(${runId}, ${reason}) as outcome`,
  );
  return result.rows[0]!.outcome;
}

export type RetryOutcome = 'retried' | 'not_found' | 'not_failed' | 'busy';

/** Runs a failed run again from the step that failed (completed steps keep their results). */
export async function retryWorkflow(tx: DbExecutor, runId: string): Promise<RetryOutcome> {
  const result = await tx.execute<{ outcome: RetryOutcome }>(
    sql`select wf.retry_run(${runId}) as outcome`,
  );
  return result.rows[0]!.outcome;
}
