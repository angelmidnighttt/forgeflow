'use client';

import {
  can,
  ErrorCode,
  type AutomationRun,
  type RecommendationDetail,
} from '@forgeflow/contracts';
import { ArrowLeft, CheckCircle2, ExternalLink, XCircle } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { formatDateTime, formatRelative } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { LiveBadge } from '@/features/incidents/components/incidents-view';
import { useIncidentStream } from '@/features/incidents/use-incident-stream';
import { safeHref } from '@/features/integrations/labels';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { ROLE_LABELS } from '@/features/organizations/roles';
import { ApiError, NetworkError } from '@/lib/api-client';
import {
  ADAPTER_LABELS,
  APPROVAL_STATUS_LABELS,
  AUTOMATION_RUN_STATUS_LABELS,
  isFinished,
  RECOMMENDATION_STATUS_LABELS,
  recommendationStatusVariant,
  recommendationTitle,
  requestSummary,
  voteProblemText,
} from '../labels';
import { newIdempotencyKey, remediationApi } from '../remediation-api';
import { approvalsChanged } from '../use-awaiting-approvals';
import { approvalRequirement, PlanDetails, PolicyProblems } from './plan-details';

/** Besides the live stream, while it is not over. */
const REFRESH_MS = 15_000;

function person(p: { name: string | null; email: string } | null): string {
  return p ? (p.name ?? p.email) : 'ForgeFlow';
}

