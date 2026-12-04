import { z } from 'zod';
import { organizationRoleSchema } from './rbac.js';

/**
 * Remediation (Phase 6): what ForgeFlow may do about an incident, only after people approve it.
 * Nothing here takes a command, a script or a URL from the request that proposes it: the action
 * comes from the allowlist below, configured beforehand by the organization's managers for one
 * environment, and the proposal only picks one and gives its (validated) parameters.
 */

// ---------------------------------------------------------------------------------- allowlist

/** The only actions ForgeFlow carries out. Anything else is refused. */
export const ACTION_TYPES = ['rollback_deployment', 'call_webhook'] as const;
export const actionTypeSchema = z.enum(ACTION_TYPES);
export type ActionType = z.infer<typeof actionTypeSchema>;

/** How an action is carried out. `simulated` changes nothing anywhere (trying the flow, tests). */
export const ACTION_ADAPTERS = ['github_actions', 'webhook', 'simulated'] as const;
export const actionAdapterSchema = z.enum(ACTION_ADAPTERS);
export type ActionAdapter = z.infer<typeof actionAdapterSchema>;

/** Which adapters may carry out each action. */
export const ADAPTERS_FOR_ACTION: Record<ActionType, readonly ActionAdapter[]> = {
  rollback_deployment: ['github_actions', 'webhook', 'simulated'],
  call_webhook: ['webhook', 'simulated'],
};

/**
 * The parameters each action takes when it is proposed. Strict: an unknown key is refused.
 * - rollback_deployment: the earlier deployment (of the action's environment, successful) to go
 *   back to;
 * - call_webhook: none; what is sent is fixed by the action's configuration.
 */
export const ACTION_PARAMETER_SCHEMAS = {
  rollback_deployment: z.object({ deploymentId: z.uuid() }).strict(),
  call_webhook: z.object({}).strict(),
} as const satisfies Record<ActionType, z.ZodType>;
export type RollbackParameters = z.infer<typeof ACTION_PARAMETER_SCHEMAS.rollback_deployment>;

/**
 * Placeholders a GitHub Actions input may hold, filled when the action is proposed:
 * {{version}} {{sha}} {{ref}} of the deployment rolled back to, {{environment}}, {{deployment_id}},
 * {{incident_id}}, {{recommendation_id}}, and {{idempotency_key}} (the same on every attempt:
 * a workflow that puts it in its run-name lets ForgeFlow find a run it already started).
 */
export const ACTION_PLACEHOLDERS = [
  'version',
  'sha',
  'ref',
  'environment',
  'deployment_id',
  'incident_id',
  'recommendation_id',
  'idempotency_key',
] as const;
export type ActionPlaceholder = (typeof ACTION_PLACEHOLDERS)[number];
/** Placeholders that need a deployment (rollback_deployment only). */
export const DEPLOYMENT_PLACEHOLDERS: readonly ActionPlaceholder[] = [
  'version',
  'sha',
  'ref',
  'deployment_id',
];

const person = z.object({ id: z.uuid(), name: z.string().nullable(), email: z.string() });
const ref = z.object({ id: z.uuid(), name: z.string() });
const smallJson = (max: number) =>
  z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= max, `at most ${max} characters as JSON`);

// ----------------------------------------------------------------------------- configuration

/** GitHub Actions: workflow_dispatch of one workflow file, on one ref, with preset inputs. */
export const githubActionsConfigSchema = z.object({
  /** A repository of the organization's GitHub App installation, mapped to the action's project. */
  repositoryId: z.uuid(),
  /** The workflow file in .github/workflows. */
  workflow: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/, 'a workflow file name, like deploy.yml'),
  /** The branch or tag whose workflow file runs. */
  ref: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'a branch or tag name'),
  /** The workflow's inputs: name → value, with placeholders (ACTION_PLACEHOLDERS). */
  inputs: z
    .record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/, 'an input name'),
      z.string().max(1000),
    )
    .refine((inputs) => Object.keys(inputs).length <= 25, 'GitHub takes at most 25 inputs')
    .default({}),
  /** How long the run may take before the rollback counts as failed. */
  timeoutMinutes: z.number().int().min(5).max(120).default(30),
});
export type GithubActionsConfig = z.infer<typeof githubActionsConfigSchema>;

/** A signed POST to one of the organization's action webhooks. */
export const webhookActionConfigSchema = z.object({
  webhookId: z.uuid(),
  /** Fixed JSON sent along as `payload` (what the receiver should do: a service name…). */
  payload: smallJson(4000).default({}),
  /** The receiver answers within this, or the attempt fails. */
  timeoutSeconds: z.number().int().min(1).max(60).default(30),
});
export type WebhookActionConfig = z.infer<typeof webhookActionConfigSchema>;

