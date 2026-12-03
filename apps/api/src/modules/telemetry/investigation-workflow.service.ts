import { Inject, Injectable } from '@nestjs/common';
import {
  implementWorkflow,
  WorkflowCancelledError,
  type Workflow,
} from '@forgeflow/workflow-engine';
import type { NewEvidence } from '../../common/types/telemetry.types.js';
import { investigationWorkflow } from '../../common/workflows/investigation.workflow.js';
import { InvestigationsService } from './investigations.service.js';

/**
 * The code of the incident-investigation workflow (run by the workflow worker). Its steps:
 * begin (mark running, read the plan) → deployments → one query per template, in parallel,
 * each retried on a failure another attempt may not meet → store. Whatever stops it on the
 * way fails the investigation as a whole ("fail"), so it never stays pending or running —
 * a cancel delivered before "begin" included (the investigation would otherwise stay pending
 * and refuse every later "gather again").
 */
@Injectable()
export class InvestigationWorkflowService {
  readonly workflow: Workflow<
    { investigationId: string },
    { evidence: number; errors: number } | { skipped: true }
  >;

  constructor(
    @Inject(InvestigationsService) private readonly investigations: InvestigationsService,
  ) {
    this.workflow = implementWorkflow(investigationWorkflow, async (ctx, { investigationId }) => {
      const organizationId = ctx.organizationId;
      try {
        const plan = await ctx.step('begin', () =>
          this.investigations.begin(organizationId, investigationId),
        );
        if (!plan) return { skipped: true as const };
        const evidence: NewEvidence[] = [
          await ctx.step('deployments', () =>
            this.investigations.deploymentEvidence(organizationId, plan),
          ),
        ];
        const results = await Promise.all(
          plan.templates.map((template) =>
            ctx.step(
              `query:${template.id}`,
              ({ attempt, maxAttempts }) =>
                this.investigations.runTemplate(organizationId, plan, template, {
                  number: attempt,
                  max: maxAttempts,
                }),
              { retry: { maxAttempts: 3, initialDelay: '2s' }, timeout: '60s' },
            ),
          ),
        );
        evidence.push(...results);
        await ctx.step('store', () =>
          this.investigations.store(organizationId, investigationId, plan.incidentId, evidence),
        );
        return {
          evidence: evidence.length,
          errors: evidence.filter((item) => item.status === 'error').length,
        };
      } catch (error) {
        const message =
          error instanceof WorkflowCancelledError
            ? 'Gathering the evidence was cancelled.'
            : 'Gathering the evidence failed unexpectedly. Try again later.';
        await ctx.step('fail', () =>
          this.investigations.fail(organizationId, investigationId, message),
        );
        throw error;
      }
    });
  }
}
