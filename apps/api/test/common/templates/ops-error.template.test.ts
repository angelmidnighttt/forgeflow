import { describe, expect, it } from '@jest/globals';
import { opsErrorTemplate } from '../../../src/common/templates/ops-error.template.js';

const at = new Date('2026-12-01T08:15:30Z');

function boom(): Error {
  const error = new TypeError('Cannot read <properties> of undefined');
  error.stack = [
    'TypeError: Cannot read <properties> of undefined',
    ...Array.from({ length: 30 }, (_, i) => `    at f${i} (/app/x.js:${i}:1)`),
  ].join('\n');
  return error;
}

describe('opsErrorTemplate', () => {
  it('names the request, its ids and how to find its log lines', () => {
    const email = opsErrorTemplate({
      error: boom(),
      context: {
        kind: 'http',
        process: 'api',
        method: 'PATCH',
        route: '/api/v1/organizations/:orgId/incidents/:incidentId',
        requestId: 'req-123',
        organizationId: 'org-1',
        userId: 'user-1',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      },
      host: 'forgeflow.example.test',
      version: '58bc36e4a9e89dcfb94b47303a4af21d71b9808b',
      at,
      repeats: 0,
    });
    expect(email.subject).toBe(
      '[ForgeFlow] 500 PATCH /api/v1/organizations/:orgId/incidents/:incidentId: TypeError: Cannot read <properties> of undefined',
    );
    expect(email.text).toContain(
      '500 PATCH /api/v1/organizations/:orgId/incidents/:incidentId on forgeflow.example.test',
    );
    expect(email.text).toContain(
      'At 2026-12-01 08:15:30 UTC, version 58bc36e4a9e8; request req-123, trace 4bf92f3577b34da6a3ce929d0e0e4736, organization org-1, user user-1.',
    );
    expect(email.text).toContain('forgeflow-logs req-123');
    expect(email.text).toContain('http://localhost:16686/trace/4bf92f3577b34da6a3ce929d0e0e4736');
    // 15 stack lines, escaped in the HTML version.
    expect(email.text).toContain('at f13 (');
    expect(email.text).not.toContain('at f14 (');
    expect(email.html).toContain('<pre');
    expect(email.html).toContain('Cannot read &lt;properties&gt;');
    expect(email.html).not.toContain('<properties>');
  });

  it('says how often a job failed since the last email', () => {
    const email = opsErrorTemplate({
      error: new Error('connect ECONNREFUSED'),
      context: {
        kind: 'outbox',
        process: 'worker',
        topic: 'notification.email',
        eventId: 'ev-1',
        attempts: 8,
      },
      host: 'h',
      version: 'v',
      at,
      repeats: 4,
    });
    expect(email.subject).toBe(
      '[ForgeFlow] job notification.email given up: Error: connect ECONNREFUSED',
    );
    expect(email.text).toContain('job ev-1 (attempt 8)');
    expect(email.text).toContain('It happened 4 more times since the last email about it.');
    expect(email.text).toContain('forgeflow-logs --errors --since "2026-12-01 08:15"');
  });
});
