import { z } from 'zod';

/** The states of a workflow run (wf.runs.status). */
export const WORKFLOW_RUN_STATUSES = [
  'pending',
  'running',
  'sleeping',
  'waiting',
  'completed',
  'failed',
  'cancelled',
] as const;
export const workflowRunStatusSchema = z.enum(WORKFLOW_RUN_STATUSES);
export type WorkflowRunStatus = z.infer<typeof workflowRunStatusSchema>;

/** A run in the organization's list of workflow runs. */
export const workflowRunSchema = z.object({
  id: z.string(),
  workflow: z.string(),
  version: z.number().int(),
  queue: z.string(),
  status: workflowRunStatusSchema,
  /** The signal a waiting run waits for. */
  waitingFor: z.string().nullable(),
  /** When it may run next (sleeping, waiting, retrying); null when it waits for a signal only. */
  availableAt: z.iso.datetime().nullable(),
  cancelRequested: z.boolean(),
  claimCount: z.number().int(),
  /** Why it failed or was cancelled. */
  error: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type WorkflowRun = z.infer<typeof workflowRunSchema>;

export const workflowRunPageSchema = z.object({
  runs: z.array(workflowRunSchema),
  /** Counts of the organization's runs by status, for the filters. */
  counts: z.record(z.string(), z.number().int()),
  nextCursor: z.string().nullable(),
});
export type WorkflowRunPage = z.infer<typeof workflowRunPageSchema>;

/** GET …/workflows/runs */
export const workflowRunQuerySchema = z.object({
  status: workflowRunStatusSchema.optional(),
  workflow: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(500).optional(),
});
export type WorkflowRunQuery = z.infer<typeof workflowRunQuerySchema>;

export const workflowStepSchema = z.object({
  key: z.string(),
  seq: z.number().int(),
  kind: z.enum(['step', 'sleep', 'signal', 'now', 'uuid', 'cancel']),
  status: z.enum(['scheduled', 'completed', 'failed']),
  attempts: z.number().int(),
  /** Its output, secrets redacted and cut to a few kilobytes (`truncated`). */
  output: z.unknown(),
  truncated: z.boolean(),
  error: z.record(z.string(), z.unknown()).nullable(),
  wakeAt: z.iso.datetime().nullable(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type WorkflowStep = z.infer<typeof workflowStepSchema>;

export const workflowEventSchema = z.object({
  type: z.string(),
  data: z.record(z.string(), z.unknown()).nullable(),
  at: z.iso.datetime(),
});
export type WorkflowEvent = z.infer<typeof workflowEventSchema>;

export const workflowSignalSchema = z.object({
  name: z.string(),
  dedupKey: z.string(),
  payload: z.unknown(),
  /** The step that took it; null: not taken (yet). */
  consumedBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type WorkflowSignal = z.infer<typeof workflowSignalSchema>;

export const workflowRunDetailSchema = workflowRunSchema.extend({
  input: z.unknown(),
  output: z.unknown(),
  steps: z.array(workflowStepSchema),
  /** Newest last; the latest 200. */
  events: z.array(workflowEventSchema),
  signals: z.array(workflowSignalSchema),
});
export type WorkflowRunDetail = z.infer<typeof workflowRunDetailSchema>;

/** POST …/workflows/runs/:runId/cancel */
export const cancelWorkflowRunRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type CancelWorkflowRunRequest = z.infer<typeof cancelWorkflowRunRequestSchema>;

/** POST …/workflows/runs/:runId/signals: a signal by hand (what a step waits for). */
export const sendWorkflowSignalRequestSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_.-]{0,62}$/, 'lower-case letters, digits, . _ -'),
  payload: z.unknown().optional(),
});
export type SendWorkflowSignalRequest = z.infer<typeof sendWorkflowSignalRequestSchema>;
