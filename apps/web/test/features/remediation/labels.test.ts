import { describe, expect, it } from '@jest/globals';
import {
  ACTION_ADAPTERS,
  ACTION_TYPES,
  AUTOMATION_RUN_STATUSES,
  ErrorCode,
  FINAL_RECOMMENDATION_STATUSES,
  POLICY_PROBLEMS,
  RECOMMENDATION_STATUSES,
  type ActionRequest,
  type Verification,
} from '@forgeflow/contracts';
import {
  ACTION_TYPE_LABELS,
  ADAPTER_DESCRIPTIONS,
  ADAPTER_LABELS,
  AUTOMATION_RUN_STATUS_LABELS,
  fieldErrorsOf,
  inputsText,
  isFinished,
  otherFieldErrors,
  parseInputs,
  POLICY_PROBLEM_LABELS,
  RECOMMENDATION_STATUS_LABELS,
  recommendationStatusVariant,
  recommendationTitle,
  remediationFieldErrors,
  requestSummary,
  verificationBrief,
  verificationSummary,
  voteProblemText,
} from '@/features/remediation/labels';
import { newIdempotencyKey } from '@/features/remediation/remediation-api';
import { ApiError } from '@/lib/api-client';

describe('remediation labels', () => {
  it('name every status, action, adapter and policy problem', () => {
    for (const status of RECOMMENDATION_STATUSES) {
      expect(RECOMMENDATION_STATUS_LABELS[status]).toBeTruthy();
    }
    for (const status of AUTOMATION_RUN_STATUSES) {
      expect(AUTOMATION_RUN_STATUS_LABELS[status]).toBeTruthy();
    }
    for (const type of ACTION_TYPES) expect(ACTION_TYPE_LABELS[type]).toBeTruthy();
    for (const adapter of ACTION_ADAPTERS) {
      expect(ADAPTER_LABELS[adapter]).toBeTruthy();
      expect(ADAPTER_DESCRIPTIONS[adapter]).toBeTruthy();
    }
    for (const code of POLICY_PROBLEMS) expect(POLICY_PROBLEM_LABELS[code]).toBeTruthy();
  });

  it('call over exactly the statuses the API never leaves', () => {
    for (const status of RECOMMENDATION_STATUSES) {
      expect(isFinished(status)).toBe(FINAL_RECOMMENDATION_STATUSES.includes(status));
    }
    expect(recommendationStatusVariant('failed')).toBe('destructive');
    expect(recommendationStatusVariant('blocked')).toBe('destructive');
    expect(recommendationStatusVariant('succeeded')).toBe('default');
    expect(recommendationStatusVariant('awaiting_approval')).toBe('secondary');
    expect(recommendationStatusVariant('cancelled')).toBe('outline');
  });

  it('say why the viewer may not vote, with the roles that may', () => {
    expect(voteProblemText('role_not_allowed', ['owner', 'admin'])).toBe(
      'Chỉ chủ sở hữu, quản trị viên được phê duyệt đề xuất này.',
    );
    expect(voteProblemText('already_voted', ['owner'])).toBe('Bạn đã bỏ phiếu cho đề xuất này.');
  });
});

describe('recommendationTitle', () => {
  it('puts the API’s English title in Vietnamese, leaving an action’s own name as it is', () => {
    expect(recommendationTitle('Roll production back to v1.4.2')).toBe(
      'Rollback production về v1.4.2',
    );
    expect(recommendationTitle('Roll staging back')).toBe('Rollback staging');
    expect(recommendationTitle('Xoá cache CDN (production)')).toBe('Xoá cache CDN (production)');
  });
});

