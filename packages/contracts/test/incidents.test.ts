import { describe, expect, it } from '@jest/globals';
import {
  canTransition,
  INCIDENT_STATUSES,
  severityRank,
  updateAlertRuleRequestSchema,
  updateIncidentRequestSchema,
  updateNotificationRuleRequestSchema,
  type IncidentStatus,
} from '../src/incidents.js';

describe('incident status changes', () => {
  const ALLOWED: Record<IncidentStatus, IncidentStatus[]> = {
    open: ['investigating', 'mitigating', 'resolved'],
    investigating: ['mitigating', 'resolved'],
    mitigating: ['investigating', 'resolved'],
    resolved: [],
  };

  for (const from of INCIDENT_STATUSES) {
    for (const to of INCIDENT_STATUSES) {
      if (from === to) continue;
      const allowed = ALLOWED[from].includes(to);
      it(`${from} → ${to} is ${allowed ? 'allowed' : 'refused'}`, () => {
        expect(canTransition(from, to)).toBe(allowed);
      });
    }
  }
});

describe('severityRank', () => {
  it('orders critical > high > medium > low', () => {
    const ranks = (['critical', 'high', 'medium', 'low'] as const).map(severityRank);
    expect([...ranks].sort((a, b) => b - a)).toEqual(ranks);
    expect(new Set(ranks).size).toBe(4);
  });
});

describe('PATCH bodies', () => {
  it('keep only the fields given (no defaults filled in)', () => {
    expect(updateNotificationRuleRequestSchema.parse({ name: 'On call' })).toEqual({
      name: 'On call',
    });
    expect(updateAlertRuleRequestSchema.parse({ position: 0 })).toEqual({ position: 0 });
  });

  it('refuse an empty change', () => {
    expect(updateNotificationRuleRequestSchema.safeParse({}).success).toBe(false);
    expect(updateAlertRuleRequestSchema.safeParse({}).success).toBe(false);
    expect(updateIncidentRequestSchema.safeParse({ version: 1 }).success).toBe(false);
  });
});
