import { Inject, Injectable } from '@nestjs/common';
import {
  DATASOURCE_FOR_TEMPLATE,
  TEMPLATE_PLACEHOLDER,
  type CreateQueryTemplateRequest,
  type DatasourceKind,
  type QueryTemplate,
  type TemplateKind,
  type UpdateQueryTemplateRequest,
} from '@forgeflow/contracts';
import {
  integrations,
  projects,
  queryTemplates,
  type DatabaseHandle,
  type DbExecutor,
  type QueryTemplateRow,
} from '@forgeflow/database';
import { and, asc, count, eq, inArray, max } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import { MAX_TEMPLATES_PER_PROJECT } from '../../common/constants/telemetry.constants.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import { AuditService } from '../audit/audit.service.js';

export type QueryTemplateOutcome =
  | { status: 'saved'; template: QueryTemplate }
  | { status: 'project_not_found' | 'not_found' | 'too_many' }
  | { status: 'invalid'; path: string; message: string };

/** `{{ anything }}`: every placeholder-looking part of a query, known or not. */
const ANY_PLACEHOLDER = /\{\{[^{}]*\}\}/g;

/** A placeholder the template language does not have (a typo would reach the backend as is). */
function unknownPlaceholder(query: string): string | undefined {
  const known = new RegExp(`^${TEMPLATE_PLACEHOLDER.source}$`);
  return query.match(ANY_PLACEHOLDER)?.find((part) => !known.test(part));
}

/**
 * The queries a project runs against the organization's datasources when one of its incidents is
 * investigated (PromQL, LogQL, TraceQL with placeholders), in `position` order.
 */
@Injectable()
export class QueryTemplatesService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(organizationId: string, projectId: string): Promise<QueryTemplate[] | undefined> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      if (!(await projectExists(tx, organizationId, projectId))) return undefined;
      return this.views(tx, await rowsOf(tx, organizationId, projectId));
    });
  }

  async create(
    actor: AuditActor,
    organizationId: string,
    projectId: string,
    body: CreateQueryTemplateRequest,
  ): Promise<QueryTemplateOutcome> {
    const unknown = unknownPlaceholder(body.query);
    if (unknown) return unknownPlaceholderProblem(unknown);
    return this.database.withTenant(
      { organizationId, userId: actor.userId },
      async (tx): Promise<QueryTemplateOutcome> => {
        // Locks the project row: two creations at once cannot both pass the limit.
        const [project] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.organizationId, organizationId), eq(projects.id, projectId)))
          .for('update');
        if (!project) return { status: 'project_not_found' };
        const datasource = await datasourceFor(tx, organizationId, body.datasourceId, body.kind);
        if (typeof datasource === 'string') return datasourceProblem(datasource, body.kind);
        const [stats] = await tx
          .select({ n: count(), last: max(queryTemplates.position) })
          .from(queryTemplates)
          .where(eq(queryTemplates.projectId, projectId));
        if ((stats?.n ?? 0) >= MAX_TEMPLATES_PER_PROJECT) return { status: 'too_many' };

        const [row] = await tx
          .insert(queryTemplates)
          .values({
            organizationId,
            projectId,
            integrationId: datasource.id,
            kind: body.kind,
            name: body.name,
            query: body.query,
            position: (stats?.last ?? -1) + 1,
            createdBy: actor.userId,
          })
          .returning();
        if (!row) throw new Error('Query template insert returned no row');
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'query_template.created',
          target: { type: 'query_template', id: row.id },
          metadata: { template: row.name, kind: row.kind, projectId, datasource: datasource.name },
        });
        const [template] = await this.views(tx, [row]);
        return { status: 'saved', template: template! };
      },
    );
  }

  async update(
    actor: AuditActor,
    organizationId: string,
    projectId: string,
    templateId: string,
    body: UpdateQueryTemplateRequest,
  ): Promise<QueryTemplateOutcome> {
    if (body.query !== undefined) {
      const unknown = unknownPlaceholder(body.query);
      if (unknown) return unknownPlaceholderProblem(unknown);
    }
    return this.database.withTenant(
      { organizationId, userId: actor.userId },
      async (tx): Promise<QueryTemplateOutcome> => {
        const row = await findRow(tx, organizationId, projectId, templateId);
        if (!row) return { status: 'not_found' };
        let integrationId = row.integrationId;
        if (body.datasourceId !== undefined) {
          const datasource = await datasourceFor(tx, organizationId, body.datasourceId, row.kind);
          if (typeof datasource === 'string') return datasourceProblem(datasource, row.kind);
          integrationId = datasource.id;
        }
        const [updated] = await tx
          .update(queryTemplates)
          .set({
            integrationId,
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.query !== undefined ? { query: body.query } : {}),
            ...(body.position !== undefined ? { position: body.position } : {}),
          })
          .where(eq(queryTemplates.id, row.id))
          .returning();
        await this.audit.record(tx, {
          organizationId,
          actor,
          action: 'query_template.updated',
          target: { type: 'query_template', id: row.id },
          metadata: {
            template: updated!.name,
            kind: row.kind,
            projectId,
            changes: Object.keys(body),
          },
        });
        const [template] = await this.views(tx, [updated!]);
        return { status: 'saved', template: template! };
      },
    );
  }

  async remove(
    actor: AuditActor,
    organizationId: string,
    projectId: string,
    templateId: string,
  ): Promise<boolean> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const row = await findRow(tx, organizationId, projectId, templateId);
      if (!row) return false;
      await tx.delete(queryTemplates).where(eq(queryTemplates.id, row.id));
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'query_template.deleted',
        target: { type: 'query_template', id: row.id },
        metadata: { template: row.name, kind: row.kind, projectId },
      });
      return true;
    });
  }

  private async views(tx: DbExecutor, rows: QueryTemplateRow[]): Promise<QueryTemplate[]> {
    if (rows.length === 0) return [];
    const sources = await tx
      .select({ id: integrations.id, name: integrations.name, kind: integrations.kind })
      .from(integrations)
      .where(
        inArray(
          integrations.id,
          rows.map((row) => row.integrationId),
        ),
      );
    const byId = new Map(sources.map((source) => [source.id, source]));
    return rows.map((row) => {
      const source = byId.get(row.integrationId);
      return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        query: row.query,
        datasource: {
          id: row.integrationId,
          name: source?.name ?? '',
          kind: (source?.kind ?? DATASOURCE_FOR_TEMPLATE[row.kind]) as DatasourceKind,
        },
        position: row.position,
        createdAt: row.createdAt.toISOString(),
      };
    });
  }
}

