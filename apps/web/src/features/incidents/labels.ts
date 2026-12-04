import type { IncidentEvent, IncidentStatus, Severity } from '@forgeflow/contracts';
import { recommendationTitle } from '../remediation/labels';

export const INCIDENT_STATUS_LABELS: Record<IncidentStatus, string> = {
  open: 'Mới mở',
  investigating: 'Đang điều tra',
  mitigating: 'Đang khắc phục',
  resolved: 'Đã xử lý',
};

export const SEVERITY_LABELS: Record<Severity, string> = {
  critical: 'Nghiêm trọng',
  high: 'Cao',
  medium: 'Trung bình',
  low: 'Thấp',
};

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline';

export function severityVariant(severity: Severity): BadgeVariant {
  if (severity === 'critical' || severity === 'high') return 'destructive';
  return severity === 'medium' ? 'default' : 'secondary';
}

export function statusVariant(status: IncidentStatus): BadgeVariant {
  if (status === 'resolved') return 'secondary';
  return status === 'open' ? 'destructive' : 'outline';
}

/** The buttons an incident in `status` offers, in order (the API checks the same rules). */
export function nextStatuses(status: IncidentStatus): IncidentStatus[] {
  switch (status) {
    case 'open':
      return ['investigating', 'mitigating', 'resolved'];
    case 'investigating':
      return ['mitigating', 'resolved'];
    case 'mitigating':
      return ['investigating', 'resolved'];
    case 'resolved':
      return [];
  }
}

export const STATUS_ACTION_LABELS: Record<IncidentStatus, string> = {
  open: 'Mở lại',
  investigating: 'Nhận xử lý',
  mitigating: 'Đang khắc phục',
  resolved: 'Đánh dấu đã xử lý',
};

function str(data: IncidentEvent['data'], key: string): string {
  const value = data[key];
  return typeof value === 'string' && value !== '' ? value : '?';
}

function num(data: IncidentEvent['data'], key: string): number {
  const value = data[key];
  return typeof value === 'number' ? value : 0;
}

function statusOf(data: IncidentEvent['data'], key: string): string {
  const value = data[key];
  return typeof value === 'string' && value in INCIDENT_STATUS_LABELS
    ? INCIDENT_STATUS_LABELS[value as IncidentStatus].toLocaleLowerCase('vi-VN')
    : '?';
}

function severityOf(data: IncidentEvent['data'], key: string): string {
  const value = data[key];
  return typeof value === 'string' && value in SEVERITY_LABELS
    ? SEVERITY_LABELS[value as Severity].toLocaleLowerCase('vi-VN')
    : '?';
}

/** The title of the remediation that resolved the incident, on its status event. */
function remediationOf(data: IncidentEvent['data']): string | null {
  const remediation = data.remediation;
  if (
    remediation &&
    typeof remediation === 'object' &&
    'title' in remediation &&
    typeof remediation.title === 'string'
  ) {
    return recommendationTitle(remediation.title);
  }
  return null;
}

/** The title of the remediation an entry is about, in Vietnamese. */
function titleOf(data: IncidentEvent['data']): string {
  return recommendationTitle(str(data, 'title'));
}

/**
 * What a remediation entry of the timeline adds below its sentence: the voter's comment, or why
 * it was cancelled, blocked or failed (in the words of who wrote it, or of the API).
 */
