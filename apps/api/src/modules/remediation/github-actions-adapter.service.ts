import { Inject, Injectable } from '@nestjs/common';
import { integrations, type DatabaseHandle } from '@forgeflow/database';
import { and, eq } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import { DISPATCH_LOOKBACK_MINUTES } from '../../common/constants/remediation.constants.js';
import type {
  ActionExecution,
  ActionOutcome,
  ActionProgress,
  DeploymentActionAdapter,
} from '../../common/types/remediation.types.js';
import { ActionError } from '../../common/utils/remediation-errors.util.js';
import { GithubApiError, GithubAppService } from '../github/github-app.service.js';

type DispatchRequest = Extract<ActionExecution['plan']['request'], { kind: 'github_dispatch' }>;

/**
 * Runs the preset workflow of a repository again (workflow_dispatch) with the plan's inputs,
 * through the organization's GitHub App installation (it needs `actions: write`), then follows
 * the run GitHub made to its end. GitHub has no idempotency key: when the workflow puts the
 * {{idempotency_key}} input in its run-name, a run an earlier attempt started is found by it
 * (`deduplicated` in the plan) instead of starting another.
 */
@Injectable()
export class GithubActionsAdapterService implements DeploymentActionAdapter {
  readonly name = 'github_actions' as const;

  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(GithubAppService) private readonly github: GithubAppService,
  ) {}

  async execute(execution: ActionExecution): Promise<ActionOutcome> {
    const request = dispatchOf(execution);
    const installationId = await this.installationOf(execution);
    try {
      const { run } = await this.github.dispatchWorkflow(
        installationId,
        request.repository,
        request.workflow,
        { ref: request.ref, inputs: request.inputs },
      );
      if (run) {
        return {
          external: { id: String(run.id), url: run.url, status: 'queued' },
          result: { dispatched: true, runId: run.id },
          running: true,
        };
      }
      // GitHub did not say which run it made: find it by the key, if the workflow carries it.
      const found = await this.find(execution);
      if (found) return found;
      return {
        external: null,
        result: { dispatched: true, note: 'GitHub did not say which run it started.' },
        running: false,
      };
    } catch (error) {
      throw describe(error);
    }
  }

  async find(execution: ActionExecution): Promise<ActionOutcome | null> {
    const request = dispatchOf(execution);
    if (!request.deduplicated) return null;
    const installationId = await this.installationOf(execution);
    try {
      const runs = await this.github.dispatchedRuns(
        installationId,
        request.repository,
        request.workflow,
        new Date(Date.now() - DISPATCH_LOOKBACK_MINUTES * 60_000),
      );
      const run = runs.find((r) =>
        (r.display_title ?? r.name ?? '').includes(execution.idempotencyKey),
      );
      return run
        ? {
            external: { id: String(run.id), url: run.html_url, status: run.status },
            result: { dispatched: true, runId: run.id, foundByKey: true },
            running: true,
          }
        : null;
    } catch (error) {
      throw describe(error);
    }
  }

  async progress(execution: ActionExecution, externalId: string): Promise<ActionProgress> {
    const request = dispatchOf(execution);
    const installationId = await this.installationOf(execution);
    try {
      const run = await this.github.workflowRun(
        installationId,
        request.repository,
        Number(externalId),
      );
      if (run.status !== 'completed') {
        return {
          done: false,
          succeeded: false,
          status: run.status,
          url: run.html_url,
          detail: `The run is ${run.status.replace(/_/g, ' ')}.`,
        };
      }
      const conclusion = run.conclusion ?? 'unknown';
      return {
        done: true,
        succeeded: conclusion === 'success',
        status: conclusion,
        url: run.html_url,
        detail:
          conclusion === 'success'
            ? 'The GitHub Actions run succeeded.'
            : `The GitHub Actions run ended: ${conclusion.replace(/_/g, ' ')}.`,
      };
    } catch (error) {
      throw describe(error);
    }
  }

  /** The installation id of the action's GitHub integration (it must still be active). */
  private async installationOf(execution: ActionExecution): Promise<string> {
    const organizationId = execution.organizationId;
    const [integration] = await this.database.withTenant({ organizationId }, (tx) =>
      tx
        .select({ externalId: integrations.externalId, status: integrations.status })
        .from(integrations)
        .where(
          and(
            eq(integrations.organizationId, organizationId),
            eq(integrations.id, execution.integrationId ?? ''),
            eq(integrations.kind, 'github'),
          ),
        ),
    );
    if (!integration?.externalId) {
      throw new ActionError('The GitHub installation of the action is gone.', false);
    }
    if (integration.status !== 'active') {
      throw new ActionError('The GitHub installation of the action is suspended.', false);
    }
    return integration.externalId;
  }
}

function dispatchOf(execution: ActionExecution): DispatchRequest {
  const request = execution.plan.request;
  if (request.kind !== 'github_dispatch') {
    throw new ActionError('The plan is not a GitHub Actions dispatch.', false);
  }
  return request;
}

/** A GitHub failure in words, retryable when GitHub was unreachable, busy or unwell. */
function describe(error: unknown): ActionError {
  if (error instanceof ActionError) return error;
  if (!(error instanceof GithubApiError)) {
    return new ActionError('Talking to GitHub failed unexpectedly.', true);
  }
  if (error.status === 0 || error.status >= 500 || error.status === 429) {
    return new ActionError(`GitHub is unavailable right now (${error.message}).`, true);
  }
  if (error.status === 401 || error.status === 403) {
    return new ActionError(
      'GitHub refused: the ForgeFlow App needs the “Actions: read and write” permission on this repository (accept it in the installation’s settings).',
      false,
    );
  }
  if (error.status === 404) {
    return new ActionError(
      'GitHub does not know this repository, workflow file or ref (or the App cannot see it).',
      false,
    );
  }
  return new ActionError(`GitHub refused to start the workflow: ${error.message}`, false);
}
