import { context, propagation } from '@opentelemetry/api';

/**
 * The payload key of the trace context (W3C traceparent) of the request or job that queued the
 * event: its handling continues that trace. Absent when tracing is off.
 */
export const TRACE_KEY = '_trace';

/** The active trace context (traceparent, tracestate), or null when there is none. */
export function activeTraceCarrier(): Record<string, string> | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ? carrier : null;
}

/** `payload` with the active trace context, when there is one. */
export function withTraceContext(payload: Record<string, unknown>): Record<string, unknown> {
  const carrier = activeTraceCarrier();
  return carrier ? { ...payload, [TRACE_KEY]: carrier } : payload;
}

/**
 * The active trace context as JSON for the SQL functions that queue webhook events (their
 * `p_trace`), or null.
 */
export function activeTraceJson(): string | null {
  const carrier = activeTraceCarrier();
  return carrier ? JSON.stringify(carrier) : null;
}

/** The trace context an event carries, for propagation.extract. */
export function traceCarrierOf(payload: Record<string, unknown>): Record<string, string> {
  const carrier = payload[TRACE_KEY];
  if (typeof carrier !== 'object' || carrier === null) return {};
  return Object.fromEntries(
    Object.entries(carrier).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/**
 * Thrown by an outbox handler for an event that can never succeed (malformed payload, unknown
 * topic): the event goes to dead at once instead of being retried.
 */
export class PermanentOutboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentOutboxError';
  }
}

/** Wait before attempt `attempts + 1`: 10 s, 20 s, 40 s… up to an hour, with ±20 % jitter. */
export function outboxBackoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(10_000 * 2 ** Math.max(0, attempts - 1), 60 * 60 * 1000);
  return Math.round(base * (0.8 + 0.4 * random()));
}
