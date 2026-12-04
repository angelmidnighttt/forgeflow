import { createHash, createHmac } from 'node:crypto';
import {
  ACTION_PLACEHOLDERS,
  type ActionPlaceholder,
  type ActionType,
  type OrganizationRole,
  type RecommendationDetail,
} from '@forgeflow/contracts';
import { APPROVER_ROLES, PROTECTED_APPROVER_ROLES } from '../constants/remediation.constants.js';
import type { ApprovalPolicy, CountedVote, PolicySettings } from '../types/remediation.types.js';

/** JSON with the keys of every object sorted: equal values always give the same text. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** SHA-256 of a plan as stable JSON: what was approved, compared with what would run now. */
export function planHash(plan: unknown): string {
  return createHash('sha256').update(stableStringify(plan)).digest('hex');
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
const KNOWN = new Set<string>(ACTION_PLACEHOLDERS);

/** The placeholders `text` holds ({{version}}…), and those of them that ForgeFlow does not know. */
export function placeholdersOf(text: string): { used: string[]; unknown: string[] } {
  const used = [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
  return { used, unknown: used.filter((name) => !KNOWN.has(name)) };
}

/** `text` with its placeholders replaced by `values` (one without a value becomes empty). */
export function fillPlaceholders(
  text: string,
  values: Partial<Record<ActionPlaceholder, string | null>>,
): string {
  return text.replace(PLACEHOLDER, (whole, name: string) =>
    KNOWN.has(name) ? (values[name as ActionPlaceholder] ?? '') : whole,
  );
}

/** What approving a remediation of an environment takes, under the organization's policy. */
export function approvalPolicyOf(settings: PolicySettings, isProtected: boolean): ApprovalPolicy {
  return {
    protected: isProtected,
    requiredApprovals: isProtected ? settings.protectedApprovals : settings.approvals,
    approverRoles: [...(isProtected ? PROTECTED_APPROVER_ROLES : APPROVER_ROLES)],
    allowSelfApproval: settings.allowSelfApproval,
    approvalTtlMinutes: settings.approvalTtlMinutes,
  };
}

export type VoteProblem = NonNullable<RecommendationDetail['viewer']['voteProblem']>;

/**
 * Why a person cannot vote on an approval now (null: they can), in the order they would hear it:
 * closed, expired, already voted, their own proposal, a role that does not approve, a kill switch.
 */
export function voteProblemOf(input: {
  status: string;
  expiresAt: Date;
  now: Date;
  alreadyVoted: boolean;
  voterId: string;
  voterRole: OrganizationRole;
  requestedBy: string | null;
  allowSelfApproval: boolean;
  approverRoles: readonly OrganizationRole[];
  killSwitch: boolean;
}): VoteProblem | null {
  if (input.status !== 'pending') return 'not_pending';
  if (input.expiresAt.getTime() <= input.now.getTime()) return 'expired';
  if (input.alreadyVoted) return 'already_voted';
  if (!input.allowSelfApproval && input.requestedBy === input.voterId) return 'self_approval';
  if (!input.approverRoles.includes(input.voterRole)) return 'role_not_allowed';
  if (input.killSwitch) return 'kill_switch';
  return null;
}

/**
 * Approvals that still count when the remediation is about to run: from people still in the
 * organization, whose role now approves under the policy now (an approval is not a permanent
 * authorization), and not the proposer's own unless the policy allows it.
 */
export function countValidApprovals(
  votes: readonly CountedVote[],
  policy: Pick<ApprovalPolicy, 'approverRoles' | 'allowSelfApproval'>,
  requestedBy: string | null,
): number {
  return votes.filter(
    (vote) =>
      vote.decision === 'approve' &&
      vote.userId !== null &&
      vote.currentRole !== null &&
      policy.approverRoles.includes(vote.currentRole) &&
      (policy.allowSelfApproval || vote.userId !== requestedBy),
  ).length;
}

/**
 * The X-ForgeFlow-Signature of a request to an action webhook: HMAC-SHA256, under the webhook's
 * signing secret, of "<timestamp>.<body>" (the timestamp is X-ForgeFlow-Timestamp, in seconds).
 */
export function webhookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Whether the values of a Prometheus instant query say the environment is healthy: no series at
 * all (`empty`), or every value below / above the threshold.
 */
export function prometheusHealthy(
  values: readonly number[],
  healthyWhen: 'empty' | 'below' | 'above',
  threshold: number | null,
): boolean {
  if (healthyWhen === 'empty') return values.length === 0;
  if (threshold === null) return false;
  return healthyWhen === 'below'
    ? values.every((v) => v < threshold)
    : values.every((v) => v > threshold);
}

/**
 * How a title names the deployment a rollback goes back to: its version, with the short SHA when
 * the version is only the branch it was deployed from (GitHub deployments of `main` are all
 * "main"), or the short SHA when it has no version.
 */
export function targetLabelOf(target: {
  version: string | null;
  sha: string | null;
  ref: string | null;
}): string | null {
  const short = target.sha ? target.sha.slice(0, 7) : null;
  if (target.version && short && target.version === target.ref) {
    return `${target.version}@${short}`;
  }
  return target.version ?? short;
}

/** The title of a recommendation: what it does, where. */
export function recommendationTitleOf(input: {
  actionType: ActionType;
  actionName: string;
  environmentName: string;
  version: string | null;
}): string {
  if (input.actionType === 'rollback_deployment') {
    return input.version
      ? `Roll ${input.environmentName} back to ${input.version}`
      : `Roll ${input.environmentName} back`;
  }
  return `${input.actionName} (${input.environmentName})`;
}

/** A short excerpt of an answer, on one line. */
export function excerptOf(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
