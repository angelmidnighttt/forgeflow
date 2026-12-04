import { Inject, Injectable } from '@nestjs/common';
import type {
  ActionWebhook,
  CreateActionWebhookRequest,
  UpdateActionWebhookRequest,
} from '@forgeflow/contracts';
import {
  integrations,
  integrationSecrets,
  remediationActions,
  type DatabaseHandle,
  type DbExecutor,
  type IntegrationRow,
} from '@forgeflow/database';
import { and, asc, count, eq, inArray, isNull } from 'drizzle-orm';
import { DATABASE, TELEMETRY_ADDRESS_POLICY } from '../../common/constants/injection-tokens.js';
import { ACTION_WEBHOOK_SECRET } from '../../common/constants/remediation.constants.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { ActionWebhookOutcome } from '../../common/types/remediation.types.js';
import { hostProblem, type AddressPolicy } from '../../common/utils/address-policy.util.js';
import { isUniqueViolation } from '../../common/utils/pg-error.util.js';
import { generateSecretToken } from '../../common/utils/secret-token.util.js';
import { AuditService } from '../audit/audit.service.js';
import { IntegrationSecretsService } from '../integrations/integration-secrets.service.js';

const KIND = 'action_webhook';

/** What sending to a webhook needs, its signing secret in clear. Never send it to a browser. */
export interface ActionWebhookTarget {
  id: string;
  name: string;
  url: string;
  status: 'active' | 'disabled';
  secret: string | undefined;
}

/**
 * The organization's action webhooks: URLs webhook actions are POSTed to (integrations of kind
 * `action_webhook`), each with a signing secret ForgeFlow makes up and shows once. Like a
 * datasource URL it is the user's input, so only public hosts are accepted (and connected to).
 */
