import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  context as otelContext,
  propagation,
  SpanStatusCode,
  trace,
  type Span,
} from '@opentelemetry/api';
import type { SignalResult, StepInfo, StepOptions, Workflow, WorkflowContext } from './define.js';
import { toMilliseconds, type Duration } from './duration.js';
import {
  LeaseLostError,
  NonDeterminismError,
  NonRetryableError,
  serializeError,
  StepFailedError,
  StepTimeoutError,
  Suspension,
  WorkflowCancelledError,
} from './errors.js';
import { currentWorkflowScope, runInScope } from './scope.js';
import type { ClaimedRun, StoredStep, StepWrite, WorkflowStore } from './store.js';

/** How one execution of a run ended. */
export type RunOutcome =
  | 'completed'
  | 'failed'
  | 'cancelled'
  /** Waiting: a sleep, a signal, a retry backoff, an unknown workflow, or released on shutdown. */
  | 'suspended'
  /** Another worker holds the run now: this one stopped without writing. */
  | 'lease_lost';

/** Hooks for logs, metrics and alerts (the engine itself depends on none of them). */
export interface WorkflowObserver {
  runClaimed?(run: ClaimedRun): void;
  runSettled?(run: ClaimedRun, outcome: RunOutcome, info: RunSettledInfo): void;
  stepSettled?(run: ClaimedRun, step: StepSettledInfo): void;
  /** Something went wrong outside a run (the worker loop, the database). */
  workerError?(message: string, error: unknown): void;
}

export interface RunSettledInfo {
  durationMs: number;
  /** Why it failed or was cancelled (what is stored as its error). */
  error?: Record<string, unknown>;
  /** For suspended runs: what it waits for. */
  suspension?: { status: string; event: string };
}

export interface StepSettledInfo {
  key: string;
  kind: StoredStep['kind'];
  /** completed; retry: failed, another attempt is scheduled; failed: out of attempts. */
  status: 'completed' | 'retry' | 'failed';
  attempt: number;
  durationMs: number;
  error?: { name: string; message: string };
}

export interface ExecutorOptions {
  leaseSeconds: number;
  /** A run claimed more often than this fails (it keeps killing its workers). */
  maxClaims: number;
  /** Largest JSON of a step output or a run output. */
  maxOutputBytes: number;
  observer: WorkflowObserver;
}

const CANCEL_KEY = '__cancel__';
const RESERVED = /^(signal|now|uuid):|^__/;
const tracer = trace.getTracer('forgeflow-workflow');

/** Backoff before attempt `attempt + 1`: initial × 2^(attempt-1), capped, ±20 % jitter. */
export function retryDelayMs(attempt: number, options: StepOptions['retry'] = {}): number {
  const initial = toMilliseconds(options.initialDelay ?? '1s');
  const max = toMilliseconds(options.maxDelay ?? '5m');
  const base = Math.min(initial * 2 ** Math.max(0, attempt - 1), max);
  return Math.round(base * (0.8 + 0.4 * Math.random()));
}

/**
 * One execution of a claimed run: replays the workflow function from the start, giving stored
 * results for steps already done, and runs the first new work. Ends by finishing the run,
 * suspending it (sleep, signal, backoff), or stopping when the lease is lost.
 */
export class RunExecution implements WorkflowContext {
  readonly runId: string;
  readonly organizationId: string;
  readonly workflowName: string;
  readonly workflowVersion: number;

  private readonly byKey = new Map<string, StoredStep>();
  private readonly bySeq = new Map<number, StoredStep>();
  private readonly usedKeys = new Set<string>();
  private readonly occurrences = new Map<string, number>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly abort = new AbortController();
  private seq = 0;
  private cancelAt: number | null = null;
  private cancelDelivered = false;
  private cancelRequested: boolean;
  private leaseLost = false;
  private releasing = false;
  private suspension: Suspension | null = null;
  private fatal: NonDeterminismError | null = null;
  private deadlineExceeded = false;
  private readonly perfStart = performance.now();

