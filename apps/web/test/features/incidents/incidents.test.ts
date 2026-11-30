import { describe, expect, it } from '@jest/globals';
import { INCIDENT_STATUSES, SEVERITIES, canTransition } from '@forgeflow/contracts';
import {
  alertmanagerConfig,
  describeIncidentEvent,
  INCIDENT_STATUS_LABELS,
  nextStatuses,
  parseMatchers,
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
