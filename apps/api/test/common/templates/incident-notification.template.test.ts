import { describe, expect, it } from '@jest/globals';
import { incidentNotificationTemplate } from '../../../src/common/templates/incident-notification.template.js';

const base = {
  organizationName: 'Acme',
  title: 'demo-app is <failing>',
  severity: 'critical',
  projectName: 'Demo',
  environmentName: 'production',
  startedAt: new Date('2026-11-30T08:41:00Z'),
  resolvedAt: null,
  url: 'http://localhost:3000/orgs/o/incidents/i',
};

describe('incidentNotificationTemplate', () => {
  it('names the severity, the incident and where in the subject of an opened one', () => {
    const email = incidentNotificationTemplate({ ...base, event: 'incident.opened' });
    expect(email.subject).toBe('[CRITICAL] demo-app is <failing> (Demo / production)');
    expect(email.text).toContain('2026-11-30 08:41 UTC');
    expect(email.text).toContain(base.url);
    // User data is escaped in the HTML version.
    expect(email.html).toContain('demo-app is &lt;failing&gt;');
    expect(email.html).not.toContain('<failing>');
  });

  it('says how long a resolved one lasted', () => {
    const email = incidentNotificationTemplate({
      ...base,
      event: 'incident.resolved',
      environmentName: null,
      resolvedAt: new Date('2026-11-30T10:06:00Z'),
    });
    expect(email.subject).toBe('[Resolved] demo-app is <failing> (Demo)');
    expect(email.text).toContain('after 1 h 25 min');
  });

  it('says what was tried and why it failed when a remediation did not help', () => {
    const email = incidentNotificationTemplate({
      ...base,
      event: 'remediation.failed',
      remediation: { title: 'Roll production back to v1.4.2', reason: 'It answered <503>.' },
    });
    expect(email.subject).toBe('[Remediation failed] demo-app is <failing> (Demo / production)');
    expect(email.text).toContain(
      'Roll production back to v1.4.2 did not bring Demo / production (Acme) back',
    );
    expect(email.text).toContain('Why: It answered <503>.');
    expect(email.html).toContain('It answered &lt;503&gt;.');
    // Without the details, still an email that says it failed.
    const bare = incidentNotificationTemplate({ ...base, event: 'remediation.failed' });
    expect(bare.text).toContain('A remediation did not bring');
    expect(bare.text).not.toContain('Why:');
  });
});