/** One proposed remediation: what it will do, who approved it, and how it went. */
export function RecommendationView() {
  const organization = useOrganization();
  const { recommendationId } = useParams<{ recommendationId: string }>();
  const { withAccessToken } = useAuth();
  const [item, setItem] = useState<RecommendationDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItem(
        await withAccessToken((t) =>
          remediationApi.recommendation(t, organization.id, recommendationId),
        ),
      );
      setError(null);
    } catch (loadError) {
      if (
        loadError instanceof ApiError &&
        (loadError.code === ErrorCode.NotFound || loadError.code === ErrorCode.ValidationFailed)
      ) {
        setMissing(true);
      } else {
        setError(errorMessage(loadError));
      }
    }
  }, [withAccessToken, organization.id, recommendationId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Every step of a remediation is announced on its incident's stream.
  const incidentId = item?.incident.id;
  const live = useIncidentStream(organization.id, {
    onIncident: (event) => {
      if (event.incidentId === incidentId) void load();
    },
    onResync: () => void load(),
  });

  const over = item ? isFinished(item.status) : false;
  useEffect(() => {
    if (over) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, over]);

  const back = (
    <Button variant="ghost" size="sm" className="-ml-2.5 self-start" asChild>
      <Link href={`/orgs/${organization.id}/approvals`}>
        <ArrowLeft />
        Phê duyệt
      </Link>
    </Button>
  );

  if (missing) {
    return (
      <div className="flex flex-col gap-6">
        {back}
        <div className="flex flex-col items-center gap-2 py-12 text-center">
          <h1 className="text-xl font-semibold">Không tìm thấy đề xuất</h1>
          <p className="max-w-md text-sm text-muted-foreground">
            Đề xuất này không tồn tại trong {organization.name}.
          </p>
        </div>
      </div>
    );
  }
  if (!item) {
    return (
      <div className="flex flex-col gap-6">
        {back}
        {error ? (
          <FormError message={error} />
        ) : (
          <div className="flex justify-center py-12">
            <Spinner className="size-6" />
          </div>
        )}
      </div>
    );
  }

  const pending = item.approval.status === 'pending' && item.status === 'awaiting_approval';
  return (
    <div className="flex flex-col gap-6">
      {back}

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={recommendationStatusVariant(item.status)}>
            {RECOMMENDATION_STATUS_LABELS[item.status]}
          </Badge>
          {item.environment.protected ? (
            <Badge variant="outline">Environment được bảo vệ</Badge>
          ) : null}
          {!over ? <LiveBadge status={live} /> : null}
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{recommendationTitle(item.title)}</h1>
        <p className="text-sm text-muted-foreground">
          {item.project.name} · {item.environment.name} · incident{' '}
          <Link
            href={`/orgs/${organization.id}/incidents/${item.incident.id}`}
            className="underline-offset-4 hover:underline"
          >
            “{item.incident.title}”
          </Link>{' '}
          · {item.source === 'ai' ? 'AI đề xuất' : `${person(item.requestedBy)} đề xuất`}{' '}
          <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>
            {formatRelative(item.createdAt)}
          </time>
        </p>
        {item.rationale ? <p className="text-sm whitespace-pre-wrap">{item.rationale}</p> : null}
      </div>

      <FormError message={error} />
      {item.statusReason &&
      (item.status === 'blocked' ||
        item.status === 'failed' ||
        item.status === 'cancelled' ||
        item.status === 'rejected') ? (
        <FormError message={`${RECOMMENDATION_STATUS_LABELS[item.status]}: ${item.statusReason}`} />
      ) : null}

      <ApprovalCard item={item} pending={pending} onChanged={setItem} onRefresh={load} />

      {item.automationRun ? <AutomationRunCard run={item.automationRun} /> : null}

      <Card>
        <CardHeader>
          <CardTitle>Kế hoạch (dry-run)</CardTitle>
          <CardDescription>
            Đúng những gì sẽ được thực hiện, đã điền sẵn tham số. Người duyệt duyệt kế hoạch này;
            nếu cấu hình action đổi sau khi đề xuất, ForgeFlow chặn lại thay vì làm khác đi.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PlanDetails plan={item.plan} actionName={item.action.name} />
        </CardContent>
      </Card>

      {!over ? (
        <Card>
          <CardHeader>
            <CardTitle>Kiểm tra chính sách</CardTitle>
            <CardDescription>
              Kiểm tra lại ngay trước khi thực hiện: kill switch, action còn bật và không đổi, phiếu
              duyệt còn hợp lệ, incident chưa được xử lý.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <PolicyProblems
              problems={item.policy.problems}
              okText="Không có gì chặn: sẽ thực hiện ngay khi đủ phiếu duyệt."
            />
          </CardContent>
        </Card>
      ) : null}

      {can(organization.role, 'workflows.read') ? (
        <p className="text-sm text-muted-foreground">
          Từng bước (chờ duyệt, thực hiện, kiểm tra) được lưu trong{' '}
          <Link
            href={`/orgs/${organization.id}/workflows/${encodeURIComponent(item.workflowRunId)}`}
            className="underline underline-offset-4"
          >
            workflow run
          </Link>
          , nên tiếp tục đúng chỗ nếu worker khởi động lại.
        </p>
      ) : null}
    </div>
  );
}