  constructor(
    private readonly run: ClaimedRun,
    private readonly workflow: Workflow | undefined,
    private readonly store: WorkflowStore,
    private readonly options: ExecutorOptions,
  ) {
    this.runId = run.id;
    this.organizationId = run.organizationId;
    this.workflowName = run.workflowName;
    this.workflowVersion = run.workflowVersion;
    this.cancelRequested = run.cancelRequested;
  }

  /** The database's time, from the claim on (all of the engine's decisions use it). */
  private dbNow(): Date {
    return new Date(this.run.claimedAt.getTime() + (performance.now() - this.perfStart));
  }

  /** Asks the execution to let go of the run at its next step boundary (worker shutdown). */
  release(): void {
    this.releasing = true;
  }

  /** Stops waiting for the steps in progress (lease lost, or the worker stops for good). */
  stop(): void {
    this.abort.abort();
  }

  async execute(): Promise<RunOutcome> {
    const started = performance.now();
    const parent = propagation.extract(otelContext.active(), this.run.traceContext ?? {});
    const scope = {
      runId: this.run.id,
      workflow: this.run.workflowName,
      organizationId: this.run.organizationId,
    };
    return runInScope(scope, () => this.executeTraced(started, parent));
  }

  private executeTraced(
    started: number,
    parent: ReturnType<typeof propagation.extract>,
  ): Promise<RunOutcome> {
    return tracer.startActiveSpan(
      `workflow ${this.run.workflowName}`,
      {
        attributes: {
          'workflow.run_id': this.run.id,
          'workflow.name': this.run.workflowName,
          'workflow.version': this.run.workflowVersion,
          'workflow.claim': this.run.claimCount,
          'organization.id': this.run.organizationId,
        },
      },
      parent,
      async (span) => {
        const settled = await this.executeInSpan();
        span.setAttribute('workflow.outcome', settled.outcome);
        if (settled.outcome === 'failed') span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        this.options.observer.runSettled?.(this.run, settled.outcome, {
          durationMs: performance.now() - started,
          error: settled.error,
          suspension: settled.suspension,
        });
        return settled.outcome;
      },
    );
  }

  private async executeInSpan(): Promise<{
    outcome: RunOutcome;
    error?: Record<string, unknown>;
    suspension?: { status: string; event: string };
  }> {
    const { run, store } = this;
    if (run.claimCount > this.options.maxClaims) {
      const error = {
        type: 'too_many_claims',
        message: `Claimed ${run.claimCount} times without finishing`,
      };
      return this.finish('failed', null, error);
    }
    if (!this.workflow) {
      // A worker of another version may know it: try again later, then give up.
      const later = new Date(this.dbNow().getTime() + 30_000);
      const ok = await store.suspend(run.id, run.leaseToken, 'pending', later, null, {
        type: 'unknown_workflow',
        data: { workflow: run.workflowName, version: run.workflowVersion },
      });
      return ok
        ? { outcome: 'suspended', suspension: { status: 'pending', event: 'unknown_workflow' } }
        : { outcome: 'lease_lost' };
    }

    for (const step of await store.steps(run.id)) {
      if (step.kind === 'cancel') {
        this.cancelAt = (step.output as { atSeq?: number } | null)?.atSeq ?? null;
        continue;
      }
      this.byKey.set(step.stepKey, step);
      this.bySeq.set(step.seq, step);
    }

    const heartbeat = setInterval(
      () => void this.beat(),
      Math.max(250, (this.options.leaseSeconds * 1000) / 3),
    );
    let result: { ok: true; output: unknown } | { ok: false; error: unknown };
    try {
      const input = this.workflow.input.parse(run.input);
      result = { ok: true, output: await this.workflow.run(this, input) };
    } catch (error) {
      result = { ok: false, error };
    }
    // Steps started in parallel (Promise.all) are waited for: their checkpoints count.
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
    clearInterval(heartbeat);

    if (this.leaseLost || (!result.ok && result.error instanceof LeaseLostError)) {
      return { outcome: 'lease_lost' };
    }
    if (this.fatal) {
      return this.finish('failed', null, { type: 'non_determinism', message: this.fatal.message });
    }
    if (!result.ok && result.error instanceof NonDeterminismError) {
      return this.finish('failed', null, {
        type: 'non_determinism',
        message: result.error.message,
      });
    }
    if (this.deadlineExceeded) {
      return this.finish('failed', null, {
        type: 'deadline_exceeded',
        message: 'The run passed its deadline',
      });
    }
    if (this.suspension) {
      const s = this.suspension;
      const ok = await store.suspend(
        run.id,
        run.leaseToken,
        s.status,
        s.availableAt,
        s.waitingFor,
        s.event,
      );
      return ok
        ? { outcome: 'suspended', suspension: { status: s.status, event: s.event.type } }
        : { outcome: 'lease_lost' };
    }
    if (result.ok) {
      let output: unknown;
      try {
        output = this.toJson(result.output, 'the run output');
      } catch (error) {
        return this.finish('failed', null, { type: 'output_too_large', ...serializeError(error) });
      }
      return this.finish(this.cancelDelivered ? 'cancelled' : 'completed', output, null);
    }
    if (result.error instanceof WorkflowCancelledError) {
      return this.finish('cancelled', null, { type: 'cancelled', reason: result.error.reason });
    }
    const error =
      result.error instanceof StepFailedError
        ? { type: 'step_failed', step: result.error.stepKey, ...serializeError(result.error) }
        : { type: 'error', ...serializeError(result.error) };
    return this.finish('failed', null, error);
  }

