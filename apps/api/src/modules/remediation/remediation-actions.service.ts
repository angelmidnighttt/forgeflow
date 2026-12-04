import { Inject, Injectable } from '@nestjs/common';
import {
  ACTION_CONFIG_SCHEMAS,
  ADAPTERS_FOR_ACTION,
  DEPLOYMENT_PLACEHOLDERS,
  type ActionAdapter,
  type ActionType,
  type CreateRemediationActionRequest,
  type RemediationAction,
  type UpdateRemediationActionRequest,
  type Verification,
} from '@forgeflow/contracts';
import {
  environments,
  integrations,
  remediationActions,
  repositories,
  type DatabaseHandle,
  type DbExecutor,
  type RemediationActionRow,
} from '@forgeflow/database';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { DATABASE, TELEMETRY_ADDRESS_POLICY } from '../../common/constants/injection-tokens.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { ActionOutcomeStatus } from '../../common/types/remediation.types.js';
import { hostProblem, type AddressPolicy } from '../../common/utils/address-policy.util.js';
import { targetProblem } from '../../common/utils/organization-scope.util.js';
import { isUniqueViolation } from '../../common/utils/pg-error.util.js';
import { placeholdersOf } from '../../common/utils/remediation-plan.util.js';
import { AuditService } from '../audit/audit.service.js';
import { ActionWebhooksService } from './action-webhooks.service.js';

type Checked =
  | { ok: true; config: Record<string, unknown>; integrationId: string | null }
  | { ok: false; path: string; message: string };

/**
 * The actions an organization allows on its projects' environments (the allowlist, configured):
 * which action, carried out how (GitHub Actions workflow, action webhook, simulated) and how
 * recovery is verified. Everything they point to is checked to be the organization's and to fit
 * the project: a repository mapped to the project, a webhook, a Prometheus datasource.
 */
