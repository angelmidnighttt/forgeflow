import { Inject, Injectable } from '@nestjs/common';
import {
  DATASOURCE_KINDS,
  type CreateDatasourceRequest,
  type Datasource,
  type DatasourceAuth,
  type DatasourceKind,
  type DatasourceTestResult,
  type IntegrationSecret,
  type UpdateDatasourceRequest,
} from '@forgeflow/contracts';
import {
  integrations,
  type DatabaseHandle,
  type DbExecutor,
  type IntegrationRow,
} from '@forgeflow/database';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DATABASE, TELEMETRY_ADDRESS_POLICY } from '../../common/constants/injection-tokens.js';
import {
  DATASOURCE_PASSWORD_SECRET,
  DATASOURCE_TOKEN_SECRET,
} from '../../common/constants/telemetry.constants.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import type { DatasourceConfig, DatasourceConnection } from '../../common/types/telemetry.types.js';
import { hostProblem, type AddressPolicy } from '../../common/utils/address-policy.util.js';
import { isUniqueViolation } from '../../common/utils/pg-error.util.js';
import { AuditService } from '../audit/audit.service.js';
import { IntegrationSecretsService } from '../integrations/integration-secrets.service.js';
import { DatasourceClientService } from './datasource-client.service.js';

const KINDS: DatasourceKind[] = [...DATASOURCE_KINDS];

/** The config of a datasource as stored; read leniently (defaults for anything missing). */
const configSchema = z.object({
  url: z.string().catch(''),
  auth: z.enum(['none', 'basic', 'bearer']).catch('none'),
  username: z.string().nullable().catch(null),
  traceUrlTemplate: z.string().nullable().catch(null),
});

function readConfig(row: IntegrationRow): DatasourceConfig {
  return configSchema.parse({
    url: row.config.url,
    auth: row.config.auth,
    username: row.config.username ?? null,
    traceUrlTemplate: row.config.traceUrlTemplate ?? null,
  });
}

/** The secret holding the credential of `auth`, if it has one. */
function secretNameOf(auth: DatasourceAuth): string | undefined {
  if (auth === 'basic') return DATASOURCE_PASSWORD_SECRET;
  if (auth === 'bearer') return DATASOURCE_TOKEN_SECRET;
  return undefined;
}

export type DatasourceOutcome =
  | { status: 'saved'; datasource: Datasource }
  | { status: 'not_found' }
  /** A field the request cannot have like this: 400 with its path. */
  | { status: 'invalid'; path: string; message: string }
  /** Another integration of the organization (of any kind) already has the name, in any case. */
  | { status: 'name_taken' };

/** `work`, with the organization's unique integration name turned into an outcome. */
async function orNameTaken(work: Promise<DatasourceOutcome>): Promise<DatasourceOutcome> {
  try {
    return await work;
  } catch (error) {
    if (isUniqueViolation(error, 'integrations_organization_name_key')) {
      return { status: 'name_taken' };
    }
    throw error;
  }
}

/**
 * An organization's telemetry datasources: integrations of kind prometheus, loki or tempo, whose
 * config holds the URL and authentication, and whose password or token is an integration secret
 * (encrypted; never returned). ForgeFlow only reads from them, through DatasourceClientService.
 */
