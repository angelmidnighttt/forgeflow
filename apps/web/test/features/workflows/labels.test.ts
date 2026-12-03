import { describe, expect, it } from '@jest/globals';
import { WORKFLOW_RUN_STATUSES, type WorkflowRun } from '@forgeflow/contracts';
import {
  errorText,
  eventLabel,
  formatSpan,
  RUN_STATUS_LABELS,
  runNote,
  runStatusVariant,
} from '@/features/workflows/labels';

const NOW = Date.parse('2026-12-03T10:00:00Z');

function run(overrides: Partial<WorkflowRun>): WorkflowRun {
  return {
    id: 'investigation:1',
    workflow: 'incident-investigation',
    version: 1,
    queue: 'default',
    status: 'running',
    waitingFor: null,
    availableAt: null,
    cancelRequested: false,
    claimCount: 1,
    error: null,
    createdAt: '2026-12-03T09:59:00.000Z',
    updatedAt: '2026-12-03T09:59:30.000Z',
    finishedAt: null,
    ...overrides,
  };
}

describe('workflow labels', () => {
  it('names every run status', () => {
    for (const status of WORKFLOW_RUN_STATUSES) {
      expect(RUN_STATUS_LABELS[status]).toBeTruthy();
    }
    expect(runStatusVariant('failed')).toBe('destructive');
    expect(runStatusVariant('waiting')).toBe('secondary');
  });

  it('says what a run is doing now', () => {
    expect(runNote(run({ status: 'waiting', waitingFor: 'approval' }), NOW)).toBe(
      'chờ tín hiệu “approval”',
    );
    expect(runNote(run({ status: 'sleeping', availableAt: '2026-12-03T12:00:00.000Z' }), NOW)).toBe(
      'chạy tiếp sau 2 giờ nữa',
    );
    // Due already: the status says it all.
    expect(runNote(run({ status: 'pending', availableAt: '2026-12-03T09:00:00.000Z' }), NOW)).toBe(
      null,
    );
    expect(runNote(run({ cancelRequested: true }), NOW)).toBe('đang chờ huỷ');
    expect(
      runNote(
        run({
          status: 'cancelled',
          cancelRequested: true,
          finishedAt: '2026-12-03T09:59:40.000Z',
        }),
        NOW,
      ),
    ).toBe(null);
    expect(
      runNote(run({ status: 'failed', error: { type: 'step_failed', message: 'boom' } }), NOW),
    ).toBe('boom');
  });

  it('shows why a run failed, or why it was cancelled', () => {
    expect(errorText({ type: 'step_failed', message: 'boom', step: 'apply' })).toBe(
      'step_failed: boom',
    );
    // The engine records a cancel's reason under `reason`, not `message`.
    expect(errorText({ type: 'cancelled', reason: 'Huỷ từ trang Workflow' })).toBe(
      'cancelled: Huỷ từ trang Workflow',
    );
    expect(errorText({ type: 'cancelled', reason: null })).toBe('cancelled');
    expect(errorText({ code: 7 })).toBe('{\n  "code": 7\n}');
    expect(errorText(null)).toBe(null);
  });

  it('formats spans and names events, keeping unknown ones as they are', () => {
    expect(formatSpan('2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.350Z')).toBe('350 ms');
    expect(formatSpan('2026-12-03T10:00:00.000Z', '2026-12-03T10:00:01.240Z')).toBe('1,2 s');
    expect(formatSpan(null, '2026-12-03T10:00:00.000Z')).toBe(null);
    expect(eventLabel('lease_lost')).toContain('mất lease');
    expect(eventLabel('something_new')).toBe('something_new');
    // A wait logs when it starts and each time the run parks on it: two lines, two names.
    expect(eventLabel('wait_started')).not.toBe(eventLabel('waiting'));
    expect(eventLabel('sleep_started')).not.toBe(eventLabel('sleeping'));
  });
});