@Injectable()
export class RemediationActionsService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ActionWebhooksService) private readonly webhooks: ActionWebhooksService,
    @Inject(TELEMETRY_ADDRESS_POLICY) private readonly policy: AddressPolicy,
  ) {}

  /** The project's actions, by name; undefined when there is no such project. */
  async list(organizationId: string, projectId: string): Promise<RemediationAction[] | undefined> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      if (await targetProblem(tx, organizationId, projectId, null)) return undefined;
      const rows = await tx
        .select()
        .from(remediationActions)
        .where(
          and(
            eq(remediationActions.organizationId, organizationId),
            eq(remediationActions.projectId, projectId),
          ),
        )
        .orderBy(asc(remediationActions.name), asc(remediationActions.id));
      return this.views(tx, rows);
    });
  }

  async create(
    actor: AuditActor,
    organizationId: string,
    projectId: string,
    body: CreateRemediationActionRequest,
  ): Promise<ActionOutcomeStatus> {
    try {
      return await this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<ActionOutcomeStatus> => {
          const [environment] = await tx
            .select()
            .from(environments)
            .where(
              and(
                eq(environments.organizationId, organizationId),
                eq(environments.projectId, projectId),
                eq(environments.id, body.environmentId),
              ),
            );
          if (!environment) return { status: 'environment_not_found' };
          const checked = await this.check(
            tx,
            organizationId,
            projectId,
            body.type,
            body.adapter,
            body.config,
            body.verification,
          );
          if (!checked.ok)
            return { status: 'invalid', path: checked.path, message: checked.message };
          const [row] = await tx
            .insert(remediationActions)
            .values({
              organizationId,
              projectId,
              environmentId: environment.id,
              name: body.name,
              actionType: body.type,
              adapter: body.adapter,
              integrationId: checked.integrationId,
              config: checked.config,
              verification: body.verification,
              enabled: body.enabled,
              createdBy: actor.userId,
            })
            .returning();
          if (!row) throw new Error('Remediation action insert returned no row');
          await this.audit.record(tx, {
            organizationId,
            actor,
            action: 'remediation_action.created',
            target: { type: 'remediation_action', id: row.id },
            metadata: {
              name: row.name,
              type: row.actionType,
              adapter: row.adapter,
              environment: environment.name,
            },
          });
          const [action] = await this.views(tx, [row]);
          return { status: 'saved', action: action! };
        },
      );
    } catch (error) {
      if (isUniqueViolation(error, 'remediation_actions_environment_name_key')) {
        return { status: 'name_taken' };
      }
      throw error;
    }
  }

  async update(
    actor: AuditActor,
    organizationId: string,
    projectId: string,
    actionId: string,
    body: UpdateRemediationActionRequest,
  ): Promise<ActionOutcomeStatus> {
    try {
      return await this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<ActionOutcomeStatus> => {
          const row = await this.find(tx, organizationId, actionId, true);
          if (!row || row.projectId !== projectId) return { status: 'not_found' };
          const changes: Partial<typeof remediationActions.$inferInsert> = {};
          if (body.config !== undefined || body.verification !== undefined) {
            const checked = await this.check(
              tx,
              organizationId,
              projectId,
              row.actionType,
              row.adapter,
              body.config ?? row.config,
              body.verification ?? (row.verification as Verification),
            );
            if (!checked.ok) {
              return { status: 'invalid', path: checked.path, message: checked.message };
            }
            changes.config = checked.config;
            changes.integrationId = checked.integrationId;
            if (body.verification !== undefined) changes.verification = body.verification;
          }
          if (body.name !== undefined) changes.name = body.name;
          if (body.enabled !== undefined) changes.enabled = body.enabled;
          const [updated] = await tx
            .update(remediationActions)
            .set(changes)
            .where(eq(remediationActions.id, row.id))
            .returning();
          await this.audit.record(tx, {
            organizationId,
            actor,
            action: 'remediation_action.updated',
            target: { type: 'remediation_action', id: row.id },
            metadata: {
              name: updated!.name,
              changed: Object.keys(changes).filter((key) => key !== 'integrationId'),
              ...(body.enabled !== undefined && body.enabled !== row.enabled
                ? { enabled: body.enabled }
                : {}),
            },
          });
          const [action] = await this.views(tx, [updated!]);
          return { status: 'saved', action: action! };
        },
      );
    } catch (error) {
      if (isUniqueViolation(error, 'remediation_actions_environment_name_key')) {
        return { status: 'name_taken' };
      }
      throw error;
    }
  }

  /** Deletes an action. Proposals made with it keep what they were (and cannot run any more). */
  async remove(
    actor: AuditActor,
    organizationId: string,
    projectId: string,
    actionId: string,
  ): Promise<boolean> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const row = await this.find(tx, organizationId, actionId, true);
      if (!row || row.projectId !== projectId) return false;
      await tx.delete(remediationActions).where(eq(remediationActions.id, row.id));
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'remediation_action.deleted',
        target: { type: 'remediation_action', id: row.id },
        metadata: { name: row.name, type: row.actionType, adapter: row.adapter },
      });
      return true;
    });
  }

  async find(
    tx: DbExecutor,
    organizationId: string,
    actionId: string,
    lock = false,
  ): Promise<RemediationActionRow | undefined> {
    const query = tx
      .select()
      .from(remediationActions)
      .where(
        and(
          eq(remediationActions.organizationId, organizationId),
          eq(remediationActions.id, actionId),
        ),
      );
    const [row] = lock ? await query.for('update') : await query;
    return row;
  }

  /**
   * Checks an action's settings for its adapter and what they point to, within the project:
   * the repository (mapped to the project, through an active GitHub installation), the webhook,
   * the datasource of a Prometheus check, a public URL for an HTTP check, known placeholders.
   */
  async check(
    tx: DbExecutor,
    organizationId: string,
    projectId: string,
    type: ActionType,
    adapter: ActionAdapter,
    config: Record<string, unknown>,
    verification: Verification,
  ): Promise<Checked> {
    if (!ADAPTERS_FOR_ACTION[type].includes(adapter)) {
      return {
        ok: false,
        path: 'adapter',
        message: `${type} cannot be carried out by ${adapter}.`,
      };
    }
    const parsed = ACTION_CONFIG_SCHEMAS[adapter].safeParse(config);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return { ok: false, path: ['config', ...issue.path].join('.'), message: issue.message };
    }
    const settings = parsed.data as Record<string, unknown>;
    let integrationId: string | null = null;

    if (adapter === 'github_actions') {
      const github = parsed.data as { repositoryId: string; inputs: Record<string, string> };
      const [repository] = await tx
        .select({ repository: repositories, status: integrations.status })
        .from(repositories)
        .innerJoin(integrations, eq(integrations.id, repositories.integrationId))
        .where(
          and(
            eq(repositories.organizationId, organizationId),
            eq(repositories.id, github.repositoryId),
          ),
        );
      if (!repository || repository.repository.projectId !== projectId) {
        return {
          ok: false,
          path: 'config.repositoryId',
          message: 'Choose a repository of the GitHub installation that is mapped to this project.',
        };
      }
      if (repository.status !== 'active') {
        return {
          ok: false,
          path: 'config.repositoryId',
          message: 'The GitHub installation of this repository is suspended.',
        };
      }
      integrationId = repository.repository.integrationId;
      for (const [name, value] of Object.entries(github.inputs)) {
        const { used, unknown } = placeholdersOf(value);
        if (unknown.length > 0) {
          return {
            ok: false,
            path: `config.inputs.${name}`,
            message: `Unknown placeholder {{${unknown[0]}}}.`,
          };
        }
        const deployment = used.find((p) => DEPLOYMENT_PLACEHOLDERS.includes(p as never));
        if (deployment && type !== 'rollback_deployment') {
          return {
            ok: false,
            path: `config.inputs.${name}`,
            message: `{{${deployment}}} is only known for a rollback.`,
          };
        }
      }
    } else if (adapter === 'webhook') {
      const { webhookId } = parsed.data as { webhookId: string };
      const webhook = await this.webhooks.find(tx, organizationId, webhookId);
      if (!webhook) {
        return { ok: false, path: 'config.webhookId', message: 'No such action webhook.' };
      }
      integrationId = webhook.id;
    }

    if (verification.kind === 'http') {
      const problem = hostProblem(new URL(verification.url).hostname, this.policy);
      if (problem) {
        return { ok: false, path: 'verification.url', message: `The URL ${problem}.` };
      }
    } else if (verification.kind === 'prometheus') {
      const [datasource] = await tx
        .select({ id: integrations.id })
        .from(integrations)
        .where(
          and(
            eq(integrations.organizationId, organizationId),
            eq(integrations.id, verification.datasourceId),
            eq(integrations.kind, 'prometheus'),
          ),
        );
      if (!datasource) {
        return {
          ok: false,
          path: 'verification.datasourceId',
          message: 'Choose a Prometheus datasource of the organization.',
        };
      }
    }
    return { ok: true, config: settings, integrationId };
  }

  /** API views: the environment, and what each action goes through (repository, webhook). */
  async views(tx: DbExecutor, rows: RemediationActionRow[]): Promise<RemediationAction[]> {
    if (rows.length === 0) return [];
    const environmentRows = await tx
      .select({ id: environments.id, name: environments.name, protected: environments.protected })
      .from(environments)
      .where(inArray(environments.id, [...new Set(rows.map((r) => r.environmentId))]));
    const environmentOf = new Map(environmentRows.map((e) => [e.id, e]));
    const repositoryIds = rows
      .map((r) => (r.adapter === 'github_actions' ? r.config.repositoryId : undefined))
      .filter((id): id is string => typeof id === 'string');
    const repositoryRows =
      repositoryIds.length === 0
        ? []
        : await tx
            .select({ id: repositories.id, fullName: repositories.fullName })
            .from(repositories)
            .where(inArray(repositories.id, repositoryIds));
    const repositoryName = new Map(repositoryRows.map((r) => [r.id, r.fullName]));
    const webhookIds = rows
      .filter((r) => r.adapter === 'webhook' && r.integrationId)
      .map((r) => r.integrationId!);
    const webhookRows =
      webhookIds.length === 0
        ? []
        : await tx
            .select({ id: integrations.id, name: integrations.name })
            .from(integrations)
            .where(inArray(integrations.id, webhookIds));
    const webhookName = new Map(webhookRows.map((w) => [w.id, w.name]));
    return rows.map((row) => {
      const environment = environmentOf.get(row.environmentId);
      const via =
        row.adapter === 'github_actions'
          ? (repositoryName.get(String(row.config.repositoryId)) ?? null)
          : row.adapter === 'webhook' && row.integrationId
            ? (webhookName.get(row.integrationId) ?? null)
            : null;
      return {
        id: row.id,
        projectId: row.projectId,
        environment: {
          id: row.environmentId,
          name: environment?.name ?? '',
          protected: environment?.protected ?? false,
        },
        name: row.name,
        type: row.actionType,
        adapter: row.adapter,
        config: row.config,
        verification: row.verification as Verification,
        enabled: row.enabled,
        via,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  }
}
