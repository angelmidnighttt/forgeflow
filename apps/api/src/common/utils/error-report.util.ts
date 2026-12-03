import { createHash } from 'node:crypto';
import type { ErrorContext, ThrottleDecision } from '../types/ops.types.js';

/** The same error is emailed at most once per window… */
export const REPORT_WINDOW_MS = 60 * 60_000;
/** …and all errors together at most this many times per window. */
export const REPORTS_PER_WINDOW = 20;
/** Distinct errors remembered; past it the stalest are forgotten. */
const MAX_TRACKED = 1_000;

/** `error` as an Error (a thrown string or object becomes one). */
export function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(typeof error === 'string' ? error : String(error));
}

/**
 * The first stack frame in ForgeFlow's own code (not node_modules, not Node itself), without its
 * column: where the error came from.
 */
export function firstAppFrame(stack: string | undefined): string | undefined {
  const frame = stack
    ?.split('\n')
    .slice(1)
    .map((line) => line.trim())
    .find(
      (line) => line.startsWith('at ') && !line.includes('node_modules') && !line.includes('node:'),
    );
  return frame?.replace(/^at /, '').replace(/:(\d+):\d+(\)?)$/, ':$1$2');
}

/**
 * What makes two occurrences "the same error": the kind of failure, the error's class, where in
 * the code it came from, and the route or job. Ids and messages with values in them stay out.
 */
export function errorFingerprint(error: unknown, context: ErrorContext): string {
  const err = asError(error);
  const where = firstAppFrame(err.stack) ?? err.message.slice(0, 100);
  const parts = [
    context.kind,
    context.process,
    err.name,
    where,
    context.route ?? context.topic ?? context.workflow ?? '',
  ];
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 12);
}

/**
 * Decides which errors are emailed: the first occurrence of an error at once, then at most one
 * email per error and window (it counts the occurrences in between), and never more than
 * `perWindow` emails in a window altogether. In memory: a restart starts afresh.
 */
export class ErrorThrottle {
  private readonly errors = new Map<string, { lastSentAt: number; held: number }>();
  private sent: number[] = [];

  constructor(
    private readonly windowMs = REPORT_WINDOW_MS,
    private readonly perWindow = REPORTS_PER_WINDOW,
  ) {}

  decide(fingerprint: string, now: number): ThrottleDecision {
    let entry = this.errors.get(fingerprint);
    if (!entry) {
      this.forgetStalest();
      entry = { lastSentAt: Number.NEGATIVE_INFINITY, held: 0 };
      this.errors.set(fingerprint, entry);
    }
    this.sent = this.sent.filter((at) => now - at < this.windowMs);
    if (now - entry.lastSentAt < this.windowMs || this.sent.length >= this.perWindow) {
      entry.held += 1;
      return { send: false };
    }
    const repeats = entry.held;
    entry.lastSentAt = now;
    entry.held = 0;
    this.sent.push(now);
    return { send: true, repeats };
  }

  /** Makes room for one more error. */
  private forgetStalest(): void {
    if (this.errors.size < MAX_TRACKED) return;
    let stalest: string | undefined;
    let at = Number.POSITIVE_INFINITY;
    for (const [key, value] of this.errors) {
      if (value.lastSentAt < at) {
        at = value.lastSentAt;
        stalest = key;
      }
    }
    if (stalest) this.errors.delete(stalest);
  }
}
