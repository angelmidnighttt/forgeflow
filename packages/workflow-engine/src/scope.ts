import { AsyncLocalStorage } from 'node:async_hooks';

/** The run, and the step attempt, that the code running now executes for. */
export interface WorkflowScope {
  runId: string;
  workflow: string;
  organizationId: string;
  /** Inside a step attempt (ctx.step) only. */
  stepKey?: string;
  attempt?: number;
}

const storage = new AsyncLocalStorage<WorkflowScope>();

/**
 * The run and step the current code executes for, or undefined outside a workflow: a logger
 * puts them on every line (the api's pino `mixin`), whether or not tracing is on.
 */
export function currentWorkflowScope(): WorkflowScope | undefined {
  return storage.getStore();
}

export function runInScope<T>(scope: WorkflowScope, fn: () => T): T {
  return storage.run(scope, fn);
}