  private async finish(
    status: 'completed' | 'failed' | 'cancelled',
    output: unknown,
    error: Record<string, unknown> | null,
  ): Promise<{ outcome: RunOutcome; error?: Record<string, unknown> }> {
    const ok = await this.store.finish(this.run.id, this.run.leaseToken, status, output, error);
    if (!ok) return { outcome: 'lease_lost' };
    return { outcome: status, error: error ?? undefined };
  }

  private async beat(): Promise<void> {
    if (this.leaseLost) return;
    try {
      const result = await this.store.heartbeat(
        this.run.id,
        this.run.leaseToken,
        this.options.leaseSeconds,
      );
      if (!result.ok) this.loseLease();
      else if (result.cancelRequested) this.cancelRequested = true;
    } catch (error) {
      // The database may be back before the lease runs out; if not, the writes will tell.
      this.options.observer.workerError?.(`Heartbeat of run ${this.run.id} failed`, error);
    }
  }

  private loseLease(): void {
    this.leaseLost = true;
    this.abort.abort();
  }

  // ------------------------------------------------------------------------------ the context

  async step<T>(
    key: string,
    fn: (info: StepInfo) => Promise<T> | T,
    options: StepOptions = {},
  ): Promise<T> {
    if (RESERVED.test(key)) throw new Error(`Step key "${key}" uses a reserved prefix`);
    const seq = this.take('step', key);
    this.replayedCancel(seq);
    const stored = this.byKey.get(key);
    if (stored?.status === 'completed') return stored.output as T;
    if (stored?.status === 'failed') throw new StepFailedError(key, stored.attempts, stored.error);
    this.boundary(seq);
    if (stored?.wakeAt && stored.wakeAt > this.dbNow()) {
      // Woken up before its backoff ended (a signal, a cancel request): wait out the rest.
      this.suspend(
        new Suspension('pending', stored.wakeAt, null, {
          type: 'step_backoff',
          data: { step: key },
        }),
      );
    }
    const attempt = (stored?.attempts ?? 0) + 1;
    const running = this.attempt<T>(key, seq, fn, attempt, options);
    this.inFlight.add(running);
    void running.then(
      () => this.inFlight.delete(running),
      () => this.inFlight.delete(running),
    );
    return running;
  }