/** Changes nothing: waits `durationSeconds`, then succeeds or fails as told. */
export const simulatedActionConfigSchema = z.object({
  outcome: z.enum(['success', 'failure']).default('success'),
  durationSeconds: z.number().int().min(0).max(120).default(0),
});
export type SimulatedActionConfig = z.infer<typeof simulatedActionConfigSchema>;

export const ACTION_CONFIG_SCHEMAS = {
  github_actions: githubActionsConfigSchema,
  webhook: webhookActionConfigSchema,
  simulated: simulatedActionConfigSchema,
} as const satisfies Record<ActionAdapter, z.ZodType>;

const timing = {
  /** Wait this long after the action before the first check. */
  initialDelaySeconds: z.number().int().min(0).max(600).default(30),
  /** Between checks. */
  intervalSeconds: z.number().int().min(10).max(600).default(30),
  /** Checks at most; recovered at the first one that passes. */
  checks: z.number().int().min(1).max(20).default(10),
};

/**
 * How ForgeFlow tells the environment recovered after the action:
 * - alerts_cleared: no alert of the incident fires any more (ForgeFlow's own data);
 * - http: a GET of `url` answers `expectStatus` (any 2xx when null);
 * - prometheus: an instant query of a Prometheus datasource (placeholders as in query
 *   templates) returns no series (`empty`), or only values below / above `threshold`.
 */
export const verificationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('alerts_cleared'), ...timing }),
  z.object({
    kind: z.literal('http'),
    url: z
      .url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' })
      .max(2000)
      .refine((value) => {
        const url = new URL(value);
        return url.username === '' && url.password === '' && url.hash === '';
      }, 'no credentials or fragment in the URL'),
    expectStatus: z.number().int().min(100).max(599).nullable().default(null),
    ...timing,
  }),
  z
    .object({
      kind: z.literal('prometheus'),
      datasourceId: z.uuid(),
      query: z.string().trim().min(1).max(2000),
      healthyWhen: z.enum(['empty', 'below', 'above']).default('empty'),
      threshold: z.number().finite().nullable().default(null),
      ...timing,
    })
    .refine((v) => v.healthyWhen === 'empty' || v.threshold !== null, {
      path: ['threshold'],
      message: 'below and above need a threshold',
    }),
]);
export type Verification = z.infer<typeof verificationSchema>;

/** An action the organization allows on one environment of a project. */
export const remediationActionSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  environment: ref.extend({ protected: z.boolean() }),
  name: z.string(),
  type: actionTypeSchema,
  adapter: actionAdapterSchema,
  /** The adapter's settings (ACTION_CONFIG_SCHEMAS); never a secret. */
  config: z.record(z.string(), z.unknown()),
  verification: verificationSchema,
  enabled: z.boolean(),
  /** What it goes through, for display: owner/name of the repository, or the webhook's name. */
  via: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type RemediationAction = z.infer<typeof remediationActionSchema>;

const actionName = z.string().trim().min(1).max(100);

/** POST …/projects/:projectId/remediation-actions; `config` is checked against `adapter`. */
export const createRemediationActionRequestSchema = z
  .object({
    environmentId: z.uuid(),
    name: actionName,
    type: actionTypeSchema,
    adapter: actionAdapterSchema,
    config: z.record(z.string(), z.unknown()).default({}),
    verification: verificationSchema,
    enabled: z.boolean().default(true),
  })
  .superRefine((body, ctx) => {
    if (!ADAPTERS_FOR_ACTION[body.type].includes(body.adapter)) {
      ctx.addIssue({
        code: 'custom',
        path: ['adapter'],
        message: `${body.type} is carried out by ${ADAPTERS_FOR_ACTION[body.type].join(', ')}`,
      });
    }
  });
export type CreateRemediationActionRequest = z.infer<typeof createRemediationActionRequestSchema>;

/** PATCH …/remediation-actions/:actionId: the type, adapter and environment stay. */
export const updateRemediationActionRequestSchema = z
  .object({
    name: actionName.optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    verification: verificationSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Change at least one field.',
  });
export type UpdateRemediationActionRequest = z.infer<typeof updateRemediationActionRequestSchema>;

// ---------------------------------------------------------------------------- action webhooks

