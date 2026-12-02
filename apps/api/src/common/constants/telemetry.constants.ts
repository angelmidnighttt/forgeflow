/** The outbox topic that gathers an investigation's evidence (in the worker). */
export const INVESTIGATION_COLLECT_TOPIC = 'investigation.collect';

/** Secret names of a datasource's credential (integration secrets). */
export const DATASOURCE_PASSWORD_SECRET = 'password';
export const DATASOURCE_TOKEN_SECRET = 'token';

// ------------------------------------------------------------------------ requests to datasources

/** A whole request (connect, headers and body) gives up after this. */
export const TELEMETRY_TIMEOUT_MS = 10_000;
/** A larger answer is refused: the query should be narrowed (topk, a filter…). */
export const TELEMETRY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** After this many failures in a row, a datasource is not asked for BREAKER_OPEN_MS. */
export const BREAKER_FAILURES = 3;
export const BREAKER_OPEN_MS = 2 * 60_000;

// --------------------------------------------------------------------------------- what is kept

/** Metrics: the series with the highest peaks, and at most this many points each. */
export const METRIC_MAX_SERIES = 5;
export const METRIC_MAX_POINTS = 240;
/** The window is split into about this many steps, none shorter than METRIC_MIN_STEP_SECONDS. */
export const METRIC_TARGET_POINTS = 200;
export const METRIC_MIN_STEP_SECONDS = 15;
/** Logs: the newest lines of the window, each cut at LOG_LINE_MAX_CHARS. */
export const LOG_MAX_LINES = 100;
export const LOG_LINE_MAX_CHARS = 1000;
/** Traces: the matches of the search, the first few in detail with their first spans. */
export const TRACE_MAX_RESULTS = 20;
export const TRACE_DETAILED = 3;
export const TRACE_MAX_SPANS = 50;

// ------------------------------------------------------------------------------- investigations

/** The window looks this far before the incident started, and at most this far after. */
export const WINDOW_BEFORE_MINUTES = 30;
export const WINDOW_AFTER_MINUTES = 30;
/**
 * An investigation of a newly opened incident waits this long, so the telemetry of the moment
 * the alert fired has reached the backends.
 */
export const OPENED_INVESTIGATION_DELAY_SECONDS = 30;
/** Query templates per project (each runs in every investigation). */
export const MAX_TEMPLATES_PER_PROJECT = 10;
