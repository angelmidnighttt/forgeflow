import { environments, memberships, projects, type DbExecutor } from '@forgeflow/database';
import { and, eq, inArray } from 'drizzle-orm';

/**
 * Whether a project (and optionally one of its environments) given in a request belongs to the
 * organization; run in its tenant context. An environment needs its project.
 */
export async function targetProblem(
  tx: DbExecutor,
  organizationId: string,
  projectId: string | null,
  environmentId: string | null,
): Promise<'project_not_found' | 'environment_not_found' | null> {
  if (projectId === null) return environmentId === null ? null : 'environment_not_found';
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.organizationId, organizationId), eq(projects.id, projectId)));
  if (!project) return 'project_not_found';
  if (environmentId === null) return null;
  const [environment] = await tx
    .select({ id: environments.id })
    .from(environments)
    .where(and(eq(environments.projectId, projectId), eq(environments.id, environmentId)));
  return environment ? null : 'environment_not_found';
}

/** Those of `userIds` who are not members of the organization. */
export async function nonMembers(
  tx: DbExecutor,
  organizationId: string,
  userIds: readonly string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await tx
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(
      and(
        eq(memberships.organizationId, organizationId),
        inArray(memberships.userId, [...userIds]),
      ),
    );
  const members = new Set(rows.map((r) => r.userId));
  return userIds.filter((id) => !members.has(id));
}