/**
 * Where webhook actions are sent: an integration of kind `action_webhook`. Every request is
 * signed with its signing secret (HMAC-SHA256 of "<timestamp>.<body>"), carries an
 * Idempotency-Key, and must be answered within the action's timeout.
 */
export const actionWebhookSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  url: z.string(),
  status: z.enum(['active', 'disabled']),
  /** Whether a signing secret is in use (rotate or revoke it on the Integrations page). */
  hasSecret: z.boolean(),
  /** How many actions send to it. */
  actions: z.number().int(),
  createdAt: z.iso.datetime(),
});
export type ActionWebhook = z.infer<typeof actionWebhookSchema>;

const webhookUrl = z
  .url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' })
  .max(2000)
  .refine((value) => {
    const url = new URL(value);
    return url.username === '' && url.password === '' && url.hash === '';
  }, 'no credentials or fragment in the URL');

/** POST …/automation/webhooks */
export const createActionWebhookRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  url: webhookUrl,
});
export type CreateActionWebhookRequest = z.infer<typeof createActionWebhookRequestSchema>;

/** The new webhook and its signing secret, shown this once. */
export const createdActionWebhookSchema = z.object({
  webhook: actionWebhookSchema,
  signingSecret: z.string(),
});
export type CreatedActionWebhook = z.infer<typeof createdActionWebhookSchema>;

/** PATCH …/automation/webhooks/:webhookId */
export const updateActionWebhookRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    url: webhookUrl.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Change at least one field.',
  });
export type UpdateActionWebhookRequest = z.infer<typeof updateActionWebhookRequestSchema>;

// ------------------------------------------------------------------------- policy, kill switch

/**
 * The organization's approval policy and kill switch. Approvals needed: `approvals` for an
 * environment that is not protected (any owner, admin or member may approve), and
 * `protectedApprovals` for a protected one (owners and admins only). The person who proposed it
 * counts only when `allowSelfApproval` is on.
 */
export const automationSettingsSchema = z.object({
  killSwitch: z.object({
    on: z.boolean(),
    reason: z.string().nullable(),
    changedBy: person.nullable(),
    changedAt: z.iso.datetime().nullable(),
  }),
  /** The operators' switch for the whole of ForgeFlow (read-only here). */
  globalKillSwitch: z.object({
    on: z.boolean(),
    reason: z.string().nullable(),
    changedAt: z.iso.datetime().nullable(),
  }),
  approvals: z.number().int(),
  protectedApprovals: z.number().int(),
  approvalTtlMinutes: z.number().int(),
  allowSelfApproval: z.boolean(),
});
export type AutomationSettings = z.infer<typeof automationSettingsSchema>;

export const APPROVALS_MAX = 5;
export const APPROVAL_TTL_MINUTES_MIN = 5;
export const APPROVAL_TTL_MINUTES_MAX = 1440;

/** PATCH …/automation/settings */
export const updateAutomationSettingsRequestSchema = z
  .object({
    approvals: z.number().int().min(1).max(APPROVALS_MAX).optional(),
    protectedApprovals: z.number().int().min(1).max(APPROVALS_MAX).optional(),
    approvalTtlMinutes: z
      .number()
      .int()
      .min(APPROVAL_TTL_MINUTES_MIN)
      .max(APPROVAL_TTL_MINUTES_MAX)
      .optional(),
    allowSelfApproval: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Change at least one setting.',
  });
export type UpdateAutomationSettingsRequest = z.infer<typeof updateAutomationSettingsRequestSchema>;

/** PUT …/automation/kill-switch: on stops every remediation of the organization before it runs. */
export const setKillSwitchRequestSchema = z.object({
  on: z.boolean(),
  reason: z.string().trim().max(500).optional(),
});
export type SetKillSwitchRequest = z.infer<typeof setKillSwitchRequestSchema>;

/** Why a remediation cannot (or could not) run. */
export const POLICY_PROBLEMS = [
  'kill_switch',
  'global_kill_switch',
  'action_missing',
  'action_disabled',
  'action_not_allowed',
  'action_changed',
  'target_invalid',
  'integration_unavailable',
  'secret_missing',
  'approvals_insufficient',
  'permission_revoked',
  'incident_resolved',
] as const;
export const policyProblemSchema = z.object({
  code: z.enum(POLICY_PROBLEMS),
  message: z.string(),
});
export type PolicyProblem = z.infer<typeof policyProblemSchema>;

