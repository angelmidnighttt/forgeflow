'use client';

import { can, type AutomationSettings, type Recommendation } from '@forgeflow/contracts';
import { OctagonX, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import {
  RECOMMENDATION_STATUS_LABELS,
  recommendationStatusVariant,
  recommendationTitle,
} from '../labels';
import { remediationApi } from '../remediation-api';

/** Recommendations move on their own; the list refreshes while it is open. */
const REFRESH_MS = 10_000;

type Filter = 'active' | 'awaiting' | 'all';

const FILTERS: Array<[Filter, string]> = [
  ['awaiting', 'Chờ phê duyệt'],
  ['active', 'Chưa kết thúc'],
  ['all', 'Tất cả'],
];

function person(p: { name: string | null; email: string } | null): string {
  return p ? (p.name ?? p.email) : 'Tài khoản đã bị xoá';
}

/** The Approvals page: proposed remediations, what they wait for, and how they ended. */
export function ApprovalsView() {
  const organization = useOrganization();
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Phê duyệt</h1>
        <p className="text-sm text-muted-foreground">
          Các đề xuất khắc phục incident của {organization.name}. ForgeFlow chỉ thực hiện một action
          đã được cấu hình sẵn cho environment, sau khi đủ người duyệt, rồi kiểm tra environment đã
          hồi phục chưa: hồi phục thì incident được đánh dấu đã xử lý, không thì incident vẫn mở và
          người liên quan được báo.
        </p>
      </div>
      <KillSwitchNotice />
      <RecommendationsList />
    </div>
  );
}

/** Says so when no remediation can run (the organization's or the operators' kill switch). */
export function KillSwitchNotice() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [settings, setSettings] = useState<AutomationSettings | null>(null);

  useEffect(() => {
    void withAccessToken((t) => remediationApi.settings(t, organization.id))
      .then(setSettings)
      .catch(() => setSettings(null));
  }, [withAccessToken, organization.id]);

  if (!settings) return null;
  if (!settings.killSwitch.on && !settings.globalKillSwitch.on) return null;
  const global = settings.globalKillSwitch.on;
  const reason = global ? settings.globalKillSwitch.reason : settings.killSwitch.reason;
  return (
    <Alert variant="destructive">
      <OctagonX />
      <AlertTitle>Kill switch đang bật: không khắc phục nào được thực hiện</AlertTitle>
      <AlertDescription>
        {global
          ? 'Đội vận hành ForgeFlow đã tạm dừng khắc phục tự động cho mọi organization.'
          : `${settings.killSwitch.changedBy ? person(settings.killSwitch.changedBy) : 'Một quản trị viên'} đã bật kill switch${settings.killSwitch.changedAt ? ` ${formatRelative(settings.killSwitch.changedAt)}` : ''}.`}
        {reason ? ` Lý do: ${reason}` : ''}
        {!global && can(organization.role, 'automation.kill_switch') ? (
          <>
            {' '}
            <Link href={`/orgs/${organization.id}/settings`} className="underline">
              Tắt trong Cài đặt
            </Link>
            .
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function RecommendationsList() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [filter, setFilter] = useState<Filter>('awaiting');
  const [items, setItems] = useState<Recommendation[] | null>(null);
  const [awaiting, setAwaiting] = useState<number | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const listRef = useRef(0);
  const load = useCallback(
    async (cursor?: string) => {
      const list = cursor ? listRef.current : ++listRef.current;
      try {
        const page = await withAccessToken((t) =>
          remediationApi.recommendations(t, organization.id, {
            ...(filter === 'awaiting' ? { status: 'awaiting_approval' as const } : {}),
            ...(filter === 'active' ? { active: true } : {}),
            cursor,
          }),
        );
        if (list !== listRef.current) return;
        setError(null);
        setItems((previous) =>
          cursor ? [...(previous ?? []), ...page.recommendations] : page.recommendations,
        );
        setAwaiting(page.awaitingApproval);
        setNextCursor(page.nextCursor);
      } catch (loadError) {
        if (list === listRef.current) setError(errorMessage(loadError));
      }
    },
    [withAccessToken, organization.id, filter],
  );

  useEffect(() => {
    setItems(null);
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

  return (
    <>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Lọc đề xuất">
        {FILTERS.map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            variant={filter === value ? 'default' : 'outline'}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
            {value === 'awaiting' && awaiting !== null ? (
              <span className="tabular-nums opacity-70">{awaiting}</span>
            ) : null}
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
          {items === null && !error ? (
            <div className="flex justify-center py-6">
              <Spinner className="size-5" />
            </div>
          ) : null}
          {items?.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {filter === 'all'
                ? 'Chưa có đề xuất khắc phục nào. Đề xuất từ trang của một incident, khi environment của nó đã có action khắc phục.'
                : filter === 'awaiting'
                  ? 'Không có đề xuất nào chờ phê duyệt.'
                  : 'Không có đề xuất nào đang chờ hay đang chạy.'}
            </p>
          ) : null}
          {items && items.length > 0 ? <RecommendationsTable items={items} /> : null}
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

export function RecommendationsTable({
  items,
  showIncident = true,
}: {
  items: Recommendation[];
  showIncident?: boolean;
}) {
  const organization = useOrganization();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Đề xuất</TableHead>
          <TableHead>Trạng thái</TableHead>
          <TableHead className="hidden md:table-cell">Phiếu duyệt</TableHead>
          <TableHead className="hidden md:table-cell">Người đề xuất</TableHead>
          <TableHead>Tạo</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.id}>
            <TableCell className="whitespace-normal">
              <Link
                href={`/orgs/${organization.id}/approvals/${item.id}`}
                className="font-medium hover:underline"
              >
                {recommendationTitle(item.title)}
              </Link>
              <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                {showIncident ? <span>Incident “{item.incident.title}” ·</span> : null}
                <span>
                  {item.project.name} / {item.environment.name}
                </span>
                {item.environment.protected ? (
                  <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                    được bảo vệ
                  </Badge>
                ) : null}
              </div>
            </TableCell>
            <TableCell className="whitespace-normal">
              <Badge variant={recommendationStatusVariant(item.status)}>
                {RECOMMENDATION_STATUS_LABELS[item.status]}
              </Badge>
            </TableCell>
            <TableCell className="hidden tabular-nums md:table-cell">
              {item.approval.approvals}/{item.approval.requiredApprovals}
            </TableCell>
            <TableCell className="hidden whitespace-normal md:table-cell">
              {item.source === 'ai' ? 'AI' : person(item.requestedBy)}
            </TableCell>
            <TableCell className="text-muted-foreground">
              <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>
                {formatRelative(item.createdAt)}
              </time>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
