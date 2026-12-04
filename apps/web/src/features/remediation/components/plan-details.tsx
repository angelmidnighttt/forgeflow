'use client';

import type { PolicyCheck, RemediationPlan } from '@forgeflow/contracts';
import { CircleAlert, CircleCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { formatDateTime } from '@/features/account/format-time';
import {
  ACTION_TYPE_LABELS,
  ADAPTER_LABELS,
  POLICY_PROBLEM_LABELS,
  requestSummary,
  rolesText,
  verificationSummary,
} from '../labels';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[10rem_1fr] sm:gap-3">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

function Pairs({ values }: { values: Record<string, string> }) {
  const entries = Object.entries(values);
  if (entries.length === 0) return <span className="text-muted-foreground">không có</span>;
  return (
    <ul className="flex flex-col gap-0.5">
      {entries.map(([key, value]) => (
        <li key={key} className="font-mono text-xs break-all">
          {key}: <span className="text-muted-foreground">{value || '(trống)'}</span>
        </li>
      ))}
    </ul>
  );
}

function Json({ value }: { value: unknown }) {
  return (
    <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

/**
 * The dry-run: exactly what will be executed (the request an adapter sends, with its placeholders
 * filled) and how ForgeFlow will check the environment recovered. What the approvers approve.
 */
export function PlanDetails({ plan, actionName }: { plan: RemediationPlan; actionName?: string }) {
  const { request, target } = plan;
  return (
    <dl className="flex flex-col gap-3">
      <Row label="Action">
        {actionName ? `${actionName} · ` : ''}
        {ACTION_TYPE_LABELS[plan.actionType]} qua {ADAPTER_LABELS[plan.adapter]}
      </Row>
      {target ? (
        <Row label="Quay về deployment">
          <span className="font-medium">{target.version ?? target.sha ?? target.deploymentId}</span>
          {target.sha && target.sha !== target.version ? (
            <span className="font-mono text-xs text-muted-foreground"> ({target.sha})</span>
          ) : null}
          {target.ref ? <span className="text-muted-foreground"> · {target.ref}</span> : null}
          <span className="text-muted-foreground">
            {' '}
            · deploy lúc {formatDateTime(target.deployedAt)}
          </span>
        </Row>
      ) : null}
      <Row label="Sẽ thực hiện">{requestSummary(request)}</Row>
      {request.kind === 'github_dispatch' ? (
        <>
          <Row label="Request">
            <code className="font-mono text-xs break-all">
              {request.method} {request.url}
            </code>
          </Row>
          <Row label="Input">
            <Pairs values={request.inputs} />
          </Row>
          <Row label="Chống chạy trùng">
            {request.deduplicated
              ? 'Có: một input mang mã idempotency, nên lần thử lại tìm thấy run đã chạy thay vì chạy thêm.'
              : 'Không: không input nào mang {{idempotency_key}}. Nếu worker dừng giữa chừng, workflow có thể bị chạy lại.'}
          </Row>
          <Row label="Thời hạn">{request.timeoutMinutes} phút cho run của GitHub Actions</Row>
        </>
      ) : null}
      {request.kind === 'webhook' ? (
        <>
          <Row label="Request">
            <code className="font-mono text-xs break-all">
              {request.method} {request.url}
            </code>
          </Row>
          <Row label="Header">
            <Pairs values={request.headers} />
          </Row>
          <Row label="Body">
            <Json value={request.body} />
          </Row>
          <Row label="Thời hạn">Webhook phải trả lời trong {request.timeoutSeconds} giây</Row>
        </>
      ) : null}
      <Row label="Kiểm tra sau đó">{verificationSummary(plan.verification)}</Row>
      <Row label="Mã idempotency">
        <code className="font-mono text-xs break-all">{plan.idempotencyKey}</code>
      </Row>
    </dl>
  );
}

/** What approving takes for this environment. */
export function approvalRequirement(policy: {
  protected: boolean;
  requiredApprovals: number;
  approverRoles: PolicyCheck['approverRoles'];
  allowSelfApproval: boolean;
}): string {
  return (
    `Cần ${policy.requiredApprovals} phiếu duyệt của ${rolesText(policy.approverRoles)}` +
    (policy.allowSelfApproval ? '' : ', không tính người đề xuất') +
    (policy.protected ? ' (environment được bảo vệ).' : '.')
  );
}

/** What would stop the remediation if it ran now, or that nothing would. */
export function PolicyProblems({
  problems,
  okText,
}: {
  problems: PolicyCheck['problems'];
  okText: string;
}) {
  if (problems.length === 0) {
    return (
      <p className="flex items-start gap-2 text-sm">
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span>{okText}</span>
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-2">
      {problems.map((problem) => (
        <li key={problem.code} className="flex items-start gap-2 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
          <span className="flex flex-col gap-0.5">
            <span>{POLICY_PROBLEM_LABELS[problem.code]}</span>
            <span className="text-xs text-muted-foreground">{problem.message}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