/** What approving a remediation of an environment takes, and what would stop it now. */
export const policyCheckSchema = z.object({
  protected: z.boolean(),
  requiredApprovals: z.number().int(),
  approverRoles: z.array(organizationRoleSchema),
  allowSelfApproval: z.boolean(),
  approvalTtlMinutes: z.number().int(),
  /** Empty: it could run now (once approved). */
  problems: z.array(policyProblemSchema),
});
export type PolicyCheck = z.infer<typeof policyCheckSchema>;

// ---------------------------------------------------------------------------------- dry-run

/** The deployment a rollback goes back to. */
export const rollbackTargetSchema = z.object({
  deploymentId: z.uuid(),
  version: z.string().nullable(),
  sha: z.string().nullable(),
  ref: z.string().nullable(),
  deployedAt: z.iso.datetime(),
});
export type RollbackTarget = z.infer<typeof rollbackTargetSchema>;

/** The exact request an adapter sends (dry-run), the same that is executed. */
export const actionRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('github_dispatch'),
    method: z.literal('POST'),
    url: z.string(),
    repository: z.string(),
    workflow: z.string(),
    ref: z.string(),
    inputs: z.record(z.string(), z.string()),
    /** The JSON body sent to GitHub. */
    body: z.record(z.string(), z.unknown()),
    /** An input carries {{idempotency_key}}: a run already started is found, not started again. */
    deduplicated: z.boolean(),
    timeoutMinutes: z.number().int(),
  }),
  z.object({
    kind: z.literal('webhook'),
    method: z.literal('POST'),
    url: z.string(),
    /** Timestamp and signature are computed when it is sent (shown as placeholders). */
    headers: z.record(z.string(), z.string()),
    body: z.record(z.string(), z.unknown()),
    timeoutSeconds: z.number().int(),
  }),
  z.object({
    kind: z.literal('simulated'),
    outcome: z.enum(['success', 'failure']),
    durationSeconds: z.number().int(),
  }),
]);
export type ActionRequest = z.infer<typeof actionRequestSchema>;

/** What a remediation will do, exactly as it will run: what the approvers approve. */
export const remediationPlanSchema = z.object({
  actionType: actionTypeSchema,
  adapter: actionAdapterSchema,
  /** The same on every attempt (`<workflow run>:execute`). */
  idempotencyKey: z.string(),
  target: rollbackTargetSchema.nullable(),
  request: actionRequestSchema,
  /** With its placeholders filled. */
  verification: verificationSchema,
});
export type RemediationPlan = z.infer<typeof remediationPlanSchema>;

// ---------------------------------------------------------------------------- recommendations