/** A project's templates in the order they run. */
export async function rowsOf(
  tx: DbExecutor,
  organizationId: string,
  projectId: string,
): Promise<QueryTemplateRow[]> {
  return tx
    .select()
    .from(queryTemplates)
    .where(
      and(
        eq(queryTemplates.organizationId, organizationId),
        eq(queryTemplates.projectId, projectId),
      ),
    )
    .orderBy(asc(queryTemplates.position), asc(queryTemplates.createdAt), asc(queryTemplates.id));
}

async function projectExists(
  tx: DbExecutor,
  organizationId: string,
  projectId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.organizationId, organizationId), eq(projects.id, projectId)));
  return row !== undefined;
}

async function findRow(
  tx: DbExecutor,
  organizationId: string,
  projectId: string,
  templateId: string,
): Promise<QueryTemplateRow | undefined> {
  const [row] = await tx
    .select()
    .from(queryTemplates)
    .where(
      and(
        eq(queryTemplates.organizationId, organizationId),
        eq(queryTemplates.projectId, projectId),
        eq(queryTemplates.id, templateId),
      ),
    )
    .for('update');
  return row;
}

/** The datasource a template of `kind` may use, or why not. */
async function datasourceFor(
  tx: DbExecutor,
  organizationId: string,
  datasourceId: string,
  kind: TemplateKind,
): Promise<{ id: string; name: string } | 'not_found' | 'wrong_kind'> {
  const [row] = await tx
    .select({ id: integrations.id, name: integrations.name, kind: integrations.kind })
    .from(integrations)
    .where(and(eq(integrations.organizationId, organizationId), eq(integrations.id, datasourceId)));
  if (!row) return 'not_found';
  return row.kind === DATASOURCE_FOR_TEMPLATE[kind] ? row : 'wrong_kind';
}

function datasourceProblem(problem: 'not_found' | 'wrong_kind', kind: TemplateKind) {
  return {
    status: 'invalid' as const,
    path: 'datasourceId',
    message:
      problem === 'not_found'
        ? 'No such datasource in this organization.'
        : `A ${kind} template needs a ${DATASOURCE_FOR_TEMPLATE[kind]} datasource.`,
  };
}

function unknownPlaceholderProblem(placeholder: string) {
  return {
    status: 'invalid' as const,
    path: 'query',
    message: `Unknown placeholder ${placeholder}: use {{project}}, {{environment}}, {{alertname}} or {{label.<name>}}.`,
  };
}
