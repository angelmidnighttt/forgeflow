import type pg from 'pg';

/** A run as a worker holds it after claiming it. */
export interface ClaimedRun {
  id: string;
  organizationId: string;
  workflowName: string;
  workflowVersion: number;
  queue: string;
  input: unknown;
  leaseToken: number;
  cancelRequested: boolean;
  claimCount: number;
  deadlineAt: Date | null;
  traceContext: Record<string, string> | null;
  createdAt: Date;
  /** The database time of the claim: the worker's clock for this execution. */
  claimedAt: Date;
  /** Its worker's lease had run out: taken over from a worker that died or stalled. */
  reclaimed: boolean;
}

export interface StoredStep {
  stepKey: string;
  seq: number;
  kind: 'step' | 'sleep' | 'signal' | 'now' | 'uuid' | 'cancel';
  status: 'scheduled' | 'completed' | 'failed';
  attempts: number;
  output: unknown;
  error: { name?: string; message?: string } | null;
  wakeAt: Date | null;
}

export interface StepWrite {
  key: string;
  seq: number;
  kind: StoredStep['kind'];
  status: StoredStep['status'];
  attempts: number;
  output?: unknown;
  error?: unknown;
  wakeAt?: Date | null;
  startedAt?: Date | null;
  event?: { type: string; data: Record<string, unknown> };
}

const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

/**
 * The worker's side of the engine: the SECURITY DEFINER functions of migration 0028. Every write
 * carries the lease token; `ok: false` means the run is no longer this worker's.
 */
export class WorkflowStore {
  constructor(private readonly pool: pg.Pool) {}

  async claim(
    queues: string[],
    limit: number,
    leaseSeconds: number,
    owner: string,
  ): Promise<ClaimedRun[]> {
    const result = await this.pool.query<Record<string, unknown>>(
      'select * from wf.claim_runs($1::text[], $2, $3, $4)',
      [queues, limit, leaseSeconds, owner],
    );
    return result.rows.map((r) => ({
      id: r.id as string,
      organizationId: r.organization_id as string,
      workflowName: r.workflow_name as string,
      workflowVersion: r.workflow_version as number,
      queue: r.queue as string,
      input: r.input,
      leaseToken: Number(r.lease_token),
      cancelRequested: r.cancel_requested as boolean,
      claimCount: r.claim_count as number,
      deadlineAt: (r.deadline_at as Date | null) ?? null,
      traceContext: (r.trace_context as Record<string, string> | null) ?? null,
      createdAt: r.created_at as Date,
      claimedAt: r.claimed_at as Date,
      reclaimed: r.previous_status === 'running',
    }));
  }

  async heartbeat(runId: string, token: number, leaseSeconds: number) {
    const result = await this.pool.query<{ ok: boolean; cancel_requested: boolean }>(
      'select * from wf.heartbeat($1, $2, $3)',
      [runId, token, leaseSeconds],
    );
    const row = result.rows[0]!;
    return { ok: row.ok, cancelRequested: row.cancel_requested };
  }

  async steps(runId: string): Promise<StoredStep[]> {
    const result = await this.pool.query<Record<string, unknown>>('select * from wf.steps_of($1)', [
      runId,
    ]);
    return result.rows.map((r) => ({
      stepKey: r.step_key as string,
      seq: r.seq as number,
      kind: r.kind as StoredStep['kind'],
      status: r.status as StoredStep['status'],
      attempts: r.attempts as number,
      output: r.output,
      error: (r.error as StoredStep['error']) ?? null,
      wakeAt: (r.wake_at as Date | null) ?? null,
    }));
  }

  async saveStep(runId: string, token: number, step: StepWrite) {
    const result = await this.pool.query<{ ok: boolean; cancel_requested: boolean }>(
      `select * from wf.save_step($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13::jsonb)`,
      [
        runId,
        token,
        step.key,
        step.seq,
        step.kind,
        step.status,
        step.attempts,
        json(step.output),
        json(step.error),
        step.wakeAt ?? null,
        step.startedAt ?? null,
        step.event?.type ?? null,
        json(step.event?.data),
      ],
    );
    const row = result.rows[0]!;
    return { ok: row.ok, cancelRequested: row.cancel_requested };
  }

  async receiveSignal(runId: string, token: number, key: string, seq: number, name: string) {
    const result = await this.pool.query<{ ok: boolean; received: boolean; payload: unknown }>(
      'select * from wf.receive_signal($1, $2, $3, $4, $5)',
      [runId, token, key, seq, name],
    );
    return result.rows[0]!;
  }

  async suspend(
    runId: string,
    token: number,
    status: 'pending' | 'sleeping' | 'waiting',
    availableAt: Date | 'infinity',
    waitingFor: string | null,
    event: { type: string; data: Record<string, unknown> } | null,
  ): Promise<boolean> {
    const result = await this.pool.query<{ ok: boolean }>(
      'select wf.suspend_run($1, $2, $3, $4::timestamptz, $5, $6, $7::jsonb) as ok',
      [
        runId,
        token,
        status,
        availableAt === 'infinity' ? 'infinity' : availableAt.toISOString(),
        waitingFor,
        event?.type ?? null,
        json(event?.data),
      ],
    );
    return result.rows[0]!.ok;
  }

  async finish(
    runId: string,
    token: number,
    status: 'completed' | 'failed' | 'cancelled',
    output: unknown,
    error: unknown,
  ): Promise<boolean> {
    const result = await this.pool.query<{ ok: boolean }>(
      'select wf.finish_run($1, $2, $3, $4::jsonb, $5::jsonb) as ok',
      [runId, token, status, json(output), json(error)],
    );
    return result.rows[0]!.ok;
  }

  async purgeFinished(before: Date, limit: number): Promise<number> {
    const result = await this.pool.query<{ n: number }>('select wf.purge_finished($1, $2) as n', [
      before,
      limit,
    ]);
    return result.rows[0]!.n;
  }

  async now(): Promise<Date> {
    const result = await this.pool.query<{ now: Date }>('select wf.now() as now');
    return result.rows[0]!.now;
  }

  async stats() {
    const result = await this.pool.query<{
      queue: string;
      status: string;
      runs: string;
      lag_seconds: number;
    }>('select * from wf.stats()');
    return result.rows.map((r) => ({
      queue: r.queue,
      status: r.status,
      runs: Number(r.runs),
      lagSeconds: r.lag_seconds,
    }));
  }
}