function ApprovalCard({
  item,
  pending,
  onChanged,
  onRefresh,
}: {
  item: RecommendationDetail;
  pending: boolean;
  onChanged: (item: RecommendationDetail) => void;
  onRefresh: () => Promise<void>;
}) {
  const { approval } = item;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Phê duyệt</CardTitle>
        <CardDescription>
          {approvalRequirement({ ...approval, protected: item.environment.protected })}{' '}
          {pending ? (
            <>
              Hết hạn{' '}
              <time dateTime={approval.expiresAt} title={formatDateTime(approval.expiresAt)}>
                {formatRelative(approval.expiresAt)}
              </time>
              .
            </>
          ) : (
            <>
              {APPROVAL_STATUS_LABELS[approval.status]}
              {approval.decidedAt ? ` ${formatRelative(approval.decidedAt)}` : ''}.
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm">
          <span className="text-2xl font-semibold tabular-nums">
            {approval.approvals}/{approval.requiredApprovals}
          </span>{' '}
          phiếu duyệt
        </p>
        {approval.votes.length > 0 ? (
          <ul className="flex flex-col gap-3">
            {approval.votes.map((vote, index) => (
              <li key={index} className="flex flex-col gap-0.5 border-l-2 pl-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">
                    {vote.user ? (vote.user.name ?? vote.user.email) : 'Tài khoản đã bị xoá'}
                  </span>
                  <span className="text-muted-foreground">
                    ({ROLE_LABELS[vote.role].toLocaleLowerCase('vi-VN')})
                  </span>
                  <Badge variant={vote.decision === 'approve' ? 'default' : 'destructive'}>
                    {vote.decision === 'approve' ? 'Duyệt' : 'Từ chối'}
                  </Badge>
                </div>
                {vote.comment ? (
                  <p className="text-sm whitespace-pre-wrap">{vote.comment}</p>
                ) : null}
                <time
                  className="text-xs text-muted-foreground"
                  dateTime={vote.createdAt}
                  title={formatDateTime(vote.createdAt)}
                >
                  {formatRelative(vote.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Chưa ai bỏ phiếu.</p>
        )}
        {pending && item.viewer.voteProblem === null ? (
          <VoteForm item={item} onVoted={onChanged} onRefresh={onRefresh} />
        ) : null}
        {pending && item.viewer.voteProblem !== null ? (
          <p className="text-sm text-muted-foreground">
            {voteProblemText(item.viewer.voteProblem, approval.approverRoles)}
          </p>
        ) : null}
        {item.viewer.canCancel ? <CancelButton item={item} onCancelled={onChanged} /> : null}
      </CardContent>
    </Card>
  );
}

/**
 * Approve or reject. Each vote carries an Idempotency-Key: sent again after a network error (the
 * answer lost, the vote maybe counted), the same key makes the API answer as the first time, with
 * one vote. A new comment, or any answer from the API, starts a new key.
 */
function VoteForm({
  item,
  onVoted,
  onRefresh,
}: {
  item: RecommendationDetail;
  onVoted: (item: RecommendationDetail) => void;
  onRefresh: () => Promise<void>;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState<'approve' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keys = useRef<Partial<Record<'approve' | 'reject', string>>>({});

  async function vote(decision: 'approve' | 'reject') {
    setSending(decision);
    setError(null);
    const key = (keys.current[decision] ??= newIdempotencyKey());
    try {
      const updated = await withAccessToken((t) =>
        remediationApi.vote(
          t,
          organization.id,
          item.id,
          decision,
          key,
          comment.trim() || undefined,
        ),
      );
      keys.current = {};
      setComment('');
      approvalsChanged();
      onVoted(updated);
    } catch (voteError) {
      if (!(voteError instanceof NetworkError)) {
        keys.current = {};
        await onRefresh();
      }
      setError(
        voteError instanceof NetworkError
          ? 'Không chắc phiếu đã tới máy chủ. Bấm lại: phiếu chỉ được tính một lần.'
          : errorMessage(voteError),
      );
    } finally {
      setSending(null);
    }
  }

  const last = item.approval.approvals + 1 >= item.approval.requiredApprovals;
  const approveButton = (
    <Button disabled={sending !== null} onClick={last ? undefined : () => void vote('approve')}>
      {sending === 'approve' ? <Spinner /> : <CheckCircle2 />}
      Duyệt
    </Button>
  );

  return (
    <div className="flex flex-col gap-3 rounded-lg border p-4">
      <FormError message={error} />
      <Textarea
        aria-label="Nhận xét"
        placeholder="Nhận xét (không bắt buộc)"
        maxLength={1000}
        value={comment}
        onChange={(e) => {
          setComment(e.target.value);
          keys.current = {};
        }}
      />
      <div className="flex flex-wrap gap-2">
        {last ? (
          <ConfirmDialog
            trigger={approveButton}
            title="Phiếu của bạn là phiếu cuối"
            description={`Duyệt xong, ForgeFlow thực hiện ngay: ${requestSummary(item.plan.request)}. Sau đó kiểm tra environment đã hồi phục chưa.`}
            confirmLabel="Duyệt và thực hiện"
            onConfirm={() => void vote('approve')}
          />
        ) : (
          approveButton
        )}
        <ConfirmDialog
          trigger={
            <Button variant="outline" disabled={sending !== null}>
              {sending === 'reject' ? <Spinner /> : <XCircle />}
              Từ chối
            </Button>
          }
          title="Từ chối đề xuất?"
          description="Một phiếu từ chối là đủ để đóng đề xuất: nó sẽ không được thực hiện."
          confirmLabel="Từ chối"
          onConfirm={() => void vote('reject')}
        />
      </div>
    </div>
  );
}

function CancelButton({
  item,
  onCancelled,
}: {
  item: RecommendationDetail;
  onCancelled: (item: RecommendationDetail) => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    setSending(true);
    setError(null);
    try {
      const cancelled = await withAccessToken((t) =>
        remediationApi.cancel(t, organization.id, item.id),
      );
      approvalsChanged();
      onCancelled(cancelled);
    } catch (cancelError) {
      setError(errorMessage(cancelError));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <FormError message={error} />
      <ConfirmDialog
        trigger={
          <Button variant="ghost" size="sm" disabled={sending}>
            {sending ? <Spinner /> : null}
            Huỷ đề xuất
          </Button>
        }
        title="Huỷ đề xuất này?"
        description="Đề xuất sẽ không được thực hiện, và environment có thể nhận đề xuất khác."
        confirmLabel="Huỷ đề xuất"
        cancelLabel="Không"
        onConfirm={() => void cancel()}
      />
    </div>
  );
}

function AutomationRunCard({ run }: { run: AutomationRun }) {
  const link = safeHref(run.external?.url);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Thực hiện</CardTitle>
        <CardDescription>
          Bắt đầu{' '}
          <time dateTime={run.startedAt} title={formatDateTime(run.startedAt)}>
            {formatRelative(run.startedAt)}
          </time>
          {run.finishedAt ? `, kết thúc ${formatRelative(run.finishedAt)}` : ''}. Gọi{' '}
          {ADAPTER_LABELS[run.adapter]} {run.attempts} lần
          {run.attempts > 1
            ? ' (thử lại với cùng mã idempotency, nên action chỉ được thực hiện một lần)'
            : ''}
          .
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Badge
            variant={
              run.status === 'failed'
                ? 'destructive'
                : run.status === 'succeeded'
                  ? 'default'
                  : 'secondary'
            }
          >
            {AUTOMATION_RUN_STATUS_LABELS[run.status]}
          </Badge>
          {run.external?.status ? (
            <span className="text-sm text-muted-foreground">Bên kia: {run.external.status}</span>
          ) : null}
          {link ? (
            <a
              href={link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-sm hover:underline"
            >
              {run.adapter === 'github_actions' ? 'Mở run trên GitHub' : 'Mở'}{' '}
              <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>
        {run.error ? <FormError message={run.error} /> : null}
        {run.checks.length > 0 ? (
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">Kiểm tra sức khoẻ</span>
            <ol className="flex flex-col gap-2">
              {run.checks.map((check) => (
                <li key={check.index} className="flex items-start gap-2 text-sm">
                  {check.healthy ? (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                  )}
                  <span className="flex flex-col gap-0.5">
                    <span>
                      Lần {check.index + 1}: {check.healthy ? 'đã hồi phục' : 'chưa hồi phục'}
                    </span>
                    <span className="text-xs break-all text-muted-foreground">
                      {check.detail} ·{' '}
                      <time dateTime={check.at} title={formatDateTime(check.at)}>
                        {formatRelative(check.at)}
                      </time>
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        {run.result ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">
              Câu trả lời của {ADAPTER_LABELS[run.adapter]}
            </summary>
            <pre className="mt-2 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre">
              {JSON.stringify(run.result, null, 2)}
            </pre>
          </details>
        ) : null}
        <p className="text-xs text-muted-foreground">
          Mã idempotency: <code className="font-mono break-all">{run.idempotencyKey}</code>
        </p>
      </CardContent>
    </Card>
  );
}
