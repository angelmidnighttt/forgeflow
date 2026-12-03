/** A step ran out of attempts. Thrown into the workflow, which may catch it to clean up. */
export class StepFailedError extends Error {
  constructor(
    readonly stepKey: string,
    readonly attempts: number,
    /** The last attempt's error, as stored (name and message). */
    readonly lastError: { name?: string; message?: string } | null,
  ) {
    super(
      `Step "${stepKey}" failed after ${attempts} attempt(s)` +
        (lastError?.message ? `: ${lastError.message}` : ''),
    );
    this.name = 'StepFailedError';
  }
}

/**
 * Thrown into the workflow at its first step boundary after a cancel was asked for. Catch it to
 * clean up (steps still run after it); the run then ends as cancelled.
 */
export class WorkflowCancelledError extends Error {
  constructor(readonly reason: string | null) {
    super(reason ? `The run was cancelled: ${reason}` : 'The run was cancelled');
    this.name = 'WorkflowCancelledError';
  }
}

/**
 * The workflow called its steps in another order than in an earlier execution of the same run:
 * its code changed without a new version, or it reads something outside a step. The run fails.
 */
export class NonDeterminismError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonDeterminismError';
  }
}

/** A step's own time limit passed. Counts as a failed attempt (retried if attempts remain). */
export class StepTimeoutError extends Error {
  constructor(stepKey: string, ms: number) {
    super(`Step "${stepKey}" took more than ${ms} ms`);
    this.name = 'StepTimeoutError';
  }
}

/**
 * Thrown by a step function for an error that no retry can fix (bad input, refused by the other
 * side): the step fails at once.
 */
export class NonRetryableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NonRetryableError';
  }
}

/** The worker lost the run's lease (another worker took it over): it stops without writing. */
export class LeaseLostError extends Error {
  constructor(runId: string) {
    super(`Lost the lease of run ${runId}`);
    this.name = 'LeaseLostError';
  }
}

/** Internal: unwinds the workflow function when the run must wait (sleep, signal, retry backoff). */
export class Suspension {
  constructor(
    readonly status: 'pending' | 'sleeping' | 'waiting',
    readonly availableAt: Date | 'infinity',
    readonly waitingFor: string | null,
    readonly event: { type: string; data: Record<string, unknown> },
  ) {}
}

/** An error as it is stored (JSON). */
export function serializeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message.slice(0, 2000) };
  return { name: 'Error', message: String(error).slice(0, 2000) };
}
