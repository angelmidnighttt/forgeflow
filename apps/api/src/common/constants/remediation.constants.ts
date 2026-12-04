import type { OrganizationRole } from '@forgeflow/contracts';

/** The secret of an action webhook that signs what is sent to it (integration secrets). */
export const ACTION_WEBHOOK_SECRET = 'signing_secret';

/** The operators' switch (platform_flags) that stops every remediation of the installation. */
export const GLOBAL_KILL_SWITCH_FLAG = 'automation_kill_switch';

/** An organization's policy until it changes it (automation_settings has no row yet). */
export const DEFAULT_AUTOMATION_SETTINGS = {
  approvals: 1,
  protectedApprovals: 2,
  approvalTtlMinutes: 60,
  allowSelfApproval: false,
} as const;

/** Who may approve: anyone who may propose, or only owners and admins for a protected environment. */
export const APPROVER_ROLES: readonly OrganizationRole[] = ['owner', 'admin', 'member'];
export const PROTECTED_APPROVER_ROLES: readonly OrganizationRole[] = ['owner', 'admin'];

/** Headers of a request to an action webhook. */
export const WEBHOOK_EVENT_HEADER = 'X-ForgeFlow-Event';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-ForgeFlow-Timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'X-ForgeFlow-Signature';
export const WEBHOOK_EVENT = 'remediation.execute';

/** What is kept of an answer (webhook body, health check page): enough to tell what happened. */
export const ANSWER_EXCERPT_CHARS = 500;
/** A larger answer is cut off (and the request counts as answered). */
export const ANSWER_MAX_BYTES = 64 * 1024;
/** A health check's request gives up after this. */
export const HEALTH_CHECK_TIMEOUT_MS = 10_000;

/** Calls to the adapter before an execution counts as failed (same idempotency key each time). */
export const EXECUTE_ATTEMPTS = 5;
/** Between two looks at a GitHub Actions run. */
export const FOLLOW_INTERVAL_SECONDS = 15;
/** A GitHub Actions run of the workflow is searched for this far back (deduplication). */
export const DISPATCH_LOOKBACK_MINUTES = 30;
