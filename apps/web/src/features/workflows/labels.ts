import type { WorkflowRun, WorkflowRunStatus, WorkflowStep } from '@forgeflow/contracts';
import { formatRelative } from '@/features/account/format-time';

export const RUN_STATUS_LABELS: Record<WorkflowRunStatus, string> = {
  pending: 'Chờ chạy',
  running: 'Đang chạy',
  sleeping: 'Đang chờ giờ',
  waiting: 'Chờ tín hiệu',
  completed: 'Xong',
  failed: 'Lỗi',
  cancelled: 'Đã huỷ',
};

export function runStatusVariant(
  status: WorkflowRunStatus,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'failed') return 'destructive';
  if (status === 'completed') return 'default';
  if (status === 'cancelled') return 'outline';
  return 'secondary';
}

/** What the workflows are, by name (others show their name). */
export const WORKFLOW_LABELS: Record<string, string> = {
  'incident-investigation': 'Thu thập bằng chứng incident',
  remediation: 'Khắc phục incident (duyệt, thực hiện, kiểm tra)',
};

export const STEP_KIND_LABELS: Record<WorkflowStep['kind'], string> = {
  step: 'Bước',
  sleep: 'Chờ',
  signal: 'Tín hiệu',
  now: 'Thời điểm',
  uuid: 'Mã ngẫu nhiên',
  cancel: 'Huỷ',
};

export const STEP_STATUS_LABELS: Record<WorkflowStep['status'], string> = {
  scheduled: 'Đang chờ',
  completed: 'Xong',
  failed: 'Lỗi',
};

/** The events of a run, in words. */
const EVENT_LABELS: Record<string, string> = {
  started: 'Bắt đầu',
  claimed: 'Worker nhận chạy',
  lease_lost: 'Worker trước mất lease, worker khác nhận lại',
  step_completed: 'Bước xong',
  step_retry: 'Bước lỗi, sẽ thử lại',
  step_failed: 'Bước lỗi, hết lượt thử',
  step_backoff: 'Chờ tới lượt thử lại',
  sleep_started: 'Bắt đầu chờ',
  sleeping: 'Tạm dừng tới giờ hẹn',
  sleep_ended: 'Hết giờ chờ',
  wait_started: 'Bắt đầu chờ tín hiệu',
  waiting: 'Tạm dừng chờ tín hiệu',
  signal_sent: 'Có tín hiệu gửi tới',
  signal_received: 'Nhận tín hiệu',
  signal_timeout: 'Hết thời gian chờ tín hiệu',
  cancel_requested: 'Có yêu cầu huỷ',
  cancel_delivered: 'Huỷ có hiệu lực',
  retried: 'Chạy lại theo yêu cầu',
  released: 'Worker dừng, trả run lại',
  unknown_workflow: 'Worker không biết workflow này (phiên bản khác?)',
  completed: 'Xong',
  failed: 'Lỗi',
  cancelled: 'Đã huỷ',
};

export function eventLabel(type: string): string {
  return EVENT_LABELS[type] ?? type;
}

/** "1,2 s", "350 ms". */
export function formatSpan(from: string | null, to: string | null): string | null {
  if (!from || !to) return null;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms < 1000
    ? `${ms} ms`
    : `${(ms / 1000).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} s`;
}

/**
 * "type: detail" of a run's or a step's error. A failure carries a `message`; a cancelled run
 * carries the `reason` it was cancelled for instead.
 */
export function errorText(error: Record<string, unknown> | null): string | null {
  if (!error) return null;
  const type = typeof error.type === 'string' ? error.type : null;
  const detail = [error.message, error.reason].find((v) => typeof v === 'string') as
    string | undefined;
  return [type, detail].filter(Boolean).join(': ') || JSON.stringify(error, null, 2);
}

/** What a run is doing now, in a few words (null: its status says it all). */
export function runNote(run: WorkflowRun, now = Date.now()): string | null {
  if (run.cancelRequested && !run.finishedAt) return 'đang chờ huỷ';
  if (run.status === 'waiting' && run.waitingFor) return `chờ tín hiệu “${run.waitingFor}”`;
  if ((run.status === 'sleeping' || run.status === 'pending') && run.availableAt) {
    return new Date(run.availableAt).getTime() > now
      ? `chạy tiếp ${formatRelative(run.availableAt, now)}`
      : null;
  }
  if (run.status === 'failed' && run.error && typeof run.error.message === 'string') {
    return run.error.message;
  }
  return null;
}
