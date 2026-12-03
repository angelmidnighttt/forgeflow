/** Which part of ForgeFlow failed, for the error email sent to its operators. */
export interface ErrorContext {
  /**
   * - http: a request ended in an unexpected 500;
   * - outbox: a background job was given up (dead);
   * - worker: the worker's loop failed (the database out of reach…);
   * - process: the process crashed (uncaught exception) and exits;
   * - workflow: a workflow run failed (its error, non-determinism, too many claims).
   */
  kind: 'http' | 'outbox' | 'worker' | 'process' | 'workflow';
  process: 'api' | 'worker' | 'workflow-worker';
  method?: string;
  /** The route pattern (/api/v1/organizations/:orgId/…), without ids or query. */
  route?: string;
  requestId?: string;
  organizationId?: string | null;
  userId?: string | null;
  topic?: string;
  eventId?: string;
  attempts?: number;
  /** The failed workflow and run (kind workflow). */
  workflow?: string;
  runId?: string;
  /** The trace the failure happened in (set by ErrorReporterService when tracing is on). */
  traceId?: string;
}

/** Whether to email an error now; `repeats` counts the ones held back since its last email. */
export type ThrottleDecision = { send: true; repeats: number } | { send: false };