@Injectable()
export class DatasourcesService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(IntegrationSecretsService) private readonly secrets: IntegrationSecretsService,
    @Inject(DatasourceClientService) private readonly client: DatasourceClientService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(TELEMETRY_ADDRESS_POLICY) private readonly policy: AddressPolicy,
  ) {}

  async list(organizationId: string): Promise<Datasource[]> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select()
        .from(integrations)
        .where(
          and(eq(integrations.organizationId, organizationId), inArray(integrations.kind, KINDS)),
        )
        .orderBy(
          asc(integrations.kind),
          asc(sql`lower(${integrations.name})`),
          asc(integrations.id),
        );
      const secrets = await this.secrets.metadataOf(
        tx,
        rows.map((row) => row.id),
      );
      return rows.map((row) => toDatasource(row, secrets.get(row.id) ?? []));
    });
  }

  async get(organizationId: string, datasourceId: string): Promise<Datasource | undefined> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const row = await findRow(tx, organizationId, datasourceId);
      if (!row) return undefined;
      const secrets = await this.secrets.metadataOf(tx, [row.id]);
      return toDatasource(row, secrets.get(row.id) ?? []);
    });
  }

  async create(
    actor: AuditActor,
    organizationId: string,
    body: CreateDatasourceRequest,
  ): Promise<DatasourceOutcome> {
    const problem = this.urlProblem(body.url);
    if (problem) return { status: 'invalid', path: 'url', message: problem };
    const sent = { password: body.password !== undefined, token: body.token !== undefined };
    const invalid = credentialProblem(
      body.auth,
      { username: Boolean(body.username), ...sent },
      sent,
    );
    if (invalid) return invalid;
    if (body.traceUrlTemplate && body.kind !== 'tempo') {
      return {
        status: 'invalid',
        path: 'traceUrlTemplate',
        message: 'only a Tempo datasource has one',
      };
    }
    const config: DatasourceConfig = {
      url: body.url,
      auth: body.auth,
      username: body.auth === 'basic' ? (body.username ?? null) : null,
      traceUrlTemplate: body.traceUrlTemplate,
    };
    return orNameTaken(
      this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<DatasourceOutcome> => {
          const [row] = await tx
            .insert(integrations)
            .values({
              organizationId,
              kind: body.kind,
              name: body.name,
              config: { ...config },
              createdBy: actor.userId,
            })
            .returning();
          if (!row) throw new Error('Integration insert returned no row');
          const secretName = secretNameOf(body.auth);
          const value = body.auth === 'basic' ? body.password : body.token;
          const stored: IntegrationSecret[] = [];
          if (secretName && value !== undefined) {
            stored.push(
              await this.secrets.put(tx, {
                organizationId,
                integrationId: row.id,
                name: secretName,
                value,
                source: 'provided',
                createdBy: actor.userId,
              }),
            );
          }
          await this.audit.record(tx, {
            organizationId,
            actor,
            action: 'datasource.created',
            target: { type: 'integration', id: row.id },
            metadata: { datasource: row.name, kind: row.kind, url: body.url, auth: body.auth },
          });
          return { status: 'saved', datasource: toDatasource(row, stored) };
        },
      ),
    );
  }

  /**
   * Changes the fields given. A new password or token is stored as a new secret version; the
   * credential of an authentication no longer used is revoked.
   */
  async update(
    actor: AuditActor,
    organizationId: string,
    datasourceId: string,
    body: UpdateDatasourceRequest,
  ): Promise<DatasourceOutcome> {
    if (body.url !== undefined) {
      const problem = this.urlProblem(body.url);
      if (problem) return { status: 'invalid', path: 'url', message: problem };
    }
    return orNameTaken(
      this.database.withTenant(
        { organizationId, userId: actor.userId },
        async (tx): Promise<DatasourceOutcome> => {
          const row = await findRow(tx, organizationId, datasourceId, true);
          if (!row) return { status: 'not_found' };
          const current = readConfig(row);
          const auth = body.auth ?? current.auth;
          const next: DatasourceConfig = {
            url: body.url ?? current.url,
            auth,
            username: auth === 'basic' ? (body.username ?? current.username) : null,
            traceUrlTemplate:
              body.traceUrlTemplate !== undefined
                ? body.traceUrlTemplate
                : current.traceUrlTemplate,
          };
          if (next.traceUrlTemplate && row.kind !== 'tempo') {
            return {
              status: 'invalid',
              path: 'traceUrlTemplate',
              message: 'only a Tempo datasource has one',
            };
          }
          const stored = (await this.secrets.metadataOf(tx, [row.id])).get(row.id) ?? [];
          const hasActive = (name: string) =>
            stored.some((secret) => secret.name === name && secret.status === 'active');
          const sent = { password: body.password !== undefined, token: body.token !== undefined };
          const sameAuth = auth === current.auth;
          const invalid = credentialProblem(
            auth,
            {
              username: Boolean(next.username),
              password: sent.password || (sameAuth && hasActive(DATASOURCE_PASSWORD_SECRET)),
              token: sent.token || (sameAuth && hasActive(DATASOURCE_TOKEN_SECRET)),
            },
            sent,
          );
          if (invalid) return invalid;

          await tx
            .update(integrations)
            .set({
              config: { ...row.config, ...next },
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.status !== undefined ? { status: body.status } : {}),
            })
            .where(eq(integrations.id, row.id));
          const secretName = secretNameOf(auth);
          const value = auth === 'basic' ? body.password : body.token;
          if (secretName && value !== undefined) {
            await this.secrets.put(tx, {
              organizationId,
              integrationId: row.id,
              name: secretName,
              value,
              source: 'provided',
              createdBy: actor.userId,
            });
          }
          await this.secrets.revokeActive(
            tx,
            row.id,
            [DATASOURCE_PASSWORD_SECRET, DATASOURCE_TOKEN_SECRET].filter((n) => n !== secretName),
          );
          await this.audit.record(tx, {
            organizationId,
            actor,
            action: 'datasource.updated',
            target: { type: 'integration', id: row.id },
            metadata: {
              datasource: body.name ?? row.name,
              kind: row.kind,
              // Which fields changed; a credential's value never goes in the audit trail.
              changes: Object.keys(body).map((key) =>
                key === 'password' || key === 'token' ? 'credential' : key,
              ),
            },
          });
          const [updated] = await tx.select().from(integrations).where(eq(integrations.id, row.id));
          const secrets = await this.secrets.metadataOf(tx, [row.id]);
          return { status: 'saved', datasource: toDatasource(updated!, secrets.get(row.id) ?? []) };
        },
      ),
    );
  }

  /** Deletes a datasource, its secrets and the query templates that use it. */
  async remove(actor: AuditActor, organizationId: string, datasourceId: string): Promise<boolean> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const row = await findRow(tx, organizationId, datasourceId, true);
      if (!row) return false;
      await tx.delete(integrations).where(eq(integrations.id, row.id));
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'datasource.deleted',
        target: { type: 'integration', id: row.id },
        metadata: { datasource: row.name, kind: row.kind },
      });
      return true;
    });
  }

  /** Tries the datasource as saved. Undefined when there is no such datasource. */
  async test(
    organizationId: string,
    datasourceId: string,
  ): Promise<DatasourceTestResult | undefined> {
    const connection = await this.connection(organizationId, datasourceId);
    return connection && this.client.test(connection);
  }

  /** What querying the datasource needs, its credential in clear. Never send it to a browser. */
  async connection(
    organizationId: string,
    datasourceId: string,
  ): Promise<DatasourceConnection | undefined> {
    const row = await this.database.withTenant({ organizationId }, (tx) =>
      findRow(tx, organizationId, datasourceId),
    );
    if (!row) return undefined;
    const config = readConfig(row);
    const secretName = secretNameOf(config.auth);
    return {
      id: row.id,
      kind: row.kind as DatasourceKind,
      name: row.name,
      status: row.status,
      ...config,
      secret: secretName
        ? await this.secrets.reveal(organizationId, row.id, secretName)
        : undefined,
    };
  }

  private urlProblem(url: string): string | undefined {
    return hostProblem(new URL(url).hostname, this.policy);
  }
}

