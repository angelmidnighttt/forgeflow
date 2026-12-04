import {
  ErrorCode,
  type ActionAdapter,
  type ActionRequest,
  type ActionType,
  type ApprovalStatus,
  type AutomationRunStatus,
  type OrganizationRole,
  type PolicyProblem,
  type RecommendationDetail,
  type RecommendationStatus,
  type Verification,
} from '@forgeflow/contracts';
import { ROLE_LABELS } from '@/features/organizations/roles';
import { ApiError } from '@/lib/api-client';

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline';

export const RECOMMENDATION_STATUS_LABELS: Record<RecommendationStatus, string> = {
  awaiting_approval: 'Chờ phê duyệt',
  approved: 'Đã duyệt',
  rejected: 'Bị từ chối',
  expired: 'Hết hạn duyệt',
  cancelled: 'Đã huỷ',
  blocked: 'Bị chặn',
  executing: 'Đang thực hiện',
  verifying: 'Đang kiểm tra',
  succeeded: 'Thành công',
  failed: 'Thất bại',
};

/** Problems stand out, success is plain, the rest stays quiet. */
export function recommendationStatusVariant(status: RecommendationStatus): BadgeVariant {
  if (status === 'failed' || status === 'blocked') return 'destructive';
  if (status === 'succeeded') return 'default';
  if (status === 'rejected' || status === 'expired' || status === 'cancelled') return 'outline';
  return 'secondary';
}

export const APPROVAL_STATUS_LABELS: Record<ApprovalStatus, string> = {
  pending: 'Đang chờ',
  approved: 'Đã duyệt',
  rejected: 'Bị từ chối',
  expired: 'Hết hạn',
  cancelled: 'Đã huỷ',
};

export const ACTION_TYPE_LABELS: Record<ActionType, string> = {
  rollback_deployment: 'Rollback deployment',
  call_webhook: 'Gọi webhook',
};

export const ADAPTER_LABELS: Record<ActionAdapter, string> = {
  github_actions: 'GitHub Actions',
  webhook: 'Webhook có ký',
  simulated: 'Mô phỏng',
};

/** What each adapter does, under its choice in the action form. */
export const ADAPTER_DESCRIPTIONS: Record<ActionAdapter, string> = {
  github_actions:
    'Chạy một workflow (workflow_dispatch) của repository gắn với project, với input đặt sẵn. Cần GitHub App có quyền actions: write.',
  webhook:
    'Gửi một POST có ký HMAC-SHA256 tới webhook của bạn (một script deploy, một dịch vụ nội bộ). Webhook phải trả lời trong thời hạn.',
  simulated:
    'Không thay đổi gì ở đâu cả: chờ vài giây rồi báo thành công hoặc thất bại. Để thử quy trình duyệt.',
};

export const VERIFICATION_KIND_LABELS: Record<Verification['kind'], string> = {
  alerts_cleared: 'Alert của incident hết bắn',
  http: 'Gọi một URL kiểm tra',
  prometheus: 'Truy vấn Prometheus',
};

/** What is checked after the action, in a few words (the list of actions). */
export function verificationBrief(verification: Verification): string {
  switch (verification.kind) {
    case 'alerts_cleared':
      return 'alert của incident hết bắn';
    case 'http':
      return `GET ${verification.url}`;
    case 'prometheus':
      return 'truy vấn Prometheus';
  }
}

export const HEALTHY_WHEN_LABELS: Record<'empty' | 'below' | 'above', string> = {
  empty: 'Không trả về series nào',
  below: 'Mọi giá trị dưới ngưỡng',
  above: 'Mọi giá trị trên ngưỡng',
};

export const AUTOMATION_RUN_STATUS_LABELS: Record<AutomationRunStatus, string> = {
  executing: 'Đang thực hiện',
  verifying: 'Đang kiểm tra',
  succeeded: 'Thành công',
  failed: 'Thất bại',
};

/** "chủ sở hữu, quản trị viên" */
export function rolesText(roles: readonly OrganizationRole[]): string {
  return roles.map((role) => ROLE_LABELS[role].toLocaleLowerCase('vi-VN')).join(', ');
}

type VoteProblem = NonNullable<RecommendationDetail['viewer']['voteProblem']>;

