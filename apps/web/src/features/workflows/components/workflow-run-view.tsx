'use client';

import { can, ErrorCode, type WorkflowRunDetail, type WorkflowStep } from '@forgeflow/contracts';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { formatDateTime, formatRelative } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import {
  eventLabel,
  formatSpan,
  RUN_STATUS_LABELS,
  runNote,
  runStatusVariant,
  STEP_KIND_LABELS,
  STEP_STATUS_LABELS,
  WORKFLOW_LABELS,
} from '../labels';
import { workflowsApi } from '../workflows-api';

const REFRESH_MS = 5_000;
const SIGNAL_NAME = /^[a-z][a-z0-9_.-]{0,62}$/;

/** The route segment, whether or not the router hands it over still percent-encoded. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function json(value: unknown): string {
  return value === undefined ? '' : JSON.stringify(value, null, 2);
}

function errorText(error: Record<string, unknown> | null): string | null {
  if (!error) return null;
  const message = typeof error.message === 'string' ? error.message : null;
  const type = typeof error.type === 'string' ? error.type : null;
  return [type, message].filter(Boolean).join(': ') || json(error);
}

/** One workflow run: its steps, signals and events, and steering it (cancel, retry, signal). */
export function WorkflowRunView() {
  const organization = useOrganization();
  const params = useParams<{ runId: string }>();
  const runId = decodeSegment(params.runId);
  const { withAccessToken } = useAuth();
  const [run, setRun] = useState<WorkflowRunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const allowed = can(organization.role, 'workflows.read');
  const mayManage = can(organization.role, 'workflows.manage');

  const load = useCallback(async () => {
    try {
      setRun(await withAccessToken((t) => workflowsApi.get(t, organization.id, runId)));
      setError(null);
    } catch (loadError) {
      setError(
        errorMessage(loadError, { [ErrorCode.NotFound]: 'Không tìm thấy workflow run này.' }),
      );
    }
  }, [withAccessToken, organization.id, runId]);

  useEffect(() => {
    if (allowed) void load();
  }, [load, allowed]);

  // An unfinished run moves on its own: follow it.
  const finished = run?.finishedAt != null;
  useEffect(() => {
    if (!allowed || finished) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, allowed, finished]);

  async function act(action: (token: string) => Promise<unknown>, conflict: string) {
    setBusy(true);
    setNotice(null);
    try {
      await withAccessToken(action);
      await load();
    } catch (actError) {
      setNotice(errorMessage(actError, { [ErrorCode.Conflict]: conflict }));
      await load();
    } finally {
      setBusy(false);
    }
  }

  const back = (
    <Button variant="ghost" size="sm" className="-ml-2.5 self-start" asChild>
      <Link href={`/orgs/${organization.id}/workflows`}>
        <ArrowLeft />
        Workflow
      </Link>
    </Button>
  );

  if (!allowed) {
    return (
      <div className="flex flex-col gap-6">
        {back}
        <p className="text-sm text-muted-foreground">
          Chỉ chủ sở hữu và quản trị viên xem được các workflow run.
        </p>
      </div>
    );
  }

  if (!run) {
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

  const note = runNote(run);
  const failure = errorText(run.error);

  return (
    <div className="flex flex-col gap-6">
      {back}

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={runStatusVariant(run.status)}>{RUN_STATUS_LABELS[run.status]}</Badge>
          {run.cancelRequested && !finished ? <Badge variant="outline">Đang chờ huỷ</Badge> : null}
          <Button size="sm" variant="ghost" aria-label="Tải lại" onClick={() => void load()}>
            <RefreshCw />
          </Button>
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">
          {WORKFLOW_LABELS[run.workflow] ?? run.workflow}
        </h1>
        <p className="font-mono text-xs break-all text-muted-foreground">{run.id}</p>
        <p className="text-sm text-muted-foreground">
          {run.workflow} v{run.version} · hàng đợi {run.queue} · tạo{' '}
          <time dateTime={run.createdAt} title={formatDateTime(run.createdAt)}>
            {formatRelative(run.createdAt)}
          </time>
          {run.finishedAt ? (
            <>
              {' '}
              · kết thúc{' '}
              <time dateTime={run.finishedAt} title={formatDateTime(run.finishedAt)}>
                {formatRelative(run.finishedAt)}
              </time>{' '}
              (sau {formatSpan(run.createdAt, run.finishedAt)})
            </>
          ) : null}
          {` · worker nhận ${run.claimCount} lần`}
          {note && run.status !== 'failed' ? ` · ${note}` : ''}
        </p>
      </div>

      {failure ? (
        <Card className="border-destructive/50">
          <CardHeader>
            <CardTitle>{run.status === 'cancelled' ? 'Lý do huỷ' : 'Lỗi'}</CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="text-sm whitespace-pre-wrap break-words">{failure}</pre>
          </CardContent>
        </Card>
      ) : null}

      <FormError message={notice} />

      {mayManage && (!finished || run.status === 'failed') ? (
        <Card>
          <CardHeader>
            <CardTitle>Điều khiển</CardTitle>
            <CardDescription>
              Huỷ có hiệu lực ở ranh giới bước kế tiếp (bước đang chạy chạy xong trước). Chạy lại
              một run lỗi: các bước đã xong giữ nguyên kết quả, chỉ bước lỗi chạy lại.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <div className="flex flex-wrap gap-2">
              {run.status === 'failed' ? (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void act(
                      (t) => workflowsApi.retry(t, organization.id, run.id),
                      'Không chạy lại được: run không còn ở trạng thái lỗi, hoặc một run khác cùng khoá đang chạy.',
                    )
                  }
                >
                  {busy ? <Spinner /> : null}
                  Chạy lại
                </Button>
              ) : null}
              {!finished && !run.cancelRequested ? (
                <ConfirmDialog
                  trigger={
                    <Button variant="destructive" disabled={busy}>
                      Huỷ run
                    </Button>
                  }
                  title="Huỷ workflow run này?"
                  description="Run dừng ở ranh giới bước kế tiếp; các bước dọn dẹp của workflow (nếu có) vẫn chạy. Không hoàn tác được."
                  confirmLabel="Huỷ run"
                  cancelLabel="Để run chạy tiếp"
                  onConfirm={() =>
                    void act(
                      (t) =>
                        workflowsApi.cancel(t, organization.id, run.id, 'Huỷ từ trang Workflow'),
                      'Run đã kết thúc, không huỷ được nữa.',
                    )
                  }
                />
              ) : null}
            </div>
            {!finished ? (
              <SignalForm
                defaultName={run.waitingFor ?? ''}
                disabled={busy}
                onSend={(name, payload) =>
                  act(
                    (t) => workflowsApi.signal(t, organization.id, run.id, name, payload),
                    'Run đã kết thúc, không nhận tín hiệu nữa.',
                  )
                }
              />
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Các bước</CardTitle>
          <CardDescription>
            Kết quả mỗi bước được lưu ngay khi bước xong; khi chạy lại, bước đã xong không chạy lần
            nữa.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {run.steps.length === 0 ? (
            <p className="text-sm text-muted-foreground">Chưa có bước nào.</p>
          ) : (
            <StepsTable steps={run.steps} />
          )}
        </CardContent>
      </Card>

      {run.signals.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Tín hiệu</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Tên</TableHead>
                  <TableHead>Nội dung</TableHead>
                  <TableHead>Đã nhận</TableHead>
                  <TableHead>Gửi lúc</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {run.signals.map((signal) => (
                  <TableRow key={signal.dedupKey}>
                    <TableCell className="font-mono text-xs">{signal.name}</TableCell>
                    <TableCell className="max-w-80 whitespace-normal">
                      <pre className="font-mono text-xs break-all whitespace-pre-wrap">
                        {json(signal.payload)}
                      </pre>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{signal.consumedBy ?? '—'}</TableCell>
                    <TableCell className="text-muted-foreground">
                      <time dateTime={signal.createdAt} title={formatDateTime(signal.createdAt)}>
                        {formatRelative(signal.createdAt)}
                      </time>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <JsonCard title="Đầu vào" value={run.input} />
        <JsonCard title="Kết quả" value={run.output} empty="Chưa có (run chưa xong)." />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Diễn biến</CardTitle>
          <CardDescription>200 sự kiện gần nhất, cũ trước.</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="flex flex-col gap-2">
            {run.events.map((event, index) => (
              <li key={`${event.at}-${index}`} className="flex flex-wrap gap-x-3 text-sm">
                <time
                  dateTime={event.at}
                  className="w-40 shrink-0 text-muted-foreground tabular-nums"
                >
                  {formatDateTime(event.at)}
                </time>
                <span className="font-medium">{eventLabel(event.type)}</span>
                {event.data ? (
                  <span className="font-mono text-xs break-all text-muted-foreground">
                    {JSON.stringify(event.data)}
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>
    </div>
  );
}

function StepsTable({ steps }: { steps: WorkflowStep[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>#</TableHead>
          <TableHead>Bước</TableHead>
          <TableHead>Trạng thái</TableHead>
          <TableHead className="hidden md:table-cell">Lần thử</TableHead>
          <TableHead className="hidden md:table-cell">Thời gian</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {steps.map((step) => {
          const failure = errorText(step.error);
          const span = formatSpan(step.startedAt, step.finishedAt);
          return (
            <TableRow key={step.key}>
              <TableCell className="text-muted-foreground tabular-nums">
                {step.seq >= 0 ? step.seq : '—'}
              </TableCell>
              <TableCell className="max-w-md whitespace-normal">
                <div className="font-mono text-xs break-all">{step.key}</div>
                <div className="text-xs text-muted-foreground">
                  {STEP_KIND_LABELS[step.kind]}
                  {step.kind === 'sleep' && step.wakeAt
                    ? ` tới ${formatDateTime(step.wakeAt)}`
                    : ''}
                </div>
                {failure ? (
                  <div className="mt-1 text-xs break-words text-destructive">{failure}</div>
                ) : null}
                {step.output !== null && step.output !== undefined && step.kind === 'step' ? (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs text-muted-foreground">
                      Kết quả{step.truncated ? ' (đã cắt bớt)' : ''}
                    </summary>
                    <pre className="mt-1 max-h-64 overflow-auto rounded bg-muted p-2 font-mono text-xs">
                      {json(step.output)}
                    </pre>
                  </details>
                ) : null}
              </TableCell>
              <TableCell>
                <Badge
                  variant={
                    step.status === 'failed'
                      ? 'destructive'
                      : step.status === 'completed'
                        ? 'secondary'
                        : 'outline'
                  }
                >
                  {STEP_STATUS_LABELS[step.status]}
                </Badge>
              </TableCell>
              <TableCell className="hidden tabular-nums md:table-cell">{step.attempts}</TableCell>
              <TableCell className="hidden text-muted-foreground tabular-nums md:table-cell">
                {span ?? '—'}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function JsonCard({ title, value, empty }: { title: string; value: unknown; empty?: string }) {
  const absent = value === null || value === undefined;
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {absent ? (
          <p className="text-sm text-muted-foreground">{empty ?? 'Không có.'}</p>
        ) : (
          <pre className="max-h-80 overflow-auto rounded bg-muted p-3 font-mono text-xs">
            {json(value)}
          </pre>
        )}
      </CardContent>
    </Card>
  );
}

function SignalForm({
  defaultName,
  disabled,
  onSend,
}: {
  defaultName: string;
  disabled: boolean;
  onSend: (name: string, payload: unknown) => Promise<void>;
}) {
  const [name, setName] = useState(defaultName);
  const [payload, setPayload] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setName((current) => current || defaultName);
  }, [defaultName]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!SIGNAL_NAME.test(trimmed)) {
      setError('Tên tín hiệu: chữ thường, số và . _ -, bắt đầu bằng chữ.');
      return;
    }
    let value: unknown = null;
    if (payload.trim() !== '') {
      try {
        value = JSON.parse(payload);
      } catch {
        setError('Nội dung phải là JSON hợp lệ (hoặc để trống).');
        return;
      }
    }
    setError(null);
    await onSend(trimmed, value);
    setPayload('');
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => void submit(e)}>
      <div className="text-sm font-medium">Gửi tín hiệu</div>
      <FormError message={error} />
      <div className="grid gap-3 sm:grid-cols-[minmax(0,14rem)_1fr]">
        <div className="flex flex-col gap-2">
          <Label htmlFor="signal-name">Tên</Label>
          <Input
            id="signal-name"
            value={name}
            maxLength={63}
            onChange={(e) => setName(e.target.value)}
            placeholder="approve"
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="signal-payload">Nội dung JSON (không bắt buộc)</Label>
          <Textarea
            id="signal-payload"
            className="font-mono text-xs"
            rows={3}
            value={payload}
            onChange={(e) => setPayload(e.target.value)}
            placeholder='{ "approved": true }'
          />
        </div>
      </div>
      <div>
        <Button type="submit" variant="outline" disabled={disabled}>
          Gửi tín hiệu
        </Button>
      </div>
    </form>
  );
}
