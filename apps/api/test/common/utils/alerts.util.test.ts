import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import { alertmanagerPayloadSchema, genericAlertPayloadSchema } from '@forgeflow/contracts';
import {
  dedupKeyOf,
  deliveryIdOf,
  environmentLabelOf,
  fingerprintOf,
  incidentTitleOf,
  matchRule,
  normalizeAlertmanager,
  normalizeGeneric,
  severityOf,
} from '../../../src/common/utils/alerts.util.js';

const firing = alertmanagerPayloadSchema.parse(
  JSON.parse(
    readFileSync(new URL('../../fixtures/alertmanager/firing.json', import.meta.url), 'utf8'),
  ),
);

describe('severityOf', () => {
  it('reads the severity or priority label, in the usual words', () => {
    expect(severityOf({ severity: 'critical' })).toBe('critical');
    expect(severityOf({ severity: 'Warning' })).toBe('medium');
    expect(severityOf({ priority: 'page' })).toBe('high');
    expect(severityOf({ severity: 'info' })).toBe('low');
  });

  it('is medium without a known word', () => {
    expect(severityOf({})).toBe('medium');
    expect(severityOf({ severity: 'whatever' })).toBe('medium');
  });
});

describe('fingerprintOf', () => {
  it('does not depend on the order of the labels', () => {
    expect(fingerprintOf('X', { a: '1', b: '2' })).toBe(fingerprintOf('X', { b: '2', a: '1' }));
  });

  it('differs with the name or a label value', () => {
    const base = fingerprintOf('X', { a: '1' });
    expect(fingerprintOf('Y', { a: '1' })).not.toBe(base);
    expect(fingerprintOf('X', { a: '2' })).not.toBe(base);
  });
});

describe('normalizeAlertmanager', () => {
  it('reads a real webhook payload (version 4)', () => {
    const [alert] = normalizeAlertmanager(firing);
    expect(alert).toEqual({
      fingerprint: '8d0f2e1c3b4a5968',
      name: 'HighErrorRate',
      status: 'firing',
      severity: 'critical',
      labels: expect.objectContaining({ service: 'demo-app', environment: 'production' }),
      annotations: expect.objectContaining({ summary: 'demo-app is failing requests' }),
      sourceUrl: expect.stringContaining('http://prometheus.example.test:9090/graph'),
      startsAt: new Date('2026-11-30T08:41:12.345Z'),
      // 0001-01-01: Alertmanager's "has not ended".
      endsAt: null,
    });
  });

  it('gives a resolved alert its end', () => {
    const resolved = {
      ...firing,
      status: 'resolved' as const,
      alerts: [
        { ...firing.alerts[0]!, status: 'resolved' as const, endsAt: '2026-11-30T09:00:00Z' },
      ],
    };
    expect(normalizeAlertmanager(resolved)[0]?.endsAt).toEqual(new Date('2026-11-30T09:00:00Z'));
  });
});

describe('normalizeGeneric', () => {
  const now = new Date('2026-11-30T10:00:00Z');

  it('leaves the start empty when not given, and ends a resolved alert now', () => {
    const payload = genericAlertPayloadSchema.parse({
      alerts: [
        { name: 'DiskFull', labels: { host: 'db-1' } },
        { name: 'DiskFull', labels: { host: 'db-2' }, status: 'resolved' },
      ],
    });
    const [first, second] = normalizeGeneric(payload, now);
    expect(first).toMatchObject({ status: 'firing', startsAt: null, endsAt: null });
    expect(first?.labels).toEqual({ alertname: 'DiskFull', host: 'db-1' });
    expect(second).toMatchObject({ status: 'resolved', endsAt: now });
  });

  it('prefers the severity given over the labels', () => {
    const payload = genericAlertPayloadSchema.parse({
      alerts: [{ name: 'X', severity: 'low', labels: { severity: 'critical' } }],
    });
    expect(normalizeGeneric(payload, now)[0]?.severity).toBe('low');
  });
});

describe('deliveryIdOf', () => {
  const alerts = normalizeAlertmanager(firing);

  it('is the same for the same notification sent again', () => {
    expect(deliveryIdOf('i', alerts)).toBe(deliveryIdOf('i', normalizeAlertmanager(firing)));
  });

  it('changes with the status, the integration or a new firing', () => {
    const base = deliveryIdOf('i', alerts);
    expect(deliveryIdOf('j', alerts)).not.toBe(base);
    expect(deliveryIdOf('i', [{ ...alerts[0]!, status: 'resolved' }])).not.toBe(base);
    expect(deliveryIdOf('i', [{ ...alerts[0]!, startsAt: new Date() }])).not.toBe(base);
  });
});

describe('matchRule', () => {
  const rules: { id: string; matchers: Record<string, string> }[] = [
    { id: 'a', matchers: { service: 'checkout', team: 'payments' } },
    { id: 'b', matchers: { service: 'checkout' } },
  ];

  it('takes the first rule whose every matcher equals the label', () => {
    expect(matchRule(rules, { service: 'checkout', team: 'payments' })?.id).toBe('a');
    expect(matchRule(rules, { service: 'checkout', team: 'search' })?.id).toBe('b');
    expect(matchRule(rules, { service: 'search' })).toBeUndefined();
  });
});

describe('the rest', () => {
  it('reads the environment from environment, env or namespace', () => {
    expect(environmentLabelOf({ env: 'staging' })).toBe('staging');
    expect(environmentLabelOf({ namespace: 'prod', env: 'x', environment: 'production' })).toBe(
      'production',
    );
    expect(environmentLabelOf({})).toBeUndefined();
  });

  it('keys an incident by project, environment and alert name', () => {
    expect(dedupKeyOf('p', null, 'X')).toBe('p:-:X');
    expect(dedupKeyOf('p', 'e', 'X')).toBe('p:e:X');
  });

  it('titles an incident by its summary, else the alert name', () => {
    const [alert] = normalizeAlertmanager(firing);
    expect(incidentTitleOf(alert!)).toBe('demo-app is failing requests');
    expect(incidentTitleOf({ ...alert!, annotations: {} })).toBe('HighErrorRate');
  });
});
