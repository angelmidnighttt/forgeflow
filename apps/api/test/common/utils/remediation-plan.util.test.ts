import { createHmac } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import type { OrganizationRole } from '@forgeflow/contracts';
import {
  approvalPolicyOf,
  countValidApprovals,
  excerptOf,
  fillPlaceholders,
  placeholdersOf,
  planHash,
  prometheusHealthy,
  recommendationTitleOf,
  stableStringify,
  targetLabelOf,
  voteProblemOf,
  webhookSignature,
} from '../../../src/common/utils/remediation-plan.util.js';

const settings = {
  approvals: 1,
  protectedApprovals: 2,
  approvalTtlMinutes: 60,
  allowSelfApproval: false,
  killSwitch: false,
  killSwitchReason: null,
};

describe('stableStringify and planHash', () => {
  it('give the same text and hash whatever the order of keys', () => {
    const a = { b: 1, a: { d: [1, { y: 2, x: 1 }], c: null }, skipped: undefined };
    const b = { a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 };
    expect(stableStringify(a)).toBe('{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}');
    expect(planHash(a)).toBe(planHash(b));
    expect(planHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('tells plans apart when anything differs, array order included', () => {
    expect(planHash({ inputs: { version: 'v1' } })).not.toBe(
      planHash({ inputs: { version: 'v2' } }),
    );
    expect(planHash([1, 2])).not.toBe(planHash([2, 1]));
  });
});

describe('placeholders', () => {
  it('lists those used and those ForgeFlow does not know', () => {
    expect(placeholdersOf('deploy {{version}} ({{ sha }}) by {{who}} {{version}}')).toEqual({
      used: ['version', 'sha', 'who'],
      unknown: ['who'],
    });
    expect(placeholdersOf('no placeholder')).toEqual({ used: [], unknown: [] });
  });

  it('fills known ones, empty when there is no value, and leaves unknown ones', () => {
    expect(
      fillPlaceholders('{{version}}/{{ sha }}/{{ref}}/{{other}}', { version: 'v1.4.2', sha: null }),
    ).toBe('v1.4.2///{{other}}');
  });
});

describe('approvalPolicyOf', () => {
  it('asks more approvals, of owners and admins, for a protected environment', () => {
    expect(approvalPolicyOf(settings, true)).toEqual({
      protected: true,
      requiredApprovals: 2,
      approverRoles: ['owner', 'admin'],
      allowSelfApproval: false,
      approvalTtlMinutes: 60,
    });
    expect(approvalPolicyOf({ ...settings, allowSelfApproval: true }, false)).toEqual({
      protected: false,
      requiredApprovals: 1,
      approverRoles: ['owner', 'admin', 'member'],
      allowSelfApproval: true,
      approvalTtlMinutes: 60,
    });
  });
});

describe('voteProblemOf', () => {
  const now = new Date('2026-12-03T10:00:00Z');
  const ok = {
    status: 'pending',
    expiresAt: new Date('2026-12-03T11:00:00Z'),
    now,
    alreadyVoted: false,
    voterId: 'u2',
    voterRole: 'admin' as const,
    requestedBy: 'u1',
    allowSelfApproval: false,
    approverRoles: ['owner', 'admin'] as const,
    killSwitch: false,
  };

  it('lets an approver of another person’s proposal vote while it is pending', () => {
    expect(voteProblemOf(ok)).toBeNull();
  });

  it('says why not, in order: closed, expired, voted, own proposal, role, kill switch', () => {
    expect(voteProblemOf({ ...ok, status: 'approved', expiresAt: now })).toBe('not_pending');
    expect(voteProblemOf({ ...ok, expiresAt: now, alreadyVoted: true })).toBe('expired');
    expect(voteProblemOf({ ...ok, alreadyVoted: true, voterId: 'u1' })).toBe('already_voted');
    expect(voteProblemOf({ ...ok, voterId: 'u1', voterRole: 'member' })).toBe('self_approval');
    expect(voteProblemOf({ ...ok, voterRole: 'member', killSwitch: true })).toBe(
      'role_not_allowed',
    );
    expect(voteProblemOf({ ...ok, killSwitch: true })).toBe('kill_switch');
  });

  it('lets the proposer approve their own when the policy allows it', () => {
    expect(voteProblemOf({ ...ok, voterId: 'u1', allowSelfApproval: true })).toBeNull();
  });
});

describe('countValidApprovals', () => {
  const policy: { approverRoles: OrganizationRole[]; allowSelfApproval: boolean } = {
    approverRoles: ['owner', 'admin'],
    allowSelfApproval: false,
  };

  it('counts approvals of people who may still approve, not the proposer’s own', () => {
    const votes = [
      { userId: 'a', decision: 'approve' as const, currentRole: 'admin' as const },
      { userId: 'b', decision: 'approve' as const, currentRole: 'owner' as const },
      // Demoted since: a member does not approve a protected environment.
      { userId: 'c', decision: 'approve' as const, currentRole: 'member' as const },
      // Left the organization, or their account is gone.
      { userId: 'd', decision: 'approve' as const, currentRole: null },
      { userId: null, decision: 'approve' as const, currentRole: 'admin' as const },
      { userId: 'e', decision: 'reject' as const, currentRole: 'admin' as const },
      // The proposer.
      { userId: 'p', decision: 'approve' as const, currentRole: 'owner' as const },
    ];
    expect(countValidApprovals(votes, policy, 'p')).toBe(2);
    expect(countValidApprovals(votes, { ...policy, allowSelfApproval: true }, 'p')).toBe(3);
  });
});

describe('webhookSignature', () => {
  it('is the HMAC-SHA256 of "<timestamp>.<body>" under the secret', () => {
    const expected = createHmac('sha256', 's3cret').update('1764756000.{"a":1}').digest('hex');
    expect(webhookSignature('s3cret', '1764756000', '{"a":1}')).toBe(`sha256=${expected}`);
    expect(webhookSignature('other', '1764756000', '{"a":1}')).not.toBe(`sha256=${expected}`);
  });
});

describe('prometheusHealthy', () => {
  it('reads no series, or every value against the threshold', () => {
    expect(prometheusHealthy([], 'empty', null)).toBe(true);
    expect(prometheusHealthy([0], 'empty', null)).toBe(false);
    expect(prometheusHealthy([0.01, 0.02], 'below', 0.05)).toBe(true);
    expect(prometheusHealthy([0.01, 0.2], 'below', 0.05)).toBe(false);
    expect(prometheusHealthy([3, 4], 'above', 2)).toBe(true);
    expect(prometheusHealthy([1], 'above', 2)).toBe(false);
    // A threshold rule without its threshold is never healthy.
    expect(prometheusHealthy([1], 'below', null)).toBe(false);
  });
});

describe('recommendationTitleOf', () => {
  it('names the version a rollback goes back to, or the action and environment', () => {
    const rollback = {
      actionType: 'rollback_deployment' as const,
      actionName: 'Roll back',
      environmentName: 'production',
    };
    expect(recommendationTitleOf({ ...rollback, version: 'v1.4.2' })).toBe(
      'Roll production back to v1.4.2',
    );
    expect(recommendationTitleOf({ ...rollback, version: null })).toBe('Roll production back');
    expect(
      recommendationTitleOf({
        actionType: 'call_webhook',
        actionName: 'Restart workers',
        environmentName: 'staging',
        version: null,
      }),
    ).toBe('Restart workers (staging)');
  });
});

describe('targetLabelOf', () => {
  it('adds the short SHA to a version that is only the branch deployed', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    expect(targetLabelOf({ version: 'v1.4.2', sha, ref: 'main' })).toBe('v1.4.2');
    expect(targetLabelOf({ version: 'main', sha, ref: 'main' })).toBe('main@0123456');
    expect(targetLabelOf({ version: null, sha, ref: null })).toBe('0123456');
    expect(targetLabelOf({ version: 'main', sha: null, ref: 'main' })).toBe('main');
  });
});

describe('excerptOf', () => {
  it('keeps one line, cut with an ellipsis', () => {
    expect(excerptOf('  ok\n\t done ', 20)).toBe('ok done');
    expect(excerptOf('abcdefghij', 5)).toBe('abcd…');
  });
});
