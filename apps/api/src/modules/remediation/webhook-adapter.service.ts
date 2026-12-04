import { Inject, Injectable } from '@nestjs/common';
import {
  ANSWER_EXCERPT_CHARS,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from '../../common/constants/remediation.constants.js';
import type {
  ActionExecution,
  ActionOutcome,
  ActionProgress,
  DeploymentActionAdapter,
} from '../../common/types/remediation.types.js';
import { ActionError } from '../../common/utils/remediation-errors.util.js';
import { excerptOf, webhookSignature } from '../../common/utils/remediation-plan.util.js';
import { redactSecrets } from '../../common/utils/telemetry-redaction.util.js';
import { ActionWebhooksService } from './action-webhooks.service.js';
import { RemediationHttpService } from './remediation-http.service.js';

/** Statuses another attempt may get past: the receiver was busy or briefly unwell. */
const RETRYABLE_STATUSES = new Set([408, 425, 429]);

/**
 * Sends the plan's request to the organization's action webhook: the JSON body exactly as in the
 * plan, signed (HMAC-SHA256 of "<timestamp>.<body>" under the webhook's signing secret), with
 * the Idempotency-Key the receiver must deduplicate on: a retry, or a worker that died after
 * sending, sends it again with the same key. A 2xx answer means the receiver took it on.
 */
@Injectable()
export class WebhookAdapterService implements DeploymentActionAdapter {
  readonly name = 'webhook' as const;

  constructor(
    @Inject(ActionWebhooksService) private readonly webhooks: ActionWebhooksService,
    @Inject(RemediationHttpService) private readonly http: RemediationHttpService,
  ) {}

  async execute(execution: ActionExecution): Promise<ActionOutcome> {
    const request = execution.plan.request;
    if (request.kind !== 'webhook' || !execution.integrationId) {
      throw new ActionError('The plan is not a webhook request.', false);
    }
    const webhook = await this.webhooks.target(execution.organizationId, execution.integrationId);
    if (!webhook) throw new ActionError('The action webhook was deleted.', false);
    if (webhook.status !== 'active')
      throw new ActionError('The action webhook is turned off.', false);
    if (!webhook.secret) {
      throw new ActionError('The webhook’s signing secret is revoked: nothing was sent.', false);
    }
    if (webhook.url !== request.url) {
      throw new ActionError('The webhook’s URL changed after approval: nothing was sent.', false);
    }

    const body = JSON.stringify(request.body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const answer = await this.http.send('POST', request.url, {
      headers: {
        ...request.headers,
        [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
        [WEBHOOK_SIGNATURE_HEADER]: webhookSignature(webhook.secret, timestamp, body),
      },
      body,
      timeoutMs: request.timeoutSeconds * 1000,
      signal: execution.signal,
    });
    if (!answer.ok) {
      throw new ActionError(
        `The webhook did not answer: ${answer.message}`,
        answer.reason === 'timeout' || answer.reason === 'unreachable',
      );
    }
    const said = excerptOf(redactSecrets(answer.text), ANSWER_EXCERPT_CHARS);
    if (answer.status >= 300) {
      const retryable = answer.status >= 500 || RETRYABLE_STATUSES.has(answer.status);
      const what =
        answer.status < 400
          ? `a redirect (${answer.status}), which ForgeFlow does not follow`
          : String(answer.status);
      throw new ActionError(`The webhook answered ${what}${said ? `: ${said}` : '.'}`, retryable);
    }
    return {
      external: { id: null, url: null, status: String(answer.status) },
      result: { status: answer.status, ...(said ? { answer: said } : {}) },
      running: false,
    };
  }

  /** The receiver deduplicates on the key: sending again is how an earlier attempt is "found". */
  async find(): Promise<ActionOutcome | null> {
    return null;
  }

  async progress(): Promise<ActionProgress> {
    throw new Error('A webhook action is done once answered');
  }
}
