import type { z } from 'zod';
import type { Duration } from './duration.js';

/**
 * What callers need to start a workflow: its name, version, queue and the shape of its input.
 * Kept apart from the implementation (`implementWorkflow`) so that the api process starts runs
 * without loading the code that executes them.
 */
export interface WorkflowRef<I = unknown, O = unknown> {
  readonly name: string;
  /** Increment it whenever the order or keys of the steps change: running runs keep theirs. */
  readonly version: number;
  readonly queue: string;
  readonly input: z.ZodType<I>;
  /** The whole run fails past this time from its start (checked at step boundaries). */
  readonly deadline?: Duration;
  /** Type marker for the output. */
  readonly __output?: O;
}

export interface WorkflowSpec<I> {
  name: string;
  version: number;
  queue?: string;
  input: z.ZodType<I>;
  deadline?: Duration;
}

export function defineWorkflow<I, O = unknown>(spec: WorkflowSpec<I>): WorkflowRef<I, O> {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(spec.name))
    throw new Error(`Bad workflow name "${spec.name}"`);
  if (!Number.isInteger(spec.version) || spec.version < 1) throw new Error('version must be ≥ 1');
  return {
    name: spec.name,
    version: spec.version,
    queue: spec.queue ?? 'default',
    input: spec.input,
    deadline: spec.deadline,
  };
}

/** What a step function receives. */
export interface StepInfo {
  /** `<runId>:<stepKey>`: the same on every attempt; give it to the other side to deduplicate. */
  idempotencyKey: string;
  /** 1 on the first attempt. */
  attempt: number;
  maxAttempts: number;
  /** Aborted when the step's timeout passes, or the worker loses the run or stops. */
  signal: AbortSignal;
  runId: string;
  organizationId: string;
}

export interface RetryOptions {
  /** Attempts in all, the first included (default 3). */
  maxAttempts?: number;
  /** Wait before the second attempt (default 1s); doubled each time, with ±20 % jitter. */
  initialDelay?: Duration;
  /** Longest wait between attempts (default 5m). */
  maxDelay?: Duration;
}

export interface StepOptions {
  /** Default: 3 attempts. `{ maxAttempts: 1 }`: no retry. */
  retry?: RetryOptions;
  /** Time limit of one attempt; the step's AbortSignal fires and the attempt fails. */
  timeout?: Duration;
}

export type SignalResult<P> = { timedOut: false; payload: P } | { timedOut: true; payload: null };

/**
 * What a workflow function uses to do anything that is not pure computation. Rules
 * (docs/guides: workflows): every I/O and every non-deterministic value goes through it; step
 * keys are unique in a run; steps are called in the same order on every execution of the run.
 */
export interface WorkflowContext {
  readonly runId: string;
  readonly organizationId: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  /**
   * Runs `fn` once and keeps its result (JSON): on a later execution of the run the stored result
   * comes back without running it. Retried on failure (backoff between attempts, the run lets go
   * of its worker meanwhile); out of attempts it throws StepFailedError.
   */
  step<T>(key: string, fn: (info: StepInfo) => Promise<T> | T, options?: StepOptions): Promise<T>;
  /** Waits durably: the run lets go of its worker and is taken up again when the time comes. */
  sleep(key: string, duration: Duration): Promise<void>;
  /**
   * Waits for a signal sent with engine `signalWorkflow` (one sent before also counts), at most
   * `timeout`. Each call takes one signal of that name.
   */
  waitForSignal<P = unknown>(
    name: string,
    options?: { timeout?: Duration },
  ): Promise<SignalResult<P>>;
  /** The time, fixed at its first execution (use instead of Date.now / new Date). */
  now(): Promise<Date>;
  /** A random UUID, fixed at its first execution (use instead of crypto.randomUUID). */
  uuid(): Promise<string>;
}

/** A workflow with its code: what workers run. */
export interface Workflow<I = unknown, O = unknown> extends WorkflowRef<I, O> {
  run(ctx: WorkflowContext, input: I): Promise<O>;
}

export function implementWorkflow<I, O>(
  ref: WorkflowRef<I, O>,
  run: (ctx: WorkflowContext, input: I) => Promise<O>,
): Workflow<I, O> {
  return { ...ref, run };
}