describe('requestSummary and verificationSummary', () => {
  it('say what the plan does in one sentence', () => {
    const dispatch: ActionRequest = {
      kind: 'github_dispatch',
      method: 'POST',
      url: 'https://api.github.com/repos/acme/shop/actions/workflows/rollback.yml/dispatches',
      repository: 'acme/shop',
      workflow: 'rollback.yml',
      ref: 'main',
      inputs: { version: 'v1.4.2' },
      body: { ref: 'main', inputs: { version: 'v1.4.2' } },
      deduplicated: true,
      timeoutMinutes: 30,
    };
    expect(requestSummary(dispatch)).toBe('Chạy workflow rollback.yml của acme/shop trên main');
    expect(requestSummary({ kind: 'simulated', outcome: 'failure', durationSeconds: 3 })).toBe(
      'Mô phỏng: chờ 3 giây rồi báo thất bại',
    );
  });

  it('describe each way of checking the environment recovered', () => {
    const timing = { initialDelaySeconds: 30, intervalSeconds: 15, checks: 4 };
    const http: Verification = {
      kind: 'http',
      url: 'https://shop.example.com/health',
      expectStatus: null,
      ...timing,
    };
    expect(verificationSummary(http)).toBe(
      'GET https://shop.example.com/health trả về 2xx (kiểm tra tối đa 4 lần, cách nhau 15 giây, lần đầu sau 30 giây).',
    );
    expect(
      verificationSummary({
        kind: 'prometheus',
        datasourceId: '00000000-0000-4000-8000-000000000000',
        query: 'up',
        healthyWhen: 'below',
        threshold: 0.05,
        ...timing,
      }),
    ).toMatch(/^Truy vấn Prometheus mọi giá trị dưới 0.05/);
    expect(verificationBrief(http)).toBe('GET https://shop.example.com/health');
    expect(verificationBrief({ kind: 'alerts_cleared', ...timing })).toBe(
      'alert của incident hết bắn',
    );
  });
});

describe('parseInputs', () => {
  it('reads one name=value per line, keeping "=" and placeholders in the value', () => {
    expect(parseInputs(' version={{version}}\n\nkey = a=b \n')).toEqual({
      version: '{{version}}',
      key: 'a=b',
    });
    expect(parseInputs('')).toEqual({});
  });

  it('explains what is wrong', () => {
    expect(parseInputs('version')).toMatch(/không đúng dạng/);
    expect(parseInputs('1x=y')).toMatch(/không đúng dạng/);
    expect(parseInputs('a=1\na=2')).toMatch(/bị lặp/);
    const many = Array.from({ length: 26 }, (_, i) => `i${i}=v`).join('\n');
    expect(parseInputs(many)).toMatch(/tối đa 25/);
  });

  it('round-trips with inputsText', () => {
    const inputs = { version: '{{version}}', idempotency_key: '{{idempotency_key}}' };
    expect(parseInputs(inputsText(inputs))).toEqual(inputs);
  });
});

describe('field errors', () => {
  it('use the most precise known path, and the API’s words for an unknown one', () => {
    expect(
      fieldErrorsOf([
        { path: 'config.inputs.version', message: 'Unknown placeholder {{who}}.' },
        { path: 'verification.url', message: 'The URL is private.' },
        { path: 'config.somethingNew', message: 'Too long.' },
      ]),
    ).toEqual({
      'config.inputs': expect.stringMatching(/^Input dạng tên=giá trị/),
      'verification.url': expect.stringMatching(/^URL kiểm tra/),
      config: 'Cấu hình chưa hợp lệ.',
    });
    expect(fieldErrorsOf([{ path: 'mystery', message: 'Nope.' }])).toEqual({
      mystery: 'Giá trị không hợp lệ (Nope.).',
    });
  });

  it('come from a 400 VALIDATION_FAILED only', () => {
    const invalid = new ApiError(400, ErrorCode.ValidationFailed, 'x', [
      { path: 'parameters.deploymentId', message: 'Choose a deployment.' },
    ]);
    expect(Object.keys(remediationFieldErrors(invalid))).toEqual(['parameters.deploymentId']);
    expect(remediationFieldErrors(new ApiError(409, ErrorCode.NameTaken, 'x'))).toEqual({});
  });

  it('put the errors no field shows above the form, once each', () => {
    const fields = { name: 'A.', config: 'B.', other: 'B.' };
    expect(otherFieldErrors(fields, ['name'])).toBe('B.');
    expect(otherFieldErrors({ name: 'A.' }, ['name'])).toBeNull();
  });
});

describe('newIdempotencyKey', () => {
  it('makes a new key each time, in the form the API accepts', () => {
    const a = newIdempotencyKey();
    expect(a).toMatch(/^[A-Za-z0-9._:-]{1,200}$/);
    expect(newIdempotencyKey()).not.toBe(a);
  });
});