  private async attempt<T>(
    key: string,
    seq: number,
    fn: (info: StepInfo) => Promise<T> | T,
    attempt: number,
    options: StepOptions,
  ): Promise<T> {
    const maxAttempts = Math.max(1, options.retry?.maxAttempts ?? 3);
    const startedAt = this.dbNow();
    const startPerf = performance.now();
    const timeoutMs = options.timeout === undefined ? null : toMilliseconds(options.timeout);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    this.abort.signal.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;

    const scope = { ...currentWorkflowScope()!, stepKey: key, attempt };
    return runInScope(scope, () =>
      tracer.startActiveSpan(
        `step ${key}`,
        { attributes: { 'workflow.step': key, 'workflow.attempt': attempt } },
        async (span: Span) => {
          try {
            const work = Promise.resolve().then(() =>
              fn({
                idempotencyKey: `${this.run.id}:${key}`,
                attempt,
                maxAttempts,
                signal: controller.signal,
                runId: this.run.id,
                organizationId: this.run.organizationId,
              }),
            );
            const value =
              timeoutMs === null
                ? await work
                : await Promise.race([
                    work,
                    new Promise<never>((_, reject) => {
                      timer = setTimeout(() => {
                        controller.abort();
                        reject(new StepTimeoutError(key, timeoutMs));
                      }, timeoutMs);
                    }),
                  ]);
            if (this.leaseLost) throw new LeaseLostError(this.run.id);
            const output = this.toJson(value, `the output of step "${key}"`);
            const durationMs = performance.now() - startPerf;
            await this.save({
              key,
              seq,
              kind: 'step',
              status: 'completed',
              attempts: attempt,
              output,
              startedAt,
              event: {
                type: 'step_completed',
                data: { step: key, attempt, ms: Math.round(durationMs) },
              },
            });
            this.options.observer.stepSettled?.(this.run, {
              key,
              kind: 'step',
              status: 'completed',
              attempt,
              durationMs,
            });
            return output as T;
          } catch (error) {
            if (error instanceof LeaseLostError || this.leaseLost)
              throw new LeaseLostError(this.run.id);
            if (error instanceof Suspension) throw error;
            span.recordException(error instanceof Error ? error : new Error(String(error)));
            span.setStatus({ code: SpanStatusCode.ERROR });
            const serialized = serializeError(error);
            const durationMs = performance.now() - startPerf;
            if (!(error instanceof NonRetryableError) && attempt < maxAttempts) {
              const wakeAt = new Date(
                this.dbNow().getTime() + retryDelayMs(attempt, options.retry),
              );
              await this.save({
                key,
                seq,
                kind: 'step',
                status: 'scheduled',
                attempts: attempt,
                error: serialized,
                wakeAt,
                startedAt,
                event: {
                  type: 'step_retry',
                  data: { step: key, attempt, error: serialized.message },
                },
              });
              this.options.observer.stepSettled?.(this.run, {
                key,
                kind: 'step',
                status: 'retry',
                attempt,
                durationMs,
                error: serialized,
              });
              this.suspend(
                new Suspension('pending', wakeAt, null, {
                  type: 'step_backoff',
                  data: { step: key, attempt },
                }),
              );
            }
            await this.save({
              key,
              seq,
              kind: 'step',
              status: 'failed',
              attempts: attempt,
              error: serialized,
              startedAt,
              event: {
                type: 'step_failed',
                data: { step: key, attempt, error: serialized.message },
              },
            });
            this.options.observer.stepSettled?.(this.run, {
              key,
              kind: 'step',
              status: 'failed',
              attempt,
              durationMs,
              error: serialized,
            });
            const failed: StoredStep = {
              stepKey: key,
              seq,
              kind: 'step',
              status: 'failed',
              attempts: attempt,
              output: null,
              error: serialized,
              wakeAt: null,
            };
            this.remember(failed);
            throw new StepFailedError(key, attempt, serialized);
          } finally {
            clearTimeout(timer);
            this.abort.signal.removeEventListener('abort', onAbort);
            span.end();
          }
        },
      ),
    );
  }

  async sleep(key: string, duration: Duration): Promise<void> {
    if (RESERVED.test(key)) throw new Error(`Sleep key "${key}" uses a reserved prefix`);
    const seq = this.take('sleep', key);
    this.replayedCancel(seq);
    const stored = this.byKey.get(key);
    if (stored?.status === 'completed') return;
    this.boundary(seq);
    const now = this.dbNow();
    if (!stored) {
      const wakeAt = new Date(now.getTime() + toMilliseconds(duration));
      await this.save({
        key,
        seq,
        kind: 'sleep',
        status: 'scheduled',
        attempts: 0,
        wakeAt,
        event: { type: 'sleep_started', data: { step: key, until: wakeAt.toISOString() } },
      });
      this.suspend(
        new Suspension('sleeping', wakeAt, null, { type: 'sleeping', data: { step: key } }),
      );
    }
    if (stored!.wakeAt && stored!.wakeAt <= now) {
      await this.save({
        key,
        seq,
        kind: 'sleep',
        status: 'completed',
        attempts: 1,
        wakeAt: stored!.wakeAt,
        event: { type: 'sleep_ended', data: { step: key } },
      });
      return;
    }
    this.suspend(
      new Suspension('sleeping', stored!.wakeAt ?? now, null, {
        type: 'sleeping',
        data: { step: key },
      }),
    );
  }