export function remediationEventDetail(event: Pick<IncidentEvent, 'type' | 'data'>): string | null {
  if (!event.type.startsWith('remediation.')) return null;
  for (const key of ['comment', 'reason'] as const) {
    const value = event.data[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

/** The recommendation a remediation entry of the timeline is about. */
export function remediationEventLink(event: Pick<IncidentEvent, 'type' | 'data'>): string | null {
  if (!event.type.startsWith('remediation.') && event.type !== 'status') return null;
  const direct = event.data.recommendationId;
  if (typeof direct === 'string') return direct;
  const remediation = event.data.remediation;
  if (
    remediation &&
    typeof remediation === 'object' &&
    'recommendationId' in remediation &&
    typeof remediation.recommendationId === 'string'
  ) {
    return remediation.recommendationId;
  }
  return null;
}

function alertName(data: IncidentEvent['data']): string {
  const alert = data.alert;
  if (typeof alert === 'string') return alert;
  if (alert && typeof alert === 'object' && 'name' in alert && typeof alert.name === 'string') {
    return alert.name;
  }
  return '?';
}

/** A timeline entry as a Vietnamese sentence (the note's text is shown apart). */
export function describeIncidentEvent(event: Pick<IncidentEvent, 'type' | 'data'>): string {
  const d = event.data;
  switch (event.type) {
    case 'opened':
      return d.alert ? `Mở từ alert ${alertName(d)}` : 'Mở incident';
    case 'deployment': {
      const sha = typeof d.sha === 'string' && d.sha !== d.version ? ` (${d.sha})` : '';
      return `Deploy ${str(d, 'version')}${sha} lên ${str(d, 'environment')} trước khi incident bắt đầu`;
    }
    case 'alerts.firing':
      return `Thêm ${num(d, 'count')} alert cùng loại đang bắn`;
    case 'alerts.resolved':
      return `${num(d, 'count')} alert đã hết`;
    case 'alerts.cleared':
      return 'Mọi alert đã hết. Nếu sự cố đã qua, hãy đánh dấu đã xử lý.';
    case 'status': {
      const remediation = remediationOf(d);
      return (
        `Chuyển từ ${statusOf(d, 'from')} sang ${statusOf(d, 'to')}` +
        (d.confirmed === true ? ' (dù alert vẫn đang bắn)' : '') +
        (remediation ? ` sau khi khắc phục “${remediation}” thành công` : '')
      );
    }
    case 'severity':
      return d.alert
        ? `Mức độ tăng từ ${severityOf(d, 'from')} lên ${severityOf(d, 'to')} do alert ${alertName(d)}`
        : `Đổi mức độ từ ${severityOf(d, 'from')} thành ${severityOf(d, 'to')}`;
    case 'assigned':
      return typeof d.assigneeId === 'string' ? 'Giao cho người phụ trách' : 'Bỏ người phụ trách';
    case 'note':
      return 'Ghi chú';
    case 'remediation.proposed':
      return `Đề xuất khắc phục “${titleOf(d)}” (cần ${num(d, 'requiredApprovals')} phiếu duyệt)`;
    case 'remediation.voted':
      return d.decision === 'reject'
        ? `Từ chối khắc phục “${titleOf(d)}”`
        : `Duyệt khắc phục “${titleOf(d)}” (${num(d, 'approvals')}/${num(d, 'required')} phiếu)`;
    case 'remediation.approved':
      return `Duyệt khắc phục “${titleOf(d)}”: đủ phiếu, sẽ được thực hiện`;
    case 'remediation.rejected':
      return `Từ chối khắc phục “${titleOf(d)}”`;
    case 'remediation.expired':
      return `Đề xuất khắc phục “${titleOf(d)}” hết hạn duyệt`;
    case 'remediation.cancelled':
      return `Huỷ đề xuất khắc phục “${titleOf(d)}”`;
    case 'remediation.blocked':
      return `Không thực hiện khắc phục “${titleOf(d)}”: chính sách chặn lại`;
    case 'remediation.executing':
      return `Bắt đầu thực hiện khắc phục “${titleOf(d)}”`;
    case 'remediation.verifying':
      return `Đã thực hiện “${titleOf(d)}”, đang kiểm tra environment đã hồi phục chưa`;
    case 'remediation.succeeded':
      return `Khắc phục “${titleOf(d)}” thành công: environment đã hồi phục`;
    case 'remediation.failed':
      return `Khắc phục “${titleOf(d)}” thất bại; incident vẫn mở và người liên quan đã được báo`;
    default:
      return event.type;
  }
}

const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,99}$/;

/**
 * "service=checkout, team=payments" as matchers, or the Vietnamese reason it is not valid.
 * Values may not contain a comma (the API takes any value; this form keeps it simple).
 */
export function parseMatchers(text: string): Record<string, string> | string {
  const matchers: Record<string, string> = {};
  const parts = text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return 'Nhập ít nhất một label, dạng service=checkout.';
  if (parts.length > 10) return 'Tối đa 10 label.';
  for (const part of parts) {
    const eq = part.indexOf('=');
    const name = eq === -1 ? '' : part.slice(0, eq).trim();
    const value = eq === -1 ? '' : part.slice(eq + 1).trim();
    if (!LABEL_NAME.test(name) || !value) return `“${part}” không đúng dạng label=giá trị.`;
    if (name in matchers) return `Label ${name} bị lặp.`;
    matchers[name] = value;
  }
  return matchers;
}

/** The Alertmanager receiver that posts to a ForgeFlow alert source. */
export function alertmanagerConfig(webhookUrl: string, token: string): string {
  return [
    'route:',
    '  receiver: forgeflow',
    'receivers:',
    '  - name: forgeflow',
    '    webhook_configs:',
    `      - url: ${webhookUrl}`,
    '        send_resolved: true',
    '        http_config:',
    '          authorization:',
    '            type: Bearer',
    `            credentials: ${token}`,
  ].join('\n');
}

/** A curl call to the plain alert webhook, as an example. */
export function genericWebhookExample(webhookUrl: string, token: string): string {
  const body = JSON.stringify({
    alerts: [
      {
        name: 'DiskFull',
        severity: 'high',
        labels: { service: 'api', environment: 'production' },
        summary: 'Disk 95% full',
      },
    ],
  });
  return [
    `curl -X POST '${webhookUrl}' \\`,
    `  -H 'Authorization: Bearer ${token}' \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '${body}'`,
  ].join('\n');
}

/** What an email of the incident told (the event it was sent for). */
export function notificationEventLabel(event: string): string {
  switch (event) {
    case 'incident.opened':
      return 'báo mở';
    case 'incident.resolved':
      return 'báo đã xử lý';
    case 'remediation.failed':
      return 'báo khắc phục thất bại';
    default:
      return event;
  }
}

export const NOTIFICATION_STATUS_LABELS = {
  pending: 'Đang gửi',
  sent: 'Đã gửi',
  suppressed: 'Không gửi (quá nhiều email)',
} as const;
