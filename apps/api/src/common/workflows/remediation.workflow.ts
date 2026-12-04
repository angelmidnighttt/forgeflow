import type { RecommendationStatus } from '@forgeflow/contracts';
import { defineWorkflow } from '@forgeflow/workflow-engine';
import { z } from 'zod';

/** Its own queue: a worker can serve remediations alone (WORKFLOW_QUEUES). */
export const REMEDIATION_QUEUE = 'remediation';

/** The run of a recommendation: `remediation:<recommendation id>`. */
export function remediationRunId(recommendationId: string): string {
  return `remediation:${recommendationId}`;
}

/** At most one remediation of an environment at a time, from its proposal to its end. */
export function remediationConcurrencyKey(environmentId: string): string {
  return `remediation:environment:${environmentId}`;
}

/** The signal a vote that decides the approval sends (its payload: the approval's status). */
export const APPROVAL_SIGNAL = 'approval';

/**
 * A remediation (spec 9.2): validate → wait for approval (until it expires) → check everything
 * again → execute through the adapter, once per idempotency key → follow it to its end → verify
 * health → resolve the incident, or keep it open and escalate. Started with its recommendation,
 * in the same transaction (RecommendationsService.create); executed by the workflow worker
 * (RemediationWorkflowService). Change the order or keys of its steps: increment the version.
 */
export const remediationWorkflow = defineWorkflow<
  { recommendationId: string },
  { status: RecommendationStatus }
>({
  name: 'remediation',
  version: 1,
  queue: REMEDIATION_QUEUE,
  input: z.object({ recommendationId: z.uuid() }),
  // Approval waits up to a day, a GitHub run up to 2 hours, verification up to ~3.5 hours.
  deadline: '3d',
});
