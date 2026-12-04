'use client';

import {
  can,
  WORKFLOW_RUN_STATUSES,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@forgeflow/contracts';
import { RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDateTime, formatRelative } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { RUN_STATUS_LABELS, runNote, runStatusVariant, WORKFLOW_LABELS } from '../labels';
import { workflowsApi } from '../workflows-api';

const ALL = 'all';
/** Runs move on their own; the list refreshes while it is open. */
const REFRESH_MS = 10_000;

/** The organization's workflow runs (background jobs such as gathering incident evidence). */
export function WorkflowRunsView() {
  const organization = useOrganization();
  const allowed = can(organization.role, 'workflows.read');
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Workflow</h1>
        <p className="text-sm text-muted-foreground">
          Các tác vụ nền nhiều bước của {organization.name} (thu thập bằng chứng cho incident, khắc
          phục đã được duyệt): mỗi bước được lưu lại, nên run tiếp tục đúng chỗ nếu worker khởi động
          lại.
        </p>
      </div>
      {allowed ? (
        <RunsCard />
      ) : (
        <p className="text-sm text-muted-foreground">
          Chỉ chủ sở hữu và quản trị viên xem được các workflow run.
        </p>
      )}
    </div>
  );
}

function RunsCard() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [status, setStatus] = useState<WorkflowRunStatus | typeof ALL>(ALL);
  const [runs, setRuns] = useState<WorkflowRun[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const listRef = useRef(0);
  const load = useCallback(
    async (cursor?: string) => {
      const list = cursor ? listRef.current : ++listRef.current;
      try {
        const page = await withAccessToken((t) =>
          workflowsApi.list(t, organization.id, {
            status: status === ALL ? undefined : status,
            cursor,
          }),
        );
        if (list !== listRef.current) return;
        setError(null);
        setRuns((previous) => (cursor ? [...(previous ?? []), ...page.runs] : page.runs));
        setCounts(page.counts);
        setNextCursor(page.nextCursor);
      } catch (loadError) {
        if (list === listRef.current) setError(errorMessage(loadError));
      }
    },
    [withAccessToken, organization.id, status],
  );

  useEffect(() => {
    setRuns(null);
    void load();
  }, [load]);

  // Refresh the first page now and then, unless more pages were loaded (it would drop them).
  const pagesLoaded = useRef(1);
  useEffect(() => {
    pagesLoaded.current = 1;
    const timer = setInterval(() => {
      if (pagesLoaded.current === 1 && document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    pagesLoaded.current += 1;
    await load(nextCursor);
    setLoadingMore(false);
  }

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const filters: Array<[WorkflowRunStatus | typeof ALL, string, number]> = [
    [ALL, 'Tất cả', total],
    ...WORKFLOW_RUN_STATUSES.map(
      (s) => [s, RUN_STATUS_LABELS[s], counts[s] ?? 0] as [WorkflowRunStatus, string, number],
    ),
  ];

  return (
    <>
      <div
        className="flex flex-wrap items-center gap-2"
        role="group"
        aria-label="Lọc theo trạng thái"
      >
        {filters.map(([value, label, n]) => (
          <Button
            key={value}
            size="sm"
            variant={status === value ? 'default' : 'outline'}
            aria-pressed={status === value}
            onClick={() => setStatus(value)}
          >
            {label}
            <span className="tabular-nums opacity-70">{n}</span>
          </Button>
        ))}
        <Button
          size="sm"
          variant="ghost"
          aria-label="Tải lại"
          onClick={() => {
            pagesLoaded.current = 1;
            void load();
          }}
        >
          <RefreshCw />
        </Button>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4">
          <FormError message={error} />
          {runs === null && !error ? (
            <div className="flex justify-center py-6">
              <Spinner className="size-5" />
            </div>
          ) : null}
          {runs?.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {status === ALL
                ? 'Chưa có workflow run nào. Run được tạo khi có việc nền, ví dụ khi incident mở và ForgeFlow thu thập bằng chứng.'
                : 'Không có run nào ở trạng thái này.'}
            </p>
          ) : null}
          {runs && runs.length > 0 ? <RunsTable runs={runs} /> : null}
          {nextCursor ? (
            <div className="flex justify-center">
              <Button variant="outline" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? <Spinner /> : null}
                Xem thêm
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </>
  );
}

function RunsTable({ runs }: { runs: WorkflowRun[] }) {
  const organization = useOrganization();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Workflow</TableHead>
          <TableHead>Trạng thái</TableHead>
          <TableHead className="hidden md:table-cell">Lần nhận</TableHead>
          <TableHead>Tạo</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => {
          const note = runNote(run);
          return (
            <TableRow key={run.id}>
              <TableCell className="whitespace-normal">
                <Link
                  href={`/orgs/${organization.id}/workflows/${encodeURIComponent(run.id)}`}
                  className="font-medium hover:underline"
                >
                  {WORKFLOW_LABELS[run.workflow] ?? run.workflow}
                </Link>
                <div className="font-mono text-xs break-all text-muted-foreground">{run.id}</div>
              </TableCell>
              <TableCell className="whitespace-normal">
                <Badge variant={runStatusVariant(run.status)}>
                  {RUN_STATUS_LABELS[run.status]}
                </Badge>
                {note ? (
                  <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{note}</div>
                ) : null}
              </TableCell>
              <TableCell className="hidden tabular-nums md:table-cell">{run.claimCount}</TableCell>
              <TableCell className="text-muted-foreground">
                <time dateTime={run.createdAt} title={formatDateTime(run.createdAt)}>
                  {formatRelative(run.createdAt)}
                </time>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
