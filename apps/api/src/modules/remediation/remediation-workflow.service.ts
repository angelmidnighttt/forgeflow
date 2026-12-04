import { Inject, Injectable } from '@nestjs/common';
import type { RecommendationStatus } from '@forgeflow/contracts';
import {
  implementWorkflow,
  StepFailedError,
  WorkflowCancelledError,
  type Workflow,
} from '@forgeflow/workflow-engine';
import {
  EXECUTE_ATTEMPTS,
  FOLLOW_INTERVAL_SECONDS,
} from '../../common/constants/remediation.constants.js';
import {
  APPROVAL_SIGNAL,
  remediationWorkflow,
} from '../../common/workflows/remediation.workflow.js';
import { RemediationExecutionService } from './remediation-execution.service.js';

/**
 * The code of the remediation workflow (run by the workflow worker), spec 9.2: validate → wait
 * for the approval (the votes decide, in the database; a signal only wakes the run, and the wait
 * ends a second after the approval expires) → revalidate everything → execute, once per
 * idempotency key → follow a GitHub Actions run to its end → health checks, a sleep between
 * them → resolve the incident, or keep it open and escalate. A step out of attempts fails the
 * remediation (it ran) or cancels it (it had not); a cancel from the Workflows page does too.
 */
@Injectable()
export class RemediationWorkflowService {
  readonly workflow: Workflow<{ recommendationId: string }, { status: RecommendationStatus }>;

  constructor(
    @Inject(RemediationExecutionService) private readonly execution: RemediationExecutionService,
  ) {
    this.workflow = implementWorkflow(remediationWorkflow, async (ctx, { recommendationId }) => {
      const organizationId = ctx.organizationId;
      const id = recommendationId;
      try {
        const start = await ctx.step('validate', () => this.execution.validate(organizationId, id));
        if (start.status !== 'ok') return { status: start.status };

        let decision = await ctx.step('decision:0', () =>
          this.execution.decision(organizationId, id),
        );
        for (let i = 1; decision === 'pending'; i++) {
          const now = await ctx.now();
          const left = Math.max(0, Date.parse(start.expiresAt) - now.getTime());
          await ctx.waitForSignal(APPROVAL_SIGNAL, { timeout: left + 1_000 });
          decision = await ctx.step(`decision:${i}`, () =>
            this.execution.decision(organizationId, id),
          );
        }
        if (decision !== 'approved') return { status: decision };

        const checked = await ctx.step('revalidate', () =>
          this.execution.revalidate(organizationId, id),
        );
        if (checked !== 'ok') return { status: checked };

        const executed = await ctx.step(
          'execute',
          (info) => this.execution.execute(organizationId, id, info),
          {
            retry: { maxAttempts: EXECUTE_ATTEMPTS, initialDelay: '5s', maxDelay: '1m' },
            timeout: '3m',
          },
        );
        if (executed.outcome === 'stopped') return { status: executed.status };

        if (executed.running) {
          for (let i = 0; ; i++) {
            await ctx.sleep(`follow-wait:${i}`, `${FOLLOW_INTERVAL_SECONDS}s`);
            const progress = await ctx.step(
              `follow:${i}`,
              () => this.execution.follow(organizationId, id),
              { retry: { maxAttempts: 5, initialDelay: '5s', maxDelay: '1m' }, timeout: '1m' },
            );
            if (!progress.done) continue;
            if (progress.succeeded) break;
            await ctx.step('fail', () => this.execution.fail(organizationId, id, progress.detail));
            return { status: 'failed' };
          }
        }

        await ctx.step('verifying', () => this.execution.startVerifying(organizationId, id));
        const verification = start.verification;
        if (verification.initialDelaySeconds > 0) {
          await ctx.sleep('verify-delay', `${verification.initialDelaySeconds}s`);
        }
        let healthy = false;
        let detail = '';
        for (let i = 0; i < verification.checks && !healthy; i++) {
          if (i > 0) await ctx.sleep(`check-wait:${i}`, `${verification.intervalSeconds}s`);
          const check = await ctx.step(
            `check:${i}`,
            ({ signal }) => this.execution.check(organizationId, id, i, signal),
            { retry: { maxAttempts: 2, initialDelay: '2s' }, timeout: '1m' },
          );
          healthy = check.healthy;
          detail = check.detail;
        }
        if (healthy) {
          await ctx.step('succeed', () => this.execution.succeed(organizationId, id));
          return { status: 'succeeded' };
        }
        const reason = `Still not healthy after ${verification.checks} check${verification.checks === 1 ? '' : 's'}: ${detail}`;
        await ctx.step('fail', () => this.execution.fail(organizationId, id, reason));
        return { status: 'failed' };
      } catch (error) {
        if (error instanceof StepFailedError) {
          // The remediation's own failure (the action refused or kept failing): not ForgeFlow's,
          // so the run ends normally with the remediation failed.
          const message = error.lastError?.message ?? 'A step kept failing.';
          const status = await ctx.step('abort', () =>
            this.execution.abort(organizationId, id, message),
          );
          return { status };
        }
        if (error instanceof WorkflowCancelledError) {
          await ctx.step('abort', () =>
            this.execution.abort(
              organizationId,
              id,
              error.reason
                ? `The remediation workflow was cancelled: ${error.reason}`
                : 'The remediation workflow was cancelled.',
            ),
          );
        }
        // Suspensions (sleep, signal), a lost lease, a cancel: the engine's business.
        throw error;
      }
    });
  }
}
