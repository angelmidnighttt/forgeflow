import {
  INCIDENT_STATUSES,
  ORGANIZATION_ROLES,
  SEVERITIES,
  type AuditLogEntry,
  type IncidentStatus,
  type OrganizationRole,
  type Severity,
} from '@forgeflow/contracts';
import { INCIDENT_STATUS_LABELS, SEVERITY_LABELS } from '../incidents/labels';
import { ACTION_TYPE_LABELS, ADAPTER_LABELS, recommendationTitle } from '../remediation/labels';
import { ROLE_LABELS } from './roles';

type Metadata = AuditLogEntry['metadata'];

/** A text detail of the entry, or "?" when it is missing (an entry written by an older version). */
function text(metadata: Metadata, key: string): string {
  const value = metadata[key];
  return typeof value === 'string' && value !== '' ? value : '?';
}

function quoted(metadata: Metadata, key: string): string {
  return `“${text(metadata, key)}”`;
}

function role(metadata: Metadata, key: string): string {
  const value = metadata[key];
  return ORGANIZATION_ROLES.includes(value as OrganizationRole)
    ? ROLE_LABELS[value as OrganizationRole].toLocaleLowerCase('vi-VN')
    : text(metadata, key);
}

function version(metadata: Metadata): string {
  const value = metadata.version;
  return typeof value === 'number' ? String(value) : '?';
}

/** The person an entry is about (a member): their name, else their email. */
function person(metadata: Metadata): string {
  const name = metadata.name;
  return typeof name === 'string' && name !== '' ? name : text(metadata, 'email');
}