@Injectable()
export class ActionWebhooksService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(IntegrationSecretsService) private readonly secrets: IntegrationSecretsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(TELEMETRY_ADDRESS_POLICY) private readonly policy: AddressPolicy,
  ) {}

  async list(organizationId: string): Promise<ActionWebhook[]> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select()
        .from(integrations)
        .where(and(eq(integrations.organizationId, organizationId), eq(integrations.kind, KIND)))
        .orderBy(asc(integrations.createdAt), asc(integrations.id));
      return this.views(tx, rows);
    });
  }

  async create(
    actor: AuditActor,
    organizationId: string,
    body: CreateActionWebhookRequest,
  ): Promise<ActionWebhookOutcome> {
    const problem = this.urlProblem(body.url);
    if (problem) return { status: 'invalid', path: 'url', message: `The URL ${problem}.` };
    try {
      return await this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<ActionWebhookOutcome> => {
          const [row] = await tx
            .insert(integrations)
            .values({
              organizationId,
              kind: KIND,
              name: body.name,
              config: { url: body.url },
              createdBy: actor.userId,
            })
            .returning();
          if (!row) throw new Error('Action webhook insert returned no row');
          const signingSecret = generateSecretToken();
          await this.secrets.put(tx, {
            organizationId,
            integrationId: row.id,
            name: ACTION_WEBHOOK_SECRET,
            value: signingSecret,
            source: 'generated',
            createdBy: actor.userId,
          });
          await this.audit.record(tx, {
            organizationId,
            actor,
            action: 'action_webhook.created',
            target: { type: 'integration', id: row.id },
            metadata: { name: row.name, url: body.url },
          });
          const [webhook] = await this.views(tx, [row]);
          return { status: 'created', created: { webhook: webhook!, signingSecret } };
        },
      );
    } catch (error) {
      if (isUniqueViolation(error, 'integrations_organization_name_key')) {
        return { status: 'name_taken' };
      }
      throw error;
    }
  }

  async update(
    actor: AuditActor,
    organizationId: string,
    webhookId: string,
    body: UpdateActionWebhookRequest,
  ): Promise<ActionWebhookOutcome> {
    if (body.url !== undefined) {
      const problem = this.urlProblem(body.url);
      if (problem) return { status: 'invalid', path: 'url', message: `The URL ${problem}.` };
    }
    try {
      return await this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<ActionWebhookOutcome> => {
          const row = await findWebhook(tx, organizationId, webhookId, true);
          if (!row) return { status: 'not_found' };
          const url = body.url ?? urlOf(row);
          const status =
            body.enabled === undefined ? row.status : body.enabled ? 'active' : 'disabled';
          const [updated] = await tx
            .update(integrations)
            .set({ name: body.name ?? row.name, config: { ...row.config, url }, status })
            .where(eq(integrations.id, row.id))
            .returning();
          const changes = {
            ...(body.name !== undefined && body.name !== row.name
              ? { name: { from: row.name, to: body.name } }
              : {}),
            ...(url !== urlOf(row) ? { url: { from: urlOf(row), to: url } } : {}),
            ...(status !== row.status ? { status: { from: row.status, to: status } } : {}),
          };
          if (Object.keys(changes).length > 0) {
            await this.audit.record(tx, {
              organizationId,
              actor,
              action: 'action_webhook.updated',
              target: { type: 'integration', id: row.id },
              metadata: { name: updated!.name, changes },
            });
          }
          const [webhook] = await this.views(tx, [updated!]);
          return { status: 'saved', webhook: webhook! };
        },
      );
    } catch (error) {
      if (isUniqueViolation(error, 'integrations_organization_name_key')) {
        return { status: 'name_taken' };
      }
      throw error;
    }
  }

  /** Deletes a webhook no action sends to (its secrets go with it). */
  async remove(
    actor: AuditActor,
    organizationId: string,
    webhookId: string,
  ): Promise<'removed' | 'not_found' | { inUse: string[] }> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const row = await findWebhook(tx, organizationId, webhookId, true);
      if (!row) return 'not_found' as const;
      const users = await tx
        .select({ name: remediationActions.name })
        .from(remediationActions)
        .where(
          and(
            eq(remediationActions.organizationId, organizationId),
            eq(remediationActions.integrationId, row.id),
          ),
        )
        .orderBy(asc(remediationActions.name));
      if (users.length > 0) return { inUse: users.map((u) => u.name) };
      await tx.delete(integrations).where(eq(integrations.id, row.id));
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'action_webhook.deleted',
        target: { type: 'integration', id: row.id },
        metadata: { name: row.name, url: urlOf(row) },
      });
      return 'removed' as const;
    });
  }

  /** A webhook of the organization within `tx`, for checking an action's configuration. */
  async find(tx: DbExecutor, organizationId: string, webhookId: string) {
    const row = await findWebhook(tx, organizationId, webhookId);
    return row ? { id: row.id, name: row.name, url: urlOf(row), status: row.status } : undefined;
  }

  /** What the webhook adapter sends with: the URL and the signing secret in use. */
  async target(
    organizationId: string,
    webhookId: string,
  ): Promise<ActionWebhookTarget | undefined> {
    const row = await this.database.withTenant({ organizationId }, (tx) =>
      findWebhook(tx, organizationId, webhookId),
    );
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      url: urlOf(row),
      status: row.status,
      secret: await this.secrets.reveal(organizationId, row.id, ACTION_WEBHOOK_SECRET),
    };
  }

  private urlProblem(url: string): string | undefined {
    return hostProblem(new URL(url).hostname, this.policy);
  }

  private async views(tx: DbExecutor, rows: IntegrationRow[]): Promise<ActionWebhook[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const secretRows = await tx
      .select({ integrationId: integrationSecrets.integrationId })
      .from(integrationSecrets)
      .where(
        and(
          inArray(integrationSecrets.integrationId, ids),
          eq(integrationSecrets.name, ACTION_WEBHOOK_SECRET),
          isNull(integrationSecrets.revokedAt),
        ),
      );
    const withSecret = new Set(secretRows.map((r) => r.integrationId));
    const counts = await tx
      .select({ integrationId: remediationActions.integrationId, n: count() })
      .from(remediationActions)
      .where(inArray(remediationActions.integrationId, ids))
      .groupBy(remediationActions.integrationId);
    const actions = new Map(counts.map((c) => [c.integrationId, c.n]));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      url: urlOf(row),
      status: row.status,
      hasSecret: withSecret.has(row.id),
      actions: actions.get(row.id) ?? 0,
      createdAt: row.createdAt.toISOString(),
    }));
  }
}

function urlOf(row: IntegrationRow): string {
  return typeof row.config.url === 'string' ? row.config.url : '';
}

async function findWebhook(
  tx: DbExecutor,
  organizationId: string,
  webhookId: string,
  lock = false,
): Promise<IntegrationRow | undefined> {
  const query = tx
    .select()
    .from(integrations)
    .where(
      and(
        eq(integrations.organizationId, organizationId),
        eq(integrations.id, webhookId),
        eq(integrations.kind, KIND),
      ),
    );
  const [row] = lock ? await query.for('update') : await query;
  return row;
}
