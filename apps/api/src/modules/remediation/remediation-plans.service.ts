import { Inject, Injectable } from '@nestjs/common';
import {
  ACTION_PARAMETER_SCHEMAS,
  can,
  type ActionRequest,
  type GithubActionsConfig,
  type OrganizationRole,
  type PolicyCheck,
  type PolicyProblem,
  type RemediationPlan,
  type RollbackTarget,
  type SimulatedActionConfig,
  type Verification,
  type WebhookActionConfig,
} from '@forgeflow/contracts';
import {
  alerts,
  approvalVotes,
  deployments,
  environments,
  incidentAlerts,
  integrations,
  integrationSecrets,
  memberships,
  projects,
  repositories,
  type ApprovalRequestRow,
  type DbExecutor,
  type EnvironmentRow,
  type IncidentRow,
  type RecommendationRow,
  type RemediationActionRow,
} from '@forgeflow/database';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { API_ENV } from '../../common/constants/injection-tokens.js';
import {
  ACTION_WEBHOOK_SECRET,
  WEBHOOK_EVENT,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from '../../common/constants/remediation.constants.js';
import type { ApprovalPolicy, CountedVote } from '../../common/types/remediation.types.js';
import { fillTemplate } from '../../common/utils/query-template.util.js';
import {
  approvalPolicyOf,
  countValidApprovals,
  fillPlaceholders,
  planHash,
  recommendationTitleOf,
  targetLabelOf,
} from '../../common/utils/remediation-plan.util.js';
import type { ApiEnv } from '../../config/env.js';
import { AutomationSettingsService } from './automation-settings.service.js';
import { RemediationActionsService } from './remediation-actions.service.js';

/** What a plan is made from. */
export interface PlanInput {
  organizationId: string;
  action: RemediationActionRow;
  incident: IncidentRow;
  environment: EnvironmentRow;
  parameters: Record<string, unknown>;
  /** Null for a preview: the key and id are made when it is proposed. */
  recommendationId: string | null;
}

export type PlanResult =
  { ok: true; plan: RemediationPlan; title: string } | { ok: false; path: string; message: string };

/** Shown in a preview where the proposal's own values go. */
const ASSIGNED_WHEN_PROPOSED = '(assigned when proposed)';
/** Shown in a plan where the values computed at sending go. */
const AT_SENDING = '<unix time when sent>';

/**
 * Plans (the dry-run: exactly what will be sent) and the policy checks around them: when a
 * remediation is previewed or proposed, and again right before it executes, when the approval is
 * held up against everything as it is then (spec 9.2: an approval is not a permanent token).
 */
@Injectable()
export class RemediationPlansService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AutomationSettingsService) private readonly settings: AutomationSettingsService,
    @Inject(RemediationActionsService) private readonly actions: RemediationActionsService,
  ) {}

  /** The idempotency key of a recommendation's execution: its run id and the step's key. */
  static idempotencyKeyOf(recommendationId: string): string {
    return `remediation:${recommendationId}:execute`;
  }

  /** The plan of an action for an incident, with the parameters given (checked here). */
  async buildPlan(tx: DbExecutor, input: PlanInput): Promise<PlanResult> {
    const { action, incident, environment, organizationId } = input;
    const parsed = ACTION_PARAMETER_SCHEMAS[action.actionType].safeParse(input.parameters);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return { ok: false, path: ['parameters', ...issue.path].join('.'), message: issue.message };
    }

    let target: RollbackTarget | null = null;
    if (action.actionType === 'rollback_deployment') {
      const { deploymentId } = parsed.data as { deploymentId: string };
      const [deployment] = await tx
        .select()
        .from(deployments)
        .where(
          and(eq(deployments.organizationId, organizationId), eq(deployments.id, deploymentId)),
        );
      if (
        !deployment ||
        deployment.projectId !== action.projectId ||
        deployment.environmentId !== action.environmentId ||
        deployment.kind !== 'deployment'
      ) {
        return {
          ok: false,
          path: 'parameters.deploymentId',
          message: `Choose a deployment of ${environment.name} to go back to.`,
        };
      }
      if (deployment.status !== 'success' && deployment.status !== 'inactive') {
        return {
          ok: false,
          path: 'parameters.deploymentId',
          message: 'Only a deployment that succeeded can be gone back to.',
        };
      }
      target = {
        deploymentId: deployment.id,
        version: deployment.version,
        sha: deployment.sha,
        ref: deployment.ref,
        deployedAt: deployment.createdAt.toISOString(),
      };
    }

    const idempotencyKey = input.recommendationId
      ? RemediationPlansService.idempotencyKeyOf(input.recommendationId)
      : ASSIGNED_WHEN_PROPOSED;
    const values = {
      version: target?.version ?? null,
      sha: target?.sha ?? null,
      ref: target?.ref ?? null,
      deployment_id: target?.deploymentId ?? null,
      environment: environment.name,
      incident_id: incident.id,
      recommendation_id: input.recommendationId ?? ASSIGNED_WHEN_PROPOSED,
      idempotency_key: idempotencyKey,
    };

    const [project] = await tx
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(eq(projects.id, action.projectId));

    let request: ActionRequest;
    switch (action.adapter) {
      case 'github_actions': {
        const config = action.config as unknown as GithubActionsConfig;
        const [repository] = await tx
          .select({ fullName: repositories.fullName })
          .from(repositories)
          .where(eq(repositories.id, config.repositoryId));
        if (!repository) {
          return { ok: false, path: 'action', message: 'The action’s repository is gone.' };
        }
        const inputs = Object.fromEntries(
          Object.entries(config.inputs).map(([name, value]) => [
            name,
            fillPlaceholders(value, values),
          ]),
        );
        const workflowPath = `/repos/${repository.fullName}/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`;
        request = {
          kind: 'github_dispatch',
          method: 'POST',
          url: new URL(workflowPath, this.env.GITHUB_API_URL).toString(),
          repository: repository.fullName,
          workflow: config.workflow,
          ref: config.ref,
          inputs,
          body: { ref: config.ref, inputs, return_run_details: true },
          deduplicated: Object.values(config.inputs).some((v) => v.includes('{{idempotency_key}}')),
          timeoutMinutes: config.timeoutMinutes,
        };
        break;
      }
      case 'webhook': {
        const config = action.config as unknown as WebhookActionConfig;
        const [webhook] = await tx
          .select({ config: integrations.config })
          .from(integrations)
          .where(eq(integrations.id, config.webhookId));
        if (!webhook || typeof webhook.config.url !== 'string') {
          return { ok: false, path: 'action', message: 'The action’s webhook is gone.' };
        }
        request = {
          kind: 'webhook',
          method: 'POST',
          url: webhook.config.url,
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
            [WEBHOOK_EVENT_HEADER]: WEBHOOK_EVENT,
            [WEBHOOK_TIMESTAMP_HEADER]: AT_SENDING,
            [WEBHOOK_SIGNATURE_HEADER]: 'sha256=<HMAC-SHA256 of "<timestamp>.<body>">',
          },
          body: {
            event: WEBHOOK_EVENT,
            idempotencyKey,
            action: { type: action.actionType, name: action.name },
            organizationId,
            recommendationId: values.recommendation_id,
            incident: { id: incident.id, title: incident.title, severity: incident.severity },
            project: { id: action.projectId, name: project?.name ?? '' },
            environment: { id: environment.id, name: environment.name },
            target,
            payload: config.payload,
          },
          timeoutSeconds: config.timeoutSeconds,
        };
        break;
      }
      case 'simulated': {
        const config = action.config as unknown as SimulatedActionConfig;
        request = {
          kind: 'simulated',
          outcome: config.outcome,
          durationSeconds: config.durationSeconds,
        };
        break;
      }
    }

    let verification = action.verification as Verification;
    if (verification.kind === 'prometheus') {
      const filled = fillTemplate(verification.query, {
        ...(await alertContext(tx, incident)),
        project: project?.name ?? '',
        environment: environment.name,
      });
      if (!filled.ok) {
        return {
          ok: false,
          path: 'verification.query',
          message: `The health check query needs ${filled.missing.map((m) => `{{${m}}}`).join(', ')}, which this incident does not have.`,
        };
      }
      verification = { ...verification, query: filled.query };
    }

    return {
      ok: true,
      plan: {
        actionType: action.actionType,
        adapter: action.adapter,
        idempotencyKey,
        target,
        request,
        verification,
      },
      title: recommendationTitleOf({
        actionType: action.actionType,
        actionName: action.name,
        environmentName: environment.name,
        version: target ? targetLabelOf(target) : null,
      }),
    };
  }

  /** What approving takes for the environment, and what stops a remediation of it now. */
  async policyCheck(
    tx: DbExecutor,
    organizationId: string,
    environment: EnvironmentRow,
    problems: PolicyProblem[],
  ): Promise<PolicyCheck> {
    const policy = approvalPolicyOf(
      await this.settings.policySettings(tx, organizationId),
      environment.protected,
    );
    const killSwitch = await this.settings.killSwitchProblem(tx, organizationId);
    return { ...policy, problems: [...(killSwitch ? [killSwitch] : []), ...problems] };
  }

  /** The approval policy of an environment now. */
  async approvalPolicy(
    tx: DbExecutor,
    organizationId: string,
    environment: EnvironmentRow,
  ): Promise<ApprovalPolicy> {
    return approvalPolicyOf(
      await this.settings.policySettings(tx, organizationId),
      environment.protected,
    );
  }

  /**
   * What would stop the action going through now (besides the kill switches): turned off, its
   * integration unusable, a webhook without a signing secret.
   */
  async actionProblems(
    tx: DbExecutor,
    organizationId: string,
    action: RemediationActionRow,
  ): Promise<PolicyProblem[]> {
    const problems: PolicyProblem[] = [];
    if (!action.enabled) {
      problems.push({
        code: 'action_disabled',
        message: `The action “${action.name}” is turned off.`,
      });
    }
    const checked = await this.actions.check(
      tx,
      organizationId,
      action.projectId,
      action.actionType,
      action.adapter,
      action.config,
      action.verification as Verification,
    );
    if (!checked.ok) {
      problems.push({ code: 'integration_unavailable', message: checked.message });
    }
    if (action.adapter === 'webhook' && action.integrationId) {
      const [webhook] = await tx
        .select({ status: integrations.status })
        .from(integrations)
        .where(eq(integrations.id, action.integrationId));
      if (webhook?.status === 'disabled') {
        problems.push({
          code: 'integration_unavailable',
          message: 'The action’s webhook is turned off.',
        });
      }
      const [secret] = await tx
        .select({ id: integrationSecrets.id })
        .from(integrationSecrets)
        .where(
          and(
            eq(integrationSecrets.integrationId, action.integrationId),
            eq(integrationSecrets.name, ACTION_WEBHOOK_SECRET),
            isNull(integrationSecrets.revokedAt),
          ),
        );
      if (!secret) {
        problems.push({
          code: 'secret_missing',
          message: 'The webhook’s signing secret is revoked: rotate it on the Integrations page.',
        });
      }
    }
    return problems;
  }

  /**
   * Whether the action, built again now, still makes the plan that was proposed (and approved):
   * edited since, or its target gone, it would not do what the approvers saw. Null when it would.
   */
  async planProblem(
    tx: DbExecutor,
    recommendation: RecommendationRow,
    action: RemediationActionRow,
    environment: EnvironmentRow,
    incident: IncidentRow,
  ): Promise<PolicyProblem | null> {
    const rebuilt = await this.buildPlan(tx, {
      organizationId: recommendation.organizationId,
      action,
      incident,
      environment,
      parameters: recommendation.parameters,
      recommendationId: recommendation.id,
    });
    if (!rebuilt.ok) return { code: 'target_invalid', message: rebuilt.message };
    if (planHash(rebuilt.plan) !== recommendation.planHash) {
      return {
        code: 'action_changed',
        message:
          'The action or what it targets changed after it was proposed, so it would no longer do what the plan shows. Propose it again.',
      };
    }
    return null;
  }

  /**
   * Everything checked again right before executing an approved recommendation: kill switches,
   * the incident, the action as it is now (same plan as approved?), its integration, and the
   * people: the proposer still allowed to propose, enough approvals from people still allowed to
   * approve under the policy as it is now. Empty: it may run.
   */
  async revalidate(
    tx: DbExecutor,
    recommendation: RecommendationRow,
    approval: ApprovalRequestRow,
    incident: IncidentRow,
  ): Promise<PolicyProblem[]> {
    const organizationId = recommendation.organizationId;
    const killSwitch = await this.settings.killSwitchProblem(tx, organizationId);
    if (killSwitch) return [killSwitch];
    if (incident.status === 'resolved') {
      return [{ code: 'incident_resolved', message: 'The incident was resolved meanwhile.' }];
    }
    const action = recommendation.actionId
      ? await this.actions.find(tx, organizationId, recommendation.actionId)
      : undefined;
    if (!action) {
      return [{ code: 'action_missing', message: 'The action was deleted after approval.' }];
    }
    const [environment] = await tx
      .select()
      .from(environments)
      .where(eq(environments.id, recommendation.environmentId));
    if (!environment || action.environmentId !== environment.id) {
      return [
        { code: 'target_invalid', message: 'The action no longer targets this environment.' },
      ];
    }
    const problems = await this.actionProblems(tx, organizationId, action);
    if (problems.length > 0) return problems;
    const changed = await this.planProblem(tx, recommendation, action, environment, incident);
    if (changed) return [changed];

    const memberRows = await tx
      .select({ userId: memberships.userId, role: memberships.role })
      .from(memberships)
      .where(eq(memberships.organizationId, organizationId));
    const roleOf = new Map(memberRows.map((m) => [m.userId, m.role as OrganizationRole]));
    const proposerRole = recommendation.requestedBy
      ? roleOf.get(recommendation.requestedBy)
      : undefined;
    if (
      recommendation.source === 'manual' &&
      (!proposerRole || !can(proposerRole, 'remediation.propose'))
    ) {
      return [
        {
          code: 'permission_revoked',
          message: 'The person who proposed it is no longer allowed to propose remediations.',
        },
      ];
    }
    const votes = await tx
      .select({ userId: approvalVotes.userId, decision: approvalVotes.decision })
      .from(approvalVotes)
      .where(eq(approvalVotes.approvalRequestId, approval.id));
    const counted: CountedVote[] = votes.map((v) => {
      const role = v.userId ? roleOf.get(v.userId) : undefined;
      return {
        userId: v.userId,
        decision: v.decision,
        currentRole: role && can(role, 'remediation.approve') ? role : null,
      };
    });
    const policy = approvalPolicyOf(
      await this.settings.policySettings(tx, organizationId),
      environment.protected,
    );
    const valid = countValidApprovals(counted, policy, recommendation.requestedBy);
    if (valid < policy.requiredApprovals) {
      return [
        {
          code: 'approvals_insufficient',
          message: `${valid} of the ${policy.requiredApprovals} approvals it needs now still count (approvers who left or lost the right to approve, or a stricter policy).`,
        },
      ];
    }
    return [];
  }
}

/** The alert name and labels of an incident's first alert (placeholders of a health query). */
async function alertContext(tx: DbExecutor, incident: IncidentRow) {
  const [alert] = await tx
    .select({ name: alerts.name, labels: alerts.labels })
    .from(incidentAlerts)
    .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
    .where(eq(incidentAlerts.incidentId, incident.id))
    .orderBy(asc(alerts.startsAt), asc(alerts.id))
    .limit(1);
  return { alertname: alert?.name ?? null, labels: alert?.labels ?? {} };
}