const DESCRIBE: Record<string, (m: Metadata) => string> = {
  'organization.created': (m) => `Tạo organization ${quoted(m, 'name')}`,
  'organization.renamed': (m) =>
    `Đổi tên organization từ ${quoted(m, 'from')} thành ${quoted(m, 'to')}`,
  'member.role_changed': (m) =>
    `Đổi vai trò của ${person(m)} từ ${role(m, 'from')} thành ${role(m, 'to')}`,
  'member.removed': (m) => `Xoá ${person(m)} (${role(m, 'role')}) khỏi organization`,
  'member.left': () => 'Rời organization',
  'invitation.created': (m) => `Mời ${text(m, 'email')} với vai trò ${role(m, 'role')}`,
  'invitation.revoked': (m) =>
    m.reason === 'email_not_sent'
      ? `Huỷ lời mời gửi ${text(m, 'email')} vì không gửi được email`
      : `Thu hồi lời mời gửi ${text(m, 'email')}`,
  'invitation.accepted': (m) =>
    m.alreadyMember === true
      ? 'Nhận lời mời khi đã là thành viên (giữ vai trò cũ)'
      : `Nhận lời mời, tham gia với vai trò ${role(m, 'role')}`,
  'project.created': (m) => `Tạo project ${quoted(m, 'name')}`,
  'project.renamed': (m) => `Đổi tên project từ ${quoted(m, 'from')} thành ${quoted(m, 'to')}`,
  'environment.created': (m) =>
    `Thêm environment ${quoted(m, 'name')} vào project ${quoted(m, 'project')}` +
    (m.protected === true ? ', có bảo vệ' : ''),
  'environment.renamed': (m) =>
    `Đổi tên environment ${quoted(m, 'from')} thành ${quoted(m, 'to')} (project ${quoted(m, 'project')})`,
  'environment.protected': (m) =>
    `Bật bảo vệ cho environment ${quoted(m, 'name')} (project ${quoted(m, 'project')})`,
  'integration.created': (m) =>
    `Kết nối integration ${quoted(m, 'integration')} (${text(m, 'kind')})`,
  'integration.secret_rotated': (m) =>
    `Đổi secret ${quoted(m, 'secret')} của integration ${quoted(m, 'integration')} (phiên bản ${version(m)})`,
  'integration.secret_revoked': (m) =>
    `Thu hồi secret ${quoted(m, 'secret')} của integration ${quoted(m, 'integration')}`,
  'outbox_event.retried': (m) => `Chạy lại sự kiện nền bị lỗi (${text(m, 'topic')})`,
  'integration.enabled': (m) => `Bật lại integration ${quoted(m, 'integration')}`,
  'integration.disabled': (m) =>
    `Tắt integration ${quoted(m, 'integration')}` +
    (m.reason === 'uninstalled'
      ? ' (GitHub App đã bị gỡ)'
      : m.reason === 'suspended'
        ? ' (GitHub App bị tạm ngưng)'
        : ''),
  'repository.mapped': (m) =>
    typeof m.project === 'string'
      ? `Gắn repository ${quoted(m, 'repository')} vào project ${quoted(m, 'project')}`
      : `Bỏ gắn repository ${quoted(m, 'repository')} khỏi project`,
  'api_token.created': (m) =>
    `Tạo API token ${quoted(m, 'name')} (${text(m, 'prefix')}…) cho project ${quoted(m, 'project')}`,
  'api_token.revoked': (m) => `Thu hồi API token ${quoted(m, 'name')} (${text(m, 'prefix')}…)`,
  'environment.unprotected': (m) =>
    `Tắt bảo vệ cho environment ${quoted(m, 'name')} (project ${quoted(m, 'project')})`,
  'incident.created': (m) =>
    m.source === 'alert'
      ? `Mở incident ${quoted(m, 'title')} từ alert ${text(m, 'alert')}`
      : `Mở incident ${quoted(m, 'title')} (${severityLabel(m, 'severity')})`,
  'incident.status_changed': (m) =>
    `Chuyển incident ${quoted(m, 'title')} từ ${statusLabel(m, 'from')} sang ${statusLabel(m, 'to')}` +
    (remediationTitle(m) ? ` sau khi khắc phục “${remediationTitle(m)}” thành công` : ''),
  'incident.severity_changed': (m) =>
    `Đổi mức độ của incident ${quoted(m, 'title')} từ ${severityLabel(m, 'from')} thành ${severityLabel(m, 'to')}`,
  'incident.assigned': (m) =>
    typeof m.to === 'string'
      ? `Giao incident ${quoted(m, 'title')} cho một thành viên`
      : `Bỏ người phụ trách incident ${quoted(m, 'title')}`,
  'alert_rule.created': (m) => `Thêm quy tắc gắn alert ${quoted(m, 'rule')}`,
  'alert_rule.updated': (m) => `Sửa quy tắc gắn alert ${quoted(m, 'rule')}`,
  'alert_rule.deleted': (m) => `Xoá quy tắc gắn alert ${quoted(m, 'rule')}`,
  'notification_rule.created': (m) => `Thêm quy tắc thông báo ${quoted(m, 'rule')}`,
  'notification_rule.updated': (m) => `Sửa quy tắc thông báo ${quoted(m, 'rule')}`,
  'notification_rule.deleted': (m) => `Xoá quy tắc thông báo ${quoted(m, 'rule')}`,
  'datasource.created': (m) =>
    `Kết nối nguồn dữ liệu ${quoted(m, 'datasource')} (${text(m, 'kind')})`,
  'datasource.updated': (m) => `Sửa nguồn dữ liệu ${quoted(m, 'datasource')}`,
  'datasource.deleted': (m) => `Xoá nguồn dữ liệu ${quoted(m, 'datasource')}`,
  'query_template.created': (m) => `Thêm truy vấn mẫu ${quoted(m, 'template')}`,
  'query_template.updated': (m) => `Sửa truy vấn mẫu ${quoted(m, 'template')}`,
  'query_template.deleted': (m) => `Xoá truy vấn mẫu ${quoted(m, 'template')}`,
  'investigation.requested': (m) => `Thu thập lại bằng chứng cho incident ${quoted(m, 'title')}`,
  'workflow.cancel_requested': (m) => `Yêu cầu huỷ workflow run ${quoted(m, 'run')}`,
  'workflow.retried': (m) => `Chạy lại workflow run ${quoted(m, 'run')}`,
  'workflow.signal_sent': (m) =>
    `Gửi tín hiệu ${quoted(m, 'signal')} tới workflow run ${quoted(m, 'run')}`,
  'remediation_action.created': (m) =>
    `Thêm action khắc phục ${quoted(m, 'name')} (${actionType(m)} qua ${adapter(m)}) cho environment ${quoted(m, 'environment')}`,
  'remediation_action.updated': (m) =>
    m.enabled === true
      ? `Bật action khắc phục ${quoted(m, 'name')}`
      : m.enabled === false
        ? `Tắt action khắc phục ${quoted(m, 'name')}`
        : `Sửa action khắc phục ${quoted(m, 'name')}`,
  'remediation_action.deleted': (m) => `Xoá action khắc phục ${quoted(m, 'name')}`,
  'action_webhook.created': (m) =>
    `Thêm webhook khắc phục ${quoted(m, 'name')} (${text(m, 'url')})`,
  'action_webhook.updated': (m) => {
    const status = change(m, 'status');
    if (status?.to === 'disabled') return `Tắt webhook khắc phục ${quoted(m, 'name')}`;
    if (status?.to === 'active') return `Bật lại webhook khắc phục ${quoted(m, 'name')}`;
    return `Sửa webhook khắc phục ${quoted(m, 'name')}`;
  },
  'action_webhook.deleted': (m) => `Xoá webhook khắc phục ${quoted(m, 'name')}`,
  'automation.settings_updated': (m) => `Đổi chính sách phê duyệt: ${policyChanges(m)}`,
  'automation.kill_switch_on': (m) =>
    typeof m.reason === 'string' && m.reason !== ''
      ? `Bật kill switch (${m.reason}): dừng mọi khắc phục tự động`
      : 'Bật kill switch: dừng mọi khắc phục tự động',
  'automation.kill_switch_off': () => 'Tắt kill switch: khắc phục tự động chạy lại được',
  'recommendation.created': (m) =>
    `Đề xuất khắc phục ${titled(m)} cho incident ${quoted(m, 'incident')} (cần ${count(m, 'requiredApprovals')} phiếu duyệt)`,
  'recommendation.voted': (m) =>
    m.decision === 'reject'
      ? `Từ chối khắc phục ${titled(m)}`
      : `Duyệt khắc phục ${titled(m)} (${count(m, 'approvals')}/${count(m, 'required')} phiếu)`,
  'recommendation.approved': (m) =>
    `Đề xuất khắc phục ${titled(m)} đủ phiếu duyệt (${count(m, 'approvals')} phiếu)`,
  'recommendation.rejected': (m) => `Đề xuất khắc phục ${titled(m)} bị từ chối`,
  'recommendation.expired': (m) => `Đề xuất khắc phục ${titled(m)} hết hạn duyệt`,
  'recommendation.cancelled': (m) => `Huỷ đề xuất khắc phục ${titled(m)}` + because(m),
  'remediation.blocked': (m) =>
    `Không thực hiện khắc phục ${titled(m)} vì chính sách chặn lại` + because(m),
  'remediation.started': (m) => `Bắt đầu thực hiện khắc phục ${titled(m)} qua ${adapter(m)}`,
  'remediation.executed': (m) =>
    `Đã gửi action khắc phục qua ${adapter(m)} (${count(m, 'attempts')} lần gọi)`,
  'remediation.succeeded': (m) => `Khắc phục ${titled(m)} thành công`,
  'remediation.failed': (m) => `Khắc phục ${titled(m)} thất bại` + because(m),
};