async function findRow(
  tx: DbExecutor,
  organizationId: string,
  datasourceId: string,
  lock = false,
): Promise<IntegrationRow | undefined> {
  const query = tx
    .select()
    .from(integrations)
    .where(
      and(
        eq(integrations.organizationId, organizationId),
        eq(integrations.id, datasourceId),
        inArray(integrations.kind, KINDS),
      ),
    );
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/**
 * What `auth` needs and has not got (`has`: given now or already stored), or a credential `sent`
 * that it does not use, as a field problem.
 */
function credentialProblem(
  auth: DatasourceAuth,
  has: { username: boolean; password: boolean; token: boolean },
  sent: { password: boolean; token: boolean },
): DatasourceOutcome | undefined {
  const invalid = (path: string, message: string): DatasourceOutcome => ({
    status: 'invalid',
    path,
    message,
  });
  if (auth === 'basic' && !has.username) {
    return invalid('username', 'basic authentication needs a user name');
  }
  if (auth === 'basic' && !has.password) {
    return invalid('password', 'basic authentication needs a password');
  }
  if (auth === 'bearer' && !has.token)
    return invalid('token', 'bearer authentication needs a token');
  if (auth !== 'basic' && sent.password) {
    return invalid('password', 'only basic authentication has a password');
  }
  if (auth !== 'bearer' && sent.token)
    return invalid('token', 'only bearer authentication has a token');
  return undefined;
}

function toDatasource(row: IntegrationRow, secrets: IntegrationSecret[]): Datasource {
  const config = readConfig(row);
  const secretName = secretNameOf(config.auth);
  return {
    id: row.id,
    kind: row.kind as DatasourceKind,
    name: row.name,
    url: config.url,
    auth: config.auth,
    username: config.username,
    hasSecret:
      secretName !== undefined &&
      secrets.some((secret) => secret.name === secretName && secret.status === 'active'),
    traceUrlTemplate: config.traceUrlTemplate,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}
