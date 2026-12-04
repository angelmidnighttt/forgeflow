import { describe, expect, it } from '@jest/globals';
import { INCIDENT_STATUSES, SEVERITIES, canTransition } from '@forgeflow/contracts';
import {
  alertmanagerConfig,
  describeIncidentEvent,
  INCIDENT_STATUS_LABELS,
  nextStatuses,
  notificationEventLabel,
  parseMatchers,
  remediationEventDetail,
  remediationEventLink,
  SEVERITY_LABELS,
} from '@/features/incidents/labels';
import { parseServerSentEvents } from '@/features/incidents/sse';

describe('labels', () => {
  it('name every status and severity', () => {
    for (const status of INCIDENT_STATUSES) expect(INCIDENT_STATUS_LABELS[status]).toBeTruthy();
    for (const severity of SEVERITIES) expect(SEVERITY_LABELS[severity]).toBeTruthy();
  });

  it('offer exactly the status changes the API allows', () => {
    for (const from of INCIDENT_STATUSES) {
      for (const to of nextStatuses(from)) expect(canTransition(from, to)).toBe(true);
      const allowed = INCIDENT_STATUSES.filter((to) => to !== from && canTransition(from, to));
      expect(nextStatuses(from).sort()).toEqual(allowed.sort());
    }
  });
});

describe('parseMatchers', () => {
  it('reads label=value pairs separated by commas', () => {
    expect(parseMatchers(' service=checkout , team = payments ')).toEqual({
      service: 'checkout',
      team: 'payments',
    });
  });

  it('explains what is wrong', () => {
    expect(parseMatchers('')).toMatch(/ít nhất một label/);
    expect(parseMatchers('service')).toMatch(/không đúng dạng/);
    expect(parseMatchers('1x=y')).toMatch(/không đúng dạng/);
    expect(parseMatchers('a=1, a=2')).toMatch(/bị lặp/);
  });
});

describe('describeIncidentEvent', () => {
  it('writes the timeline in Vietnamese', () => {
    expect(
      describeIncidentEvent({ type: 'opened', data: { alert: { name: 'HighErrorRate' } } }),
    ).toBe('Mở từ alert HighErrorRate');
    expect(
      describeIncidentEvent({
        type: 'status',
        data: { from: 'open', to: 'resolved', confirmed: true },
      }),
    ).toBe('Chuyển từ mới mở sang đã xử lý (dù alert vẫn đang bắn)');
    expect(describeIncidentEvent({ type: 'alerts.firing', data: { count: 99 } })).toBe(
      'Thêm 99 alert cùng loại đang bắn',
    );
    expect(
      describeIncidentEvent({
        type: 'deployment',
        data: { version: 'main', sha: 'e67eaca', environment: 'production' },
      }),
    ).toBe('Deploy main (e67eaca) lên production trước khi incident bắt đầu');
    expect(
      describeIncidentEvent({
        type: 'deployment',
        data: { version: 'e67eaca', sha: 'e67eaca', environment: 'production' },
      }),
    ).toBe('Deploy e67eaca lên production trước khi incident bắt đầu');
    expect(describeIncidentEvent({ type: 'something.new', data: {} })).toBe('something.new');
  });

  it('follows a remediation from its proposal to the resolution it brought', () => {
    const id = '7d1c0f5e-3a43-4bd8-9d07-6f0a3c2a9b11';
    // The API's English title, shown in Vietnamese.
    const title = 'Roll production back to v1.4.2';
    const shown = 'Rollback production về v1.4.2';
    expect(
      describeIncidentEvent({
        type: 'remediation.proposed',
        data: { recommendationId: id, title, requiredApprovals: 2 },
      }),
    ).toBe(`Đề xuất khắc phục “${shown}” (cần 2 phiếu duyệt)`);
    expect(
      describeIncidentEvent({
        type: 'remediation.voted',
        data: { recommendationId: id, title, decision: 'approve', approvals: 1, required: 2 },
      }),
    ).toBe(`Duyệt khắc phục “${shown}” (1/2 phiếu)`);
    expect(describeIncidentEvent({ type: 'remediation.failed', data: { title } })).toMatch(
      /thất bại; incident vẫn mở/,
    );
    const resolved = {
      type: 'status',
      data: { from: 'mitigating', to: 'resolved', remediation: { recommendationId: id, title } },
    };
    expect(describeIncidentEvent(resolved)).toBe(
      `Chuyển từ đang khắc phục sang đã xử lý sau khi khắc phục “${shown}” thành công`,
    );
    expect(remediationEventLink(resolved)).toBe(id);
    expect(
      remediationEventLink({ type: 'remediation.blocked', data: { recommendationId: id } }),
    ).toBe(id);
    expect(remediationEventLink({ type: 'note', data: { recommendationId: id } })).toBeNull();
  });

  it('shows the comment or reason of a remediation entry', () => {
    expect(
      remediationEventDetail({ type: 'remediation.rejected', data: { comment: 'Not now.' } }),
    ).toBe('Not now.');
    expect(
      remediationEventDetail({ type: 'remediation.blocked', data: { reason: 'Kill switch.' } }),
    ).toBe('Kill switch.');
    expect(remediationEventDetail({ type: 'note', data: { reason: 'x' } })).toBeNull();
  });

  it('names what an email told', () => {
    expect(notificationEventLabel('remediation.failed')).toBe('báo khắc phục thất bại');
    expect(notificationEventLabel('incident.opened')).toBe('báo mở');
    expect(notificationEventLabel('something.new')).toBe('something.new');
  });
});

describe('parseServerSentEvents', () => {
  it('returns complete events and keeps the part still arriving', () => {
    const { events, rest } = parseServerSentEvents(
      'retry: 5000\n: connected\n\n: ping\n\nevent: incident\ndata: {"a":1}\n\nevent: inc',
    );
    expect(events).toEqual([{ event: 'incident', data: '{"a":1}' }]);
    expect(rest).toBe('event: inc');
    expect(parseServerSentEvents(`${rest}ident\ndata: {}\n\n`).events).toEqual([
      { event: 'incident', data: '{}' },
    ]);
  });

  it('joins multi-line data and accepts CRLF', () => {
    expect(parseServerSentEvents('data: a\r\ndata: b\r\n\r\n').events).toEqual([
      { event: 'message', data: 'a\nb' },
    ]);
  });
});

describe('alertmanagerConfig', () => {
  it('posts to the webhook with the token as a bearer credential', () => {
    const config = alertmanagerConfig(
      'https://ff.example.test/api/v1/webhooks/alertmanager/x',
      'tok',
    );
    expect(config).toContain('url: https://ff.example.test/api/v1/webhooks/alertmanager/x');
    expect(config).toContain('send_resolved: true');
    expect(config).toContain('type: Bearer');
    expect(config).toContain('credentials: tok');
  });
});