function count(metadata: Metadata, key: string): string {
  const value = metadata[key];
  return typeof value === 'number' ? String(value) : '?';
}

function actionType(metadata: Metadata): string {
  const value = metadata.type;
  return typeof value === 'string' && value in ACTION_TYPE_LABELS
    ? ACTION_TYPE_LABELS[value as keyof typeof ACTION_TYPE_LABELS].toLocaleLowerCase('vi-VN')
    : text(metadata, 'type');
}

function adapter(metadata: Metadata): string {
  const value = metadata.adapter;
  return typeof value === 'string' && value in ADAPTER_LABELS
    ? ADAPTER_LABELS[value as keyof typeof ADAPTER_LABELS]
    : text(metadata, 'adapter');
}

/** " (lý do: …)" when the entry says why. */
function because(metadata: Metadata): string {
  const value = metadata.reason;
  return typeof value === 'string' && value !== '' ? ` (lý do: ${value})` : '';
}

/** `{ from, to }` of one changed field of an entry's `changes`. */
function change(metadata: Metadata, key: string): { from: unknown; to: unknown } | null {
  const changes = metadata.changes;
  if (!changes || typeof changes !== 'object') return null;
  const value = (changes as Record<string, unknown>)[key];
  return value && typeof value === 'object' && 'to' in value
    ? (value as { from: unknown; to: unknown })
    : null;
}

