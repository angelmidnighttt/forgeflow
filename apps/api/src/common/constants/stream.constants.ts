/** A comment line this often keeps proxies from closing an idle live stream. */
export const STREAM_HEARTBEAT_MS = 25_000;
/** What the browser waits before reconnecting a dropped stream (the SSE `retry:` field). */
export const STREAM_RETRY_MS = 5_000;
/** Wait before LISTENing again after the stream's database connection broke. */
export const STREAM_RELISTEN_MS = 5_000;