  async waitForSignal<P = unknown>(
    name: string,
    options: { timeout?: Duration } = {},
  ): Promise<SignalResult<P>> {
    const index = this.occurrences.get(`signal:${name}`) ?? 0;
    this.occurrences.set(`signal:${name}`, index + 1);
    const key = `signal:${name}:${index}`;
    const seq = this.take('signal', key);
    this.replayedCancel(seq);
    const stored = this.byKey.get(key);
    if (stored?.status === 'completed') return stored.output as SignalResult<P>;
    this.boundary(seq);
    const received = await this.store.receiveSignal(
      this.run.id,
      this.run.leaseToken,
      key,
      seq,
      name,
    );
    if (!received.ok) {
      this.loseLease();
      throw new LeaseLostError(this.run.id);
    }
    if (received.received) {
      const output = { timedOut: false, payload: received.payload } as SignalResult<P>;
      this.remember({
        stepKey: key,
        seq,
        kind: 'signal',
        status: 'completed',
        attempts: 1,
        output,
        error: null,
        wakeAt: null,
      });
      return output;
    }
    const now = this.dbNow();
    if (!stored) {
      const deadline =
        options.timeout === undefined
          ? null
          : new Date(now.getTime() + toMilliseconds(options.timeout));
      await this.save({
        key,
        seq,
        kind: 'signal',
        status: 'scheduled',
        attempts: 0,
        wakeAt: deadline,
        event: {
          type: 'wait_started',
          data: { step: key, signal: name, until: deadline?.toISOString() ?? null },
        },
      });
      this.suspend(
        new Suspension('waiting', deadline ?? 'infinity', name, {
          type: 'waiting',
          data: { signal: name },
        }),
      );
    }
    if (stored!.wakeAt && stored!.wakeAt <= now) {
      const output = { timedOut: true, payload: null } as SignalResult<P>;
      await this.save({
        key,
        seq,
        kind: 'signal',
        status: 'completed',
        attempts: 1,
        output,
        wakeAt: stored!.wakeAt,
        event: { type: 'signal_timeout', data: { signal: name } },
      });
      return output;
    }
    this.suspend(
      new Suspension('waiting', stored!.wakeAt ?? 'infinity', name, {
        type: 'waiting',
        data: { signal: name },
      }),
    );
  }

  async now(): Promise<Date> {
    return new Date(await this.fixed('now', () => this.dbNow().toISOString()));
  }

  async uuid(): Promise<string> {
    return this.fixed('uuid', () => randomUUID());
  }

  /** A value computed once and stored (ctx.now, ctx.uuid). */
  private async fixed(kind: 'now' | 'uuid', make: () => string): Promise<string> {
    const index = this.occurrences.get(kind) ?? 0;
    this.occurrences.set(kind, index + 1);
    const key = `${kind}:${index}`;
    const seq = this.take(kind, key);
    this.replayedCancel(seq);
    const stored = this.byKey.get(key);
    if (stored?.status === 'completed') return stored.output as string;
    this.boundary(seq);
    const value = make();
    await this.save({ key, seq, kind, status: 'completed', attempts: 1, output: value });
    return value;
  }

  // ----------------------------------------------------------------------------- internals

