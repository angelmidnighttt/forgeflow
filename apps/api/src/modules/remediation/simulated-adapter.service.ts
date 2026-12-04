import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import type { DatabaseHandle } from '@forgeflow/database';
import { sql } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import type {
  ActionExecution,
  ActionOutcome,
  ActionProgress,
  DeploymentActionAdapter,
} from '../../common/types/remediation.types.js';
import { ActionError } from '../../common/utils/remediation-errors.util.js';

/**
 * Changes nothing anywhere: for trying the whole flow and for tests. It plays a well-behaved
 * receiver, in the database so it survives a worker that dies: the first call with an
 * idempotency key "executes" (takes `durationSeconds`, then succeeds or fails as configured);
 * a later call with the same key is counted (simulated_executions.calls) and executes nothing.
 */
@Injectable()
export class SimulatedAdapterService implements DeploymentActionAdapter {
  readonly name = 'simulated' as const;

  constructor(@Inject(DATABASE) private readonly database: DatabaseHandle) {}

  async execute(execution: ActionExecution): Promise<ActionOutcome> {
    const request = execution.plan.request;
    if (request.kind !== 'simulated') {
      throw new ActionError('The plan is not a simulated action.', false);
    }
    const organizationId = execution.organizationId;
    const result = await this.database.withTenant({ organizationId }, (tx) =>
      tx.execute<{ calls: number; outcome: 'success' | 'failure' }>(sql`
        INSERT INTO simulated_executions (organization_id, idempotency_key, outcome)
        VALUES (${organizationId}, ${execution.idempotencyKey}, ${request.outcome})
        ON CONFLICT (organization_id, idempotency_key) DO UPDATE
          SET calls = simulated_executions.calls + 1, last_called_at = clock_timestamp()
        RETURNING calls, outcome`),
    );
    const { calls, outcome } = result.rows[0]!;
    // Only the first call does the work; the key makes the others no-ops.
    if (calls === 1 && request.durationSeconds > 0) {
      await sleep(request.durationSeconds * 1000, undefined, { signal: execution.signal });
    }
    if (outcome === 'failure') {
      throw new ActionError('The simulated action failed, as it is configured to.', false);
    }
    return {
      external: { id: execution.idempotencyKey, url: null, status: 'success' },
      result: { simulated: true, calls },
      running: false,
    };
  }

  async find(): Promise<ActionOutcome | null> {
    return null;
  }

  async progress(): Promise<ActionProgress> {
    throw new Error('A simulated action is done once answered');
  }
}
