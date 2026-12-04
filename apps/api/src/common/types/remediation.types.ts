import type {
  ActionAdapter,
  ActionWebhook,
  AutomationRun,
  AutomationSettings,
  CreatedActionWebhook,
  HealthCheckResult,
  OrganizationRole,
  PolicyCheck,
  PolicyProblem,
  RecommendationDetail,
  RecommendationPreview,
  RecommendationStatus,
  RemediationAction,
  RemediationPlan,
  Verification,
} from '@forgeflow/contracts';

// ------------------------------------------------------------------------------------ adapters

/** What an adapter is given to carry out an approved plan. */
export interface ActionExecution {
  organizationId: string;
  recommendationId: string;
  /** `<run>:execute`: the same on every attempt. Sent to the other side to deduplicate. */
  idempotencyKey: string;
  /** 1 the first time; more when an earlier attempt failed or its worker died. */
  attempt: number;
  plan: RemediationPlan;
  /** What it goes through: the GitHub installation or action webhook; null when simulated. */
  integrationId: string | null;
  /** Aborted when the step's time is up or the worker stops. */
  signal: AbortSignal;
}

/** What the other side answered to an execution. */
export interface ActionOutcome {
  external: { id: string | null; url: string | null; status: string | null } | null;
  /** Summarized, no secret: stored on the automation run. */
  result: Record<string, unknown>;
  /** The action goes on over there (a GitHub Actions run): follow it with progress(). */
  running: boolean;
}

/** Where a running action (a GitHub Actions run) is. */
export interface ActionProgress {
  done: boolean;
  succeeded: boolean;
  status: string;
  url: string | null;
  detail: string;
}

/**
 * Carries out a constrained action (spec 7.2) through one kind of integration. Execute with the
 * idempotency key of the step: called again with the same key (a retry, a worker that died), the
 * other side must not act twice.
 */
export interface DeploymentActionAdapter {
  readonly name: ActionAdapter;
  execute(execution: ActionExecution): Promise<ActionOutcome>;
  /**
   * The execution an earlier attempt with this key started, if the adapter can find it (null:
   * none, or it cannot tell). Asked before executing again.
   */
  find(execution: ActionExecution): Promise<ActionOutcome | null>;
  /** For an outcome with `running`: where it is now. */
  progress(execution: ActionExecution, externalId: string): Promise<ActionProgress>;
}

// --------------------------------------------------------------------------------- the policy

/** The organization's policy as stored (defaults when it never changed it). */
export interface PolicySettings {
  approvals: number;
  protectedApprovals: number;
  approvalTtlMinutes: number;
  allowSelfApproval: boolean;
  killSwitch: boolean;
  killSwitchReason: string | null;
}

export interface GlobalKillSwitch {
  on: boolean;
  reason: string | null;
  changedAt: Date | null;
}

/** What approving a remediation of an environment takes. */
export interface ApprovalPolicy {
  protected: boolean;
  requiredApprovals: number;
  approverRoles: OrganizationRole[];
  allowSelfApproval: boolean;
  approvalTtlMinutes: number;
}

/** A vote as counted at execution time: the voter's role then, null if no longer a member. */
export interface CountedVote {
  userId: string | null;
  decision: 'approve' | 'reject';
  currentRole: OrganizationRole | null;
}

// ------------------------------------------------------------------------------- the workflow

/** The "validate" step's answer (JSON): what the rest of the run needs. */
export type ValidationResult =
  | { status: 'ok'; expiresAt: string; verification: Verification; adapter: ActionAdapter }
  | { status: Exclude<RecommendationStatus, 'awaiting_approval'> };

/** The "execute" step's answer (JSON): carried out, or stopped before (cancelled, blocked…). */
export type ExecutionResult =
  | { outcome: 'executed'; automationRunId: string; running: boolean; externalId: string | null }
  | {
      outcome: 'stopped';
      status: 'cancelled' | 'rejected' | 'expired' | 'blocked' | 'succeeded' | 'failed';
    };

/** A follow step's answer (JSON). */
export interface FollowResult {
  done: boolean;
  succeeded: boolean;
  detail: string;
}

// ------------------------------------------------------------------------------- the services

export type ActionOutcomeStatus =
  | { status: 'saved'; action: RemediationAction }
  | { status: 'not_found' | 'environment_not_found' | 'name_taken' }
  | { status: 'invalid'; path: string; message: string };

export type ActionWebhookOutcome =
  | { status: 'saved'; webhook: ActionWebhook }
  | { status: 'created'; created: CreatedActionWebhook }
  | { status: 'not_found' | 'name_taken' }
  | { status: 'invalid'; path: string; message: string }
  | { status: 'in_use'; actions: string[] };

export type SettingsOutcome = AutomationSettings;

/** Why a proposal cannot be made (before anything is saved). */
export type ProposalProblem =
  | { status: 'incident_not_found' | 'action_not_found' | 'incident_resolved' }
  | { status: 'action_disabled' }
  | { status: 'kill_switch'; message: string }
  | { status: 'invalid'; path: string; message: string };

export type PreviewOutcome = { status: 'ok'; preview: RecommendationPreview } | ProposalProblem;

export type CreateRecommendationOutcome =
  | { status: 'created'; recommendation: RecommendationDetail }
  | { status: 'in_progress'; recommendationId: string | null }
  | ProposalProblem;

export type VoteOutcome =
  | { status: 'voted' | 'replayed'; recommendation: RecommendationDetail }
  | {
      status:
        | 'not_found'
        | 'already_voted'
        | 'closed'
        | 'expired'
        | 'self_approval'
        | 'role_not_allowed'
        | 'key_reused';
    }
  | { status: 'kill_switch'; message: string };

export type CancelOutcome =
  | { status: 'cancelled'; recommendation: RecommendationDetail }
  | { status: 'not_found' | 'closed' | 'not_allowed' };

/** What one health check found. */
export type HealthCheck = Omit<HealthCheckResult, 'index' | 'at'>;

export type { AutomationRun, PolicyCheck, PolicyProblem };