  /** Gives the call its place in the run, and checks it is the place it had before. */
  private take(kind: StoredStep['kind'], key: string): number {
    this.throwIfStopped();
    if (this.usedKeys.has(key)) {
      this.fatal = new NonDeterminismError(`Key "${key}" is used twice in the run`);
      throw this.fatal;
    }
    this.usedKeys.add(key);
    const seq = ++this.seq;
    const atSeq = this.bySeq.get(seq);
    if (atSeq && (atSeq.stepKey !== key || atSeq.kind !== kind)) {
      this.fatal = new NonDeterminismError(
        `Call ${seq} of the run was ${atSeq.kind} "${atSeq.stepKey}" and is now ${kind} "${key}"`,
      );
      throw this.fatal;
    }
    const byKey = this.byKey.get(key);
    if (byKey && byKey.seq !== seq) {
      this.fatal = new NonDeterminismError(
        `${kind} "${key}" was call ${byKey.seq} of the run and is now call ${seq}`,
      );
      throw this.fatal;
    }
    return seq;
  }

  /** A cancellation delivered at this point in an earlier execution is delivered again. */
  private replayedCancel(seq: number): void {
    if (this.cancelAt === seq && !this.cancelDelivered) {
      this.cancelDelivered = true;
      throw new WorkflowCancelledError(null);
    }
  }

  /** Before new work: lost lease, shutdown, deadline, cancellation. */
  private boundary(seq: number): void {
    this.throwIfStopped();
    if (this.releasing) {
      this.suspend(new Suspension('pending', this.dbNow(), null, { type: 'released', data: {} }));
    }
    if (this.run.deadlineAt && this.dbNow() > this.run.deadlineAt) {
      this.deadlineExceeded = true;
      throw new Error('The run passed its deadline');
    }
    if (this.cancelRequested && !this.cancelDelivered && this.cancelAt === null) {
      this.cancelAt = seq;
      this.cancelDelivered = true;
      // Recorded where it happened, so a replay delivers it at the same call.
      const marker = this.save({
        key: CANCEL_KEY,
        seq: -1,
        kind: 'cancel',
        status: 'completed',
        attempts: 1,
        output: { atSeq: seq },
        event: { type: 'cancel_delivered', data: { atCall: seq } },
      });
      this.inFlight.add(marker);
      void marker.then(
        () => this.inFlight.delete(marker),
        () => this.inFlight.delete(marker),
      );
      throw new WorkflowCancelledError(null);
    }
  }

  private throwIfStopped(): void {
    if (this.leaseLost) throw new LeaseLostError(this.run.id);
    if (this.suspension) throw this.suspension;
    if (this.fatal) throw this.fatal;
  }

  /** Records that the run must wait, and unwinds the workflow function. */
  private suspend(suspension: Suspension): never {
    // The earliest wake-up wins when parallel steps suspend.
    if (
      !this.suspension ||
      (suspension.availableAt !== 'infinity' &&
        (this.suspension.availableAt === 'infinity' ||
          suspension.availableAt < this.suspension.availableAt))
    ) {
      this.suspension = suspension;
    }
    throw this.suspension;
  }

  private async save(step: StepWrite & { event?: StepWrite['event'] | null }): Promise<void> {
    const result = await this.store.saveStep(this.run.id, this.run.leaseToken, {
      ...step,
      event: step.event ?? undefined,
    });
    if (!result.ok) {
      this.loseLease();
      throw new LeaseLostError(this.run.id);
    }
    if (result.cancelRequested) this.cancelRequested = true;
    if (step.kind !== 'cancel') {
      this.remember({
        stepKey: step.key,
        seq: step.seq,
        kind: step.kind,
        status: step.status,
        attempts: step.attempts,
        output: step.output ?? null,
        error: (step.error as StoredStep['error']) ?? null,
        wakeAt: step.wakeAt ?? null,
      });
    }
  }

  private remember(step: StoredStep): void {
    this.byKey.set(step.stepKey, step);
    this.bySeq.set(step.seq, step);
  }

  /** The value as it comes back from storage (JSON), within the size limit. */
  private toJson(value: unknown, what: string): unknown {
    const text = JSON.stringify(value ?? null);
    if (Buffer.byteLength(text) > this.options.maxOutputBytes) {
      throw new NonRetryableError(`${what} is larger than ${this.options.maxOutputBytes} bytes`);
    }
    return JSON.parse(text) as unknown;
  }
}
