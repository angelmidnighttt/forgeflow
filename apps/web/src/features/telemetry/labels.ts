import type {
  DatasourceAuth,
  DatasourceKind,
  Evidence,
  Investigation,
  TelemetryFailure,
  TemplateKind,
} from '@forgeflow/contracts';
import { ErrorCode } from '@forgeflow/contracts';
import { ApiError } from '@/lib/api-client';

export const DATASOURCE_KIND_LABELS: Record<DatasourceKind, string> = {
  prometheus: 'Prometheus',
  loki: 'Loki',
  tempo: 'Tempo',
};

export const DATASOURCE_AUTH_LABELS: Record<DatasourceAuth, string> = {
  none: 'Không xác thực',
  basic: 'Basic (user + mật khẩu)',
  bearer: 'Bearer token',
};

export const TEMPLATE_KIND_LABELS: Record<TemplateKind, string> = {
  metric: 'Metric',
  log: 'Log',
  trace: 'Trace',
};

export const EVIDENCE_STATUS_LABELS: Record<Evidence['status'], string> = {
  ok: 'Có dữ liệu',
  truncated: 'Đã cắt bớt',
  empty: 'Không có dữ liệu',
  error: 'Lỗi',
};

export const INVESTIGATION_STATUS_LABELS: Record<Investigation['status'], string> = {
  pending: 'Đang chờ',
  running: 'Đang thu thập',
  done: 'Xong',
  failed: 'Thất bại',
};

/** Why testing a datasource failed, in Vietnamese (the API's own words follow as details). */
export const FAILURE_MESSAGES: Record<TelemetryFailure, string> = {
  blocked_address:
    'Địa chỉ trỏ vào mạng nội bộ hoặc dải IP dành riêng. ForgeFlow chỉ kết nối tới địa chỉ công khai.',
  unreachable: 'Không kết nối được tới nguồn dữ liệu.',
  timeout: 'Nguồn dữ liệu không trả lời kịp (quá 10 giây).',
  http_status: 'Nguồn dữ liệu trả lời lỗi.',
  redirect: 'Nguồn dữ liệu chuyển hướng sang địa chỉ khác; hãy nhập URL cuối cùng.',
  too_large: 'Câu trả lời quá lớn.',
  bad_response: 'Câu trả lời không giống API của loại nguồn này. Kiểm tra lại URL và loại nguồn.',
  circuit_open: 'Nguồn dữ liệu lỗi nhiều lần liên tiếp nên tạm thời không được hỏi.',
};

/** The Vietnamese message for a field the API refused (400 VALIDATION_FAILED). */
const FIELD_MESSAGES: Record<string, string> = {
  url: 'URL phải là địa chỉ http(s) công khai: không phải localhost, IP nội bộ hay tên máy trong mạng, và không chứa mật khẩu.',
  username: 'Xác thực Basic cần tên đăng nhập.',
  password: 'Xác thực Basic cần mật khẩu.',
  token: 'Xác thực Bearer cần token.',
  traceUrlTemplate: 'Link trace phải là URL http(s) có chứa {traceId}, và chỉ dành cho Tempo.',
  name: 'Nhập tên (tối đa 100 ký tự).',
  query:
    'Truy vấn chỉ được dùng các placeholder {{project}}, {{environment}}, {{alertname}}, {{label.<tên>}}.',
  datasourceId: 'Chọn một nguồn dữ liệu đúng loại của truy vấn.',
};

/** Errors of a telemetry form, by field (Vietnamese), from a 400 VALIDATION_FAILED. */
export function telemetryFieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError) || error.code !== ErrorCode.ValidationFailed) return {};
  if (!Array.isArray(error.details)) return {};
  const fields: Record<string, string> = {};
  for (const detail of error.details as Array<{ path?: unknown }>) {
    const path = typeof detail.path === 'string' ? detail.path.split('.')[0] : undefined;
    if (path) fields[path] ??= FIELD_MESSAGES[path] ?? 'Giá trị không hợp lệ.';
  }
  return fields;
}

/** Ready-made queries to start from, by kind. Placeholders are filled from the incident. */
export const TEMPLATE_SAMPLES: Record<
  TemplateKind,
  Array<{ name: string; query: string; hint: string }>
> = {
  metric: [
    {
      name: 'Tỉ lệ request lỗi 5xx',
      // `or vector(0)`: 0 before the first 5xx, instead of no line at all.
      query:
        '(sum(rate(http_requests_total{job="{{label.job}}", status=~"5.."}[5m])) or vector(0))\n/ sum(rate(http_requests_total{job="{{label.job}}"}[5m]))',
      hint: 'Cần alert có label job.',
    },
    {
      name: 'Độ trễ p95',
      query:
        'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{job="{{label.job}}"}[5m])))',
      hint: 'Cần histogram http_request_duration_seconds.',
    },
    {
      name: 'Target còn sống',
      query: 'up{job="{{label.job}}"}',
      hint: 'Có ở mọi Prometheus.',
    },
  ],
  log: [
    {
      name: 'Log lỗi của service',
      query: '{service_name="{{label.service}}"} |~ "(?i)error|exception|panic"',
      hint: 'Cần alert có label service.',
    },
    {
      name: 'Log của job',
      query: '{job="{{label.job}}"}',
      hint: 'Mọi dòng log của job, mới nhất trước.',
    },
  ],
  trace: [
    {
      name: 'Trace lỗi',
      query: '{ resource.service.name = "{{label.service}}" && status = error }',
      hint: 'TraceQL; cần alert có label service.',
    },
    {
      name: 'Trace chậm (> 1 giây)',
      query: '{ resource.service.name = "{{label.service}}" && duration > 1s }',
      hint: 'TraceQL.',
    },
  ],
};