/** Why the viewer may not approve or reject now, in Vietnamese. */
export function voteProblemText(
  problem: VoteProblem,
  approverRoles: readonly OrganizationRole[],
): string {
  switch (problem) {
    case 'already_voted':
      return 'Bạn đã bỏ phiếu cho đề xuất này.';
    case 'not_pending':
      return 'Việc phê duyệt đã kết thúc.';
    case 'expired':
      return 'Đã hết thời hạn phê duyệt. Hãy đề xuất lại nếu vẫn cần.';
    case 'self_approval':
      return 'Bạn là người đề xuất, và chính sách của organization không cho người đề xuất tự duyệt.';
    case 'role_not_allowed':
      return `Chỉ ${rolesText(approverRoles)} được phê duyệt đề xuất này.`;
    case 'kill_switch':
      return 'Kill switch đang bật: không phê duyệt được cho tới khi tắt.';
  }
}

/** Why a remediation cannot (or could not) run, by code; the API's own words follow as details. */
export const POLICY_PROBLEM_LABELS: Record<PolicyProblem['code'], string> = {
  kill_switch: 'Kill switch của organization đang bật.',
  global_kill_switch: 'Đội vận hành ForgeFlow đã tắt khắc phục tự động cho mọi organization.',
  action_missing: 'Action đã bị xoá.',
  action_disabled: 'Action đang tắt.',
  action_not_allowed: 'Action không được phép trên environment này.',
  action_changed:
    'Action (hoặc đích của nó) đã đổi sau khi đề xuất: không còn làm đúng kế hoạch đã đề xuất. Hãy đề xuất lại.',
  target_invalid: 'Đích của action không còn hợp lệ.',
  integration_unavailable: 'Tích hợp mà action dùng (GitHub App, webhook) đang tắt hoặc không còn.',
  secret_missing: 'Secret ký của webhook đã bị thu hồi.',
  approvals_insufficient: 'Không còn đủ phiếu duyệt hợp lệ.',
  permission_revoked: 'Người đề xuất không còn quyền đề xuất khắc phục.',
  incident_resolved: 'Incident đã được xử lý.',
};

/** "Quay production về v1.4.2" style one-liner of what a plan's request does. */
export function requestSummary(request: ActionRequest): string {
  switch (request.kind) {
    case 'github_dispatch':
      return `Chạy workflow ${request.workflow} của ${request.repository} trên ${request.ref}`;
    case 'webhook':
      return `POST có ký tới ${request.url}`;
    case 'simulated':
      return request.outcome === 'success'
        ? `Mô phỏng: chờ ${request.durationSeconds} giây rồi báo thành công`
        : `Mô phỏng: chờ ${request.durationSeconds} giây rồi báo thất bại`;
  }
}

/** How the environment is checked after the action, in a sentence. */
export function verificationSummary(verification: Verification): string {
  const timing = `${verification.checks} lần, cách nhau ${verification.intervalSeconds} giây, lần đầu sau ${verification.initialDelaySeconds} giây`;
  switch (verification.kind) {
    case 'alerts_cleared':
      return `Không còn alert nào của incident đang bắn (kiểm tra tối đa ${timing}).`;
    case 'http':
      return `GET ${verification.url} trả về ${verification.expectStatus ?? '2xx'} (kiểm tra tối đa ${timing}).`;
    case 'prometheus': {
      const when =
        verification.healthyWhen === 'empty'
          ? 'không trả về series nào'
          : verification.healthyWhen === 'below'
            ? `mọi giá trị dưới ${verification.threshold}`
            : `mọi giá trị trên ${verification.threshold}`;
      return `Truy vấn Prometheus ${when} (kiểm tra tối đa ${timing}).`;
    }
  }
}

/**
 * The Vietnamese message for a field of a remediation form the API refused, by the field's path
 * (the most precise one known: "config.inputs.version" uses "config.inputs").
 */