/** "số phiếu duyệt từ 1 thành 2, thời hạn duyệt từ 60 thành 30 phút" */
function policyChanges(metadata: Metadata): string {
  const parts: string[] = [];
  const approvals = change(metadata, 'approvals');
  if (approvals) {
    parts.push(`số phiếu duyệt từ ${String(approvals.from)} thành ${String(approvals.to)}`);
  }
  const protectedApprovals = change(metadata, 'protectedApprovals');
  if (protectedApprovals) {
    parts.push(
      `số phiếu duyệt cho environment được bảo vệ từ ${String(protectedApprovals.from)} thành ${String(protectedApprovals.to)}`,
    );
  }
  const ttl = change(metadata, 'approvalTtlMinutes');
  if (ttl) parts.push(`thời hạn duyệt từ ${String(ttl.from)} thành ${String(ttl.to)} phút`);
  const self = change(metadata, 'allowSelfApproval');
  if (self) {
    parts.push(
      self.to === true ? 'cho người đề xuất tự duyệt' : 'không cho người đề xuất tự duyệt',
    );
  }
  return parts.length > 0 ? parts.join(', ') : 'không đổi gì';
}

/** The title of the remediation that resolved an incident (incident.status_changed). */
function remediationTitle(metadata: Metadata): string | null {
  const remediation = metadata.remediation;
  return remediation &&
    typeof remediation === 'object' &&
    'title' in remediation &&
    typeof remediation.title === 'string'
    ? recommendationTitle(remediation.title)
    : null;
}

/** “title” of a recommendation entry, in Vietnamese. */
function titled(metadata: Metadata): string {
  return `“${recommendationTitle(text(metadata, 'title'))}”`;
}

function statusLabel(metadata: Metadata, key: string): string {
  const value = metadata[key];
  return INCIDENT_STATUSES.includes(value as IncidentStatus)
    ? INCIDENT_STATUS_LABELS[value as IncidentStatus].toLocaleLowerCase('vi-VN')
    : text(metadata, key);
}

function severityLabel(metadata: Metadata, key: string): string {
  const value = metadata[key];
  return SEVERITIES.includes(value as Severity)
    ? SEVERITY_LABELS[value as Severity].toLocaleLowerCase('vi-VN')
    : text(metadata, key);
}

/** What an entry records, as a Vietnamese sentence without its actor ("Đổi vai trò của …"). */
export function describeAuditEntry(entry: Pick<AuditLogEntry, 'action' | 'metadata'>): string {
  const describe = DESCRIBE[entry.action];
  return describe ? describe(entry.metadata) : `Thao tác ${entry.action}`;
}

/** Who acted: their name, else their email; ForgeFlow itself, or an account that is gone. */
export function auditActorName(actor: AuditLogEntry['actor']): string {
  if (actor.type === 'system') return 'ForgeFlow';
  return actor.name ?? actor.email ?? 'Tài khoản đã bị xoá';
}

/** Whether the web app knows how to describe `action` (the API may add actions later). */
export function isDescribedAuditAction(action: string): boolean {
  return action in DESCRIBE;
}