export const RECOMMENDATION_STATUSES = [
  'awaiting_approval',
  'approved',
  'rejected',
  'expired',
  'cancelled',
  'blocked',
  'executing',
  'verifying',
  'succeeded',
  'failed',
] as const;
export const recommendationStatusSchema = z.enum(RECOMMENDATION_STATUSES);
export type RecommendationStatus = z.infer<typeof recommendationStatusSchema>;
/** Statuses a recommendation never leaves. */
export const FINAL_RECOMMENDATION_STATUSES: readonly RecommendationStatus[] = [
  'rejected',
  'expired',
  'cancelled',
  'blocked',
  'succeeded',
  'failed',
];

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
] as const;
export const approvalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const approvalVoteSchema = z.object({
  user: person.nullable(),
  decision: z.enum(['approve', 'reject']),
  /** The voter's role when voting. */
  role: organizationRoleSchema,
  comment: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type ApprovalVote = z.infer<typeof approvalVoteSchema>;

export const approvalRequestSchema = z.object({
  id: z.uuid(),
  status: approvalStatusSchema,
  requiredApprovals: z.number().int(),
  /** Roles whose approvals count. */
  approverRoles: z.array(organizationRoleSchema),
  allowSelfApproval: z.boolean(),
  /** Approvals so far. */
  approvals: z.number().int(),
  expiresAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  decidedBy: person.nullable(),
  /** Bumped by every vote (spec 9.4). */
  version: z.number().int(),
  votes: z.array(approvalVoteSchema),
});
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

export const AUTOMATION_RUN_STATUSES = ['executing', 'verifying', 'succeeded', 'failed'] as const;
export const automationRunStatusSchema = z.enum(AUTOMATION_RUN_STATUSES);
export type AutomationRunStatus = z.infer<typeof automationRunStatusSchema>;

/** One health check after the action. */
export const healthCheckResultSchema = z.object({
  index: z.number().int(),
  healthy: z.boolean(),
  detail: z.string(),
  at: z.iso.datetime(),
});
export type HealthCheckResult = z.infer<typeof healthCheckResultSchema>;

/** GET …/automation-runs/:id: what was executed, and how it ended. */
export const automationRunSchema = z.object({
  id: z.uuid(),
  recommendationId: z.uuid(),
  incidentId: z.uuid(),
  actionType: actionTypeSchema,
  adapter: actionAdapterSchema,
  idempotencyKey: z.string(),
  status: automationRunStatusSchema,
  /** Calls to the adapter (more than 1: retried; the key kept it to one execution). */
  attempts: z.number().int(),
  /** The run or request on the other side (a GitHub Actions run…). */
  external: z
    .object({
      id: z.string().nullable(),
      url: z.string().nullable(),
      status: z.string().nullable(),
    })
    .nullable(),
  /** What the adapter answered, summarized; never a secret. */
  result: z.record(z.string(), z.unknown()).nullable(),
  checks: z.array(healthCheckResultSchema),
  error: z.string().nullable(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type AutomationRun = z.infer<typeof automationRunSchema>;

export const recommendationSchema = z.object({
  id: z.uuid(),
  incident: z.object({ id: z.uuid(), title: z.string(), status: z.string() }),
  project: ref,
  environment: ref.extend({ protected: z.boolean() }),
  /** Null when the action was deleted since; its name, type and adapter stay. */
  action: z.object({
    id: z.uuid().nullable(),
    name: z.string(),
    type: actionTypeSchema,
    adapter: actionAdapterSchema,
  }),
  parameters: z.record(z.string(), z.unknown()),
  title: z.string(),
  rationale: z.string().nullable(),
  /** manual: proposed by a person; ai: by the AI investigation (Phase 7). */
  source: z.enum(['manual', 'ai']),
  status: recommendationStatusSchema,
  /** Why it was blocked or failed. */
  statusReason: z.string().nullable(),
  requestedBy: person.nullable(),
  approval: approvalRequestSchema,
  plan: remediationPlanSchema,
  automationRun: automationRunSchema.nullable(),
  /** The remediation workflow run (Workflow page). */
  workflowRunId: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type Recommendation = z.infer<typeof recommendationSchema>;

/** GET …/recommendations/:id: with what the caller may do now and the policy as it stands. */
export const recommendationDetailSchema = recommendationSchema.extend({
  viewer: z.object({
    /** Null: the caller may approve or reject now; otherwise why not. */
    voteProblem: z
      .enum([
        'already_voted',
        'not_pending',
        'expired',
        'self_approval',
        'role_not_allowed',
        'kill_switch',
      ])
      .nullable(),
    canCancel: z.boolean(),
  }),
  policy: policyCheckSchema,
});
export type RecommendationDetail = z.infer<typeof recommendationDetailSchema>;

/** GET …/recommendations: newest first; `active=true`: not finished yet. */
export const recommendationQuerySchema = z.object({
  status: recommendationStatusSchema.optional(),
  active: z.enum(['true', 'false']).optional(),
  incidentId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(200).optional(),
});
export type RecommendationQuery = z.infer<typeof recommendationQuerySchema>;
export const recommendationPageSchema = z.object({
  recommendations: z.array(recommendationSchema),
  /** Awaiting approval, for the Approvals badge. */
  awaitingApproval: z.number().int(),
  nextCursor: z.string().nullable(),
});
export type RecommendationPage = z.infer<typeof recommendationPageSchema>;

/**
 * POST …/incidents/:incidentId/recommendations (and …/preview, which saves nothing): an action of
 * the incident's project and environment, with its parameters.
 */
export const createRecommendationRequestSchema = z.object({
  actionId: z.uuid(),
  parameters: z.record(z.string(), z.unknown()).default({}),
  rationale: z.string().trim().max(5000).optional(),
});
export type CreateRecommendationRequest = z.infer<typeof createRecommendationRequestSchema>;

/** What a proposal would do, before it is made. */
export const recommendationPreviewSchema = z.object({
  title: z.string(),
  plan: remediationPlanSchema,
  policy: policyCheckSchema,
});
export type RecommendationPreview = z.infer<typeof recommendationPreviewSchema>;

/** POST …/recommendations/:id/approve | reject, with an Idempotency-Key header. */
export const voteRequestSchema = z
  .object({ comment: z.string().trim().max(1000).optional() })
  .default({});
export type VoteRequest = z.infer<typeof voteRequestSchema>;

/** POST …/recommendations/:id/cancel: while it awaits approval. */
export const cancelRecommendationRequestSchema = z
  .object({ reason: z.string().trim().max(500).optional() })
  .default({});
export type CancelRecommendationRequest = z.infer<typeof cancelRecommendationRequestSchema>;
