import { Inject, Injectable } from '@nestjs/common';
import type {
  CreateNotificationRuleRequest,
  NotificationRule,
  UpdateNotificationRuleRequest,
} from '@forgeflow/contracts';
import {
  environments,
  notificationRules,
  projects,
  users,
  type DatabaseHandle,
  type DbExecutor,
  type NotificationRuleRow,
} from '@forgeflow/database';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import type { NotificationRuleOutcome } from '../../common/types/alerting.types.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import { nonMembers, targetProblem } from '../../common/utils/organization-scope.util.js';
import { AuditService } from '../audit/audit.service.js';

/** Who is emailed about which incidents: scope (project, environment), minimum severity, people. */
@Injectable()
export class NotificationRulesService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(organizationId: string): Promise<NotificationRule[]> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select()
        .from(notificationRules)
        .where(eq(notificationRules.organizationId, organizationId))
        .orderBy(asc(notificationRules.createdAt), asc(notificationRules.id));
      return this.views(tx, rows);
    });
  }

  async create(
    actor: AuditActor,
    organizationId: string,
    body: CreateNotificationRuleRequest,
  ): Promise<NotificationRuleOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const recipients = [...new Set(body.recipientUserIds)];
      const problem = await this.problem(
        tx,
        organizationId,
        body.projectId,
        body.environmentId,
        recipients,
      );
      if (problem) return { status: problem };
      const [row] = await tx
        .insert(notificationRules)
        .values({
          organizationId,
          name: body.name,
          projectId: body.projectId,
          environmentId: body.environmentId,
          minSeverity: body.minSeverity,
          recipientUserIds: recipients,
          enabled: body.enabled,
          createdBy: actor.userId,
        })
        .returning();
      if (!row) throw new Error('Notification rule insert returned no row');
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'notification_rule.created',
        target: { type: 'notification_rule', id: row.id },
        metadata: describe(row),
      });
      const [rule] = await this.views(tx, [row]);
      return { status: 'saved' as const, rule: rule! };
    });
  }

  async update(
    actor: AuditActor,
    organizationId: string,
    ruleId: string,
    body: UpdateNotificationRuleRequest,
  ): Promise<NotificationRuleOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const [current] = await tx
        .select()
        .from(notificationRules)
        .where(
          and(
            eq(notificationRules.organizationId, organizationId),
            eq(notificationRules.id, ruleId),
          ),
        )
        .for('update');
      if (!current) return { status: 'not_found' as const };
      const projectId = body.projectId !== undefined ? body.projectId : current.projectId;
      // A rule moved to another project (or to all) cannot keep the old project's environment.
      const environmentId =
        body.environmentId !== undefined
          ? body.environmentId
          : projectId === current.projectId
            ? current.environmentId
            : null;
      const recipients = body.recipientUserIds
        ? [...new Set(body.recipientUserIds)]
        : current.recipientUserIds;
      const problem = await this.problem(
        tx,
        organizationId,
        projectId,
        environmentId,
        body.recipientUserIds ? recipients : [],
      );
      if (problem) return { status: problem };
      const [row] = await tx
        .update(notificationRules)
        .set({
          name: body.name ?? current.name,
          projectId,
          environmentId,
          minSeverity: body.minSeverity ?? current.minSeverity,
          recipientUserIds: recipients,
          enabled: body.enabled ?? current.enabled,
        })
        .where(eq(notificationRules.id, ruleId))
        .returning();
      if (!row) throw new Error('Notification rule update returned no row');
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'notification_rule.updated',
        target: { type: 'notification_rule', id: row.id },
        metadata: { ...describe(row), changed: Object.keys(body) },
      });
      const [rule] = await this.views(tx, [row]);
      return { status: 'saved' as const, rule: rule! };
    });
  }

  async remove(actor: AuditActor, organizationId: string, ruleId: string): Promise<boolean> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const [row] = await tx
        .delete(notificationRules)
        .where(
          and(
            eq(notificationRules.organizationId, organizationId),
            eq(notificationRules.id, ruleId),
          ),
        )
        .returning();
      if (!row) return false;
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'notification_rule.deleted',
        target: { type: 'notification_rule', id: row.id },
        metadata: describe(row),
      });
      return true;
    });
  }

  private async problem(
    tx: DbExecutor,
    organizationId: string,
    projectId: string | null,
    environmentId: string | null,
    recipients: string[],
  ): Promise<'project_not_found' | 'environment_not_found' | 'not_member' | null> {
    const target = await targetProblem(tx, organizationId, projectId, environmentId);
    if (target) return target;
    return (await nonMembers(tx, organizationId, recipients)).length > 0 ? 'not_member' : null;
  }

  private async views(tx: DbExecutor, rows: NotificationRuleRow[]): Promise<NotificationRule[]> {
    if (rows.length === 0) return [];
    const projectIds = [...new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : [])))];
    const environmentIds = [
      ...new Set(rows.flatMap((r) => (r.environmentId ? [r.environmentId] : []))),
    ];
    const userIds = [...new Set(rows.flatMap((r) => r.recipientUserIds))];
    const projectNames = new Map(
      projectIds.length === 0
        ? []
        : (
            await tx
              .select({ id: projects.id, name: projects.name })
              .from(projects)
              .where(inArray(projects.id, projectIds))
          ).map((p) => [p.id, p.name]),
    );
    const environmentNames = new Map(
      environmentIds.length === 0
        ? []
        : (
            await tx
              .select({ id: environments.id, name: environments.name })
              .from(environments)
              .where(inArray(environments.id, environmentIds))
          ).map((e) => [e.id, e.name]),
    );
    const people = new Map(
      userIds.length === 0
        ? []
        : (
            await tx
              .select({ id: users.id, name: users.name, email: users.email })
              .from(users)
              .where(inArray(users.id, userIds))
          ).map((u) => [u.id, u]),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      project: r.projectId ? { id: r.projectId, name: projectNames.get(r.projectId) ?? '' } : null,
      environment: r.environmentId
        ? { id: r.environmentId, name: environmentNames.get(r.environmentId) ?? '' }
        : null,
      minSeverity: r.minSeverity,
      recipients: r.recipientUserIds.flatMap((id) => {
        const person = people.get(id);
        return person ? [person] : [];
      }),
      enabled: r.enabled,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}

function describe(row: NotificationRuleRow): Record<string, unknown> {
  return {
    rule: row.name,
    projectId: row.projectId,
    environmentId: row.environmentId,
    minSeverity: row.minSeverity,
    recipients: row.recipientUserIds.length,
    enabled: row.enabled,
  };
}