const FIELD_MESSAGES: Record<string, string> = {
  name: 'Nhập tên (tối đa 100 ký tự).',
  url: 'URL phải là địa chỉ http(s) công khai: không phải localhost hay IP nội bộ, không chứa mật khẩu hay #fragment.',
  environmentId: 'Chọn một environment của project.',
  adapter: 'Cách thực hiện này không dùng được cho loại action đã chọn.',
  'config.repositoryId':
    'Chọn một repository đã gắn với project này, của GitHub App đang hoạt động.',
  'config.workflow': 'Tên file workflow trong .github/workflows, ví dụ rollback.yml.',
  'config.ref': 'Tên branch hoặc tag, ví dụ main.',
  'config.inputs':
    'Input dạng tên=giá trị, tối đa 25 input. Chỉ dùng placeholder ForgeFlow biết; {{version}} {{sha}} {{ref}} {{deployment_id}} chỉ dùng được cho rollback.',
  'config.timeoutMinutes': 'Từ 5 đến 120 phút.',
  'config.webhookId': 'Chọn một webhook của organization.',
  'config.payload': 'Payload phải là một object JSON, tối đa 4000 ký tự.',
  'config.timeoutSeconds': 'Từ 1 đến 60 giây.',
  'config.durationSeconds': 'Từ 0 đến 120 giây.',
  'verification.url':
    'URL kiểm tra phải là địa chỉ http(s) công khai: không phải localhost hay IP nội bộ, không chứa mật khẩu hay #fragment.',
  'verification.expectStatus': 'Mã HTTP từ 100 đến 599, hoặc để trống (mọi mã 2xx).',
  'verification.datasourceId': 'Chọn một nguồn Prometheus của organization.',
  'verification.query':
    'Nhập truy vấn PromQL (tối đa 2000 ký tự); placeholder của nó phải có giá trị từ incident.',
  'verification.threshold': 'Dưới ngưỡng / trên ngưỡng cần một ngưỡng.',
  'verification.initialDelaySeconds': 'Từ 0 đến 600 giây.',
  'verification.intervalSeconds': 'Từ 10 đến 600 giây.',
  'verification.checks': 'Từ 1 đến 20 lần.',
  verification: 'Cách kiểm tra sau khi thực hiện chưa hợp lệ.',
  config: 'Cấu hình chưa hợp lệ.',
  actionId: 'Chọn một action đang bật của environment này.',
  action: 'Repository hoặc webhook mà action dùng không còn.',
  'parameters.deploymentId':
    'Chọn deployment muốn quay về: một deployment thành công của environment này.',
  parameters: 'Tham số chưa hợp lệ.',
  rationale: 'Lý do tối đa 5000 ký tự.',
};

/** Vietnamese messages by field path for validation issues (`path` dotted, as the API sends). */
export function fieldErrorsOf(
  issues: ReadonlyArray<{ path?: unknown; message?: unknown }>,
): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of issues) {
    if (typeof issue.path !== 'string') continue;
    const parts = issue.path.split('.');
    let key: string | undefined;
    for (let n = parts.length; n > 0 && key === undefined; n--) {
      const candidate = parts.slice(0, n).join('.');
      if (FIELD_MESSAGES[candidate]) key = candidate;
    }
    if (key) {
      fields[key] ??= FIELD_MESSAGES[key]!;
    } else {
      const own = typeof issue.message === 'string' ? ` (${issue.message})` : '';
      fields[issue.path || 'form'] ??= `Giá trị không hợp lệ${own}.`;
    }
  }
  return fields;
}

/** Errors of a remediation form, keyed by field path (Vietnamese), from a 400 VALIDATION_FAILED. */
export function remediationFieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError) || error.code !== ErrorCode.ValidationFailed) return {};
  if (!Array.isArray(error.details)) return {};
  return fieldErrorsOf(error.details as Array<{ path?: unknown; message?: unknown }>);
}

/**
 * A GitHub Actions workflow's inputs typed one per line, "name=value" (the value may hold "=" and
 * placeholders), or the Vietnamese reason they are not valid. Blank lines are skipped.
 */
export function parseInputs(text: string): Record<string, string> | string {
  const inputs: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    const name = eq === -1 ? '' : line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(name)) {
      return `“${line}” không đúng dạng tên=giá trị.`;
    }
    if (name in inputs) return `Input ${name} bị lặp.`;
    inputs[name] = line.slice(eq + 1).trim();
  }
  if (Object.keys(inputs).length > 25) return 'GitHub nhận tối đa 25 input.';
  return inputs;
}

/** The inputs back as lines, for editing. */
export function inputsText(inputs: Record<string, string>): string {
  return Object.entries(inputs)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n');
}

/** The messages of `fields` whose key is not one of `shown` (to put above the form). */
export function otherFieldErrors(
  fields: Record<string, string>,
  shown: readonly string[],
): string | null {
  const rest = Object.entries(fields)
    .filter(([key]) => !shown.includes(key))
    .map(([, message]) => message);
  return rest.length > 0 ? [...new Set(rest)].join(' ') : null;
}

/** Whether a recommendation is over (it never changes again). */
export function isFinished(status: RecommendationStatus): boolean {
  return ['rejected', 'expired', 'cancelled', 'blocked', 'succeeded', 'failed'].includes(status);
}

/**
 * A recommendation's title in Vietnamese. The API writes it in English
 * (recommendationTitleOf: "Roll <environment> back to <version>", "Roll <environment> back", or
 * "<action name> (<environment>)"), and keeps it on timeline and audit entries.
 */
export function recommendationTitle(title: string): string {
  const to = /^Roll (.+?) back to (.+)$/.exec(title);
  if (to) return `Rollback ${to[1]} về ${to[2]}`;
  const back = /^Roll (.+) back$/.exec(title);
  return back ? `Rollback ${back[1]}` : title;
}
