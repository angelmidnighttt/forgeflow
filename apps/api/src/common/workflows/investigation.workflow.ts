import { defineWorkflow } from '@forgeflow/workflow-engine';
import { z } from 'zod';

/**
 * Gathers the evidence of an investigation (Phase 4's telemetry context): its deployments and the
 * project's query templates, then stores them. Started with the investigation, in the same
 * transaction (InvestigationsService.schedule); executed by the workflow worker
 * (InvestigationWorkflowService). Change the order or keys of its steps: increment the version.
 */
export const investigationWorkflow = defineWorkflow<
  { investigationId: string },
  { evidence: number; errors: number } | { skipped: true }
>({
  name: 'incident-investigation',
  version: 1,
  queue: 'default',
  input: z.object({ investigationId: z.uuid() }),
  // Past this the investigation is failed, not left running.
  deadline: '2h',
});
