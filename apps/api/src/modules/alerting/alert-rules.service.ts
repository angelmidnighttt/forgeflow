import { Inject, Injectable } from '@nestjs/common';
import type {
  AlertRule,
  CreateAlertRuleRequest,
  UpdateAlertRuleRequest,
} from '@forgeflow/contracts';
import {
  alertRules,
  environments,
  projects,
  type AlertRuleRow,
  type DatabaseHandle,
  type DbExecutor,
} from '@forgeflow/database';
import { asc, eq, inArray } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import type { AlertRuleOutcome } from '../../common/types/alerting.types.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import { targetProblem } from '../../common/utils/organization-scope.util.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * The label rules that map alerts to projects: tried in `position` order, the first whose every
 * matcher equals the alert's label wins. A change applies to alerts received from then on.
 */
@Injectable()
export class AlertRulesService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(organizationId: string): Promise<AlertRule[]> {
    return this.database.withTenant({ organizationId }, async (tx) =>
      this.views(tx, await this.ordered(tx, organizationId)),
    );
  }

  async create(
    actor: AuditActor,
    organizationId: string,
    body: CreateAlertRuleRequest,
  ): Promise<AlertRuleOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const problem = await targetProblem(tx, organizationId, body.projectId, body.environmentId);
      if (problem) return { status: problem };
      const existing = await this.ordered(tx, organizationId, true);
      const [row] = await tx
        .insert(alertRules)
        .values({
          organizationId,
          name: body.name,
          matchers: body.matchers,
          projectId: body.projectId,
          environmentId: body.environmentId,
          position: existing.length,
          createdBy: actor.userId,
        })
        .returning();
      if (!row) throw new Error('Alert rule insert returned no row');
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'alert_rule.created',
        target: { type: 'alert_rule', id: row.id },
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
    body: UpdateAlertRuleRequest,
  ): Promise<AlertRuleOutcome> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const rules = await this.ordered(tx, organizationId, true);
      const current = rules.find((r) => r.id === ruleId);
      if (!current) return { status: 'not_found' as const };
      const projectId = body.projectId ?? current.projectId;
      // Moved to another project, it cannot keep the old project's environment.
      const environmentId =
        body.environmentId !== undefined
          ? body.environmentId
          : projectId === current.projectId
            ? current.environmentId
            : null;
      const problem = await targetProblem(tx, organizationId, projectId, environmentId);
      if (problem) return { status: problem };

      const [row] = await tx
        .update(alertRules)
        .set({
          name: body.name ?? current.name,
          matchers: body.matchers ?? current.matchers,
          projectId,
          environmentId,
        })
        .where(eq(alertRules.id, ruleId))
        .returning();
      if (!row) throw new Error('Alert rule update returned no row');
      let saved = row;
      if (body.position !== undefined) {
        const others = rules.filter((r) => r.id !== ruleId);
        others.splice(Math.min(body.position, others.length), 0, row);
        for (const [position, rule] of others.entries()) {
          if (rule.position === position && rule.id !== ruleId) continue;
          const [moved] = await tx
            .update(alertRules)
            .set({ position })
            .where(eq(alertRules.id, rule.id))
            .returning();
          if (moved?.id === ruleId) saved = moved;
        }
      }
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'alert_rule.updated',
        target: { type: 'alert_rule', id: row.id },
        metadata: { ...describe(saved), changed: Object.keys(body) },
      });
      const [rule] = await this.views(tx, [saved]);
      return { status: 'saved' as const, rule: rule! };
    });
  }

  async remove(actor: AuditActor, organizationId: string, ruleId: string): Promise<boolean> {
    return this.database.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
      const rules = await this.ordered(tx, organizationId, true);
      const current = rules.find((r) => r.id === ruleId);
      if (!current) return false;
      await tx.delete(alertRules).where(eq(alertRules.id, ruleId));
      // Close the gap, so positions stay 0…n-1.
      for (const [position, rule] of rules.filter((r) => r.id !== ruleId).entries()) {
        if (rule.position !== position) {
          await tx.update(alertRules).set({ position }).where(eq(alertRules.id, rule.id));
        }
      }
      await this.audit.record(tx, {
        organizationId,
        actor,
        action: 'alert_rule.deleted',
        target: { type: 'alert_rule', id: ruleId },
        metadata: describe(current),
      });
      return true;
    });
  }

  /** The organization's rules in matching order; `lock` serializes changes to the order. */
  private async ordered(
    tx: DbExecutor,
    organizationId: string,
    lock = false,
  ): Promise<AlertRuleRow[]> {
    const query = tx
      .select()
      .from(alertRules)
      .where(eq(alertRules.organizationId, organizationId))
      .orderBy(asc(alertRules.position), asc(alertRules.createdAt), asc(alertRules.id));
    return lock ? query.for('update') : query;
  }

  private async views(tx: DbExecutor, rows: AlertRuleRow[]): Promise<AlertRule[]> {
    if (rows.length === 0) return [];
    const projectNames = new Map(
      (
        await tx
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(inArray(projects.id, [...new Set(rows.map((r) => r.projectId))]))
      ).map((p) => [p.id, p.name]),
    );
    const environmentIds = [
      ...new Set(rows.flatMap((r) => (r.environmentId ? [r.environmentId] : []))),
    ];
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
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      matchers: r.matchers,
      project: { id: r.projectId, name: projectNames.get(r.projectId) ?? '' },
      environment: r.environmentId
        ? { id: r.environmentId, name: environmentNames.get(r.environmentId) ?? '' }
        : null,
      position: r.position,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}

function describe(row: AlertRuleRow): Record<string, unknown> {
  return {
    rule: row.name,
    matchers: row.matchers,
    projectId: row.projectId,
    environmentId: row.environmentId,
    position: row.position,
  };
}
