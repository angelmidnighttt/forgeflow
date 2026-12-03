'use client';

import {
  can,
  ErrorCode,
  type DeploymentData,
  type Evidence,
  type Investigation,
  type LogData,
  type TraceData,
} from '@forgeflow/contracts';
import { AlertTriangle, ExternalLink, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { formatDateTime } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { DEPLOYMENT_STATUS_LABELS, safeHref } from '@/features/integrations/labels';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { ApiError } from '@/lib/api-client';
import {
  EVIDENCE_STATUS_LABELS,
  INVESTIGATION_STATUS_LABELS,
  TEMPLATE_KIND_LABELS,
} from '../labels';
import { telemetryApi } from '../telemetry-api';
import { MetricChart, type ChartMarker } from './metric-chart';

const clock = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' });
const clockSeconds = new Intl.DateTimeFormat('vi-VN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** "12 phút trước khi bắt đầu", "3 phút sau". */
function relativeToStart(at: string, startedAt: string): string {
  const minutes = Math.round((new Date(at).getTime() - new Date(startedAt).getTime()) / 60_000);
  if (minutes === 0) return 'lúc bắt đầu';
  return minutes < 0 ? `${-minutes} phút trước khi bắt đầu` : `${minutes} phút sau khi bắt đầu`;
}

function formatMs(ms: number): string {
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

/**
 * What ForgeFlow gathered about the incident: the deployments around it and the results of the
 * project's queries (metrics, logs, traces), from its latest investigation. `refreshKey` changes
 * when the incident stream says the incident changed (an investigation finishing announces it).
 */
export function EvidenceCard({
  incidentId,
  startedAt,
  refreshKey,
}: {
  incidentId: string;
  startedAt: string;
  refreshKey: number;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const mayManage = can(organization.role, 'incidents.manage');
  const [investigation, setInvestigation] = useState<Investigation | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  const load = useCallback(async () => {
    try {
      setInvestigation(
        await withAccessToken((t) =>
          telemetryApi.latestInvestigation(t, organization.id, incidentId),
        ),
      );
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id, incidentId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const busy = investigation?.status === 'pending' || investigation?.status === 'running';
  // The stream announces the end; this covers a stream that is down.
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [busy, load]);

  async function investigate() {
    setRequesting(true);
    setError(null);
    try {
      setInvestigation(
        await withAccessToken((t) => telemetryApi.investigate(t, organization.id, incidentId)),
      );
    } catch (requestError) {
      if (requestError instanceof ApiError && requestError.code === ErrorCode.Conflict) {
        setError('Đang thu thập bằng chứng rồi, chờ lần này xong đã.');
        await load();
      } else {
        setError(errorMessage(requestError));
      }
    } finally {
      setRequesting(false);
    }
  }

  const deployments =
    (investigation?.evidence.find((e) => e.kind === 'deployment')?.data as DeploymentData | null)
      ?.deployments ?? [];
  const markers: ChartMarker[] = [
    { at: startedAt, label: 'Incident bắt đầu', kind: 'incident' },
    ...deployments.map((d) => ({
      at: d.at,
      label: `Deploy ${d.version ?? d.sha?.slice(0, 7) ?? ''} lúc ${clock.format(new Date(d.at))}`,
      kind: 'deployment' as const,
    })),
  ];

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle className="flex items-center gap-2">
            Bằng chứng
            {investigation ? (
              <Badge variant={investigation.status === 'failed' ? 'destructive' : 'secondary'}>
                {busy ? <Spinner className="size-3" /> : null}
                {INVESTIGATION_STATUS_LABELS[investigation.status]}
              </Badge>
            ) : null}
          </CardTitle>
          <CardDescription>
            {investigation
              ? `Metric, log, trace từ ${clock.format(new Date(investigation.windowStart))} đến ${clock.format(new Date(investigation.windowEnd))}, và các lần deploy quanh lúc đó. ${
                  investigation.trigger === 'manual'
                    ? `Thu thập lại theo yêu cầu${investigation.requestedBy ? ` của ${investigation.requestedBy.name ?? investigation.requestedBy.email}` : ''}`
                    : 'Thu thập khi incident mở'
                }, ${formatDateTime(investigation.createdAt)}.`
              : 'Metric, log, trace và các lần deploy quanh lúc incident bắt đầu.'}
            {investigation && can(organization.role, 'workflows.read') ? (
              <>
                {' '}
                <Link
                  href={`/orgs/${organization.id}/workflows/${encodeURIComponent(`investigation:${investigation.id}`)}`}
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  Xem từng bước
                </Link>
              </>
            ) : null}
          </CardDescription>
        </div>
        {mayManage ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void investigate()}
            disabled={requesting || busy || investigation === undefined}
          >
            {requesting ? <Spinner /> : <RefreshCw />}
            Thu thập lại
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <FormError message={error} />
        {investigation === undefined && !error ? <Spinner className="size-5" /> : null}
        {investigation === null ? (
          <p className="text-sm text-muted-foreground">
            Chưa có lần thu thập nào cho incident này.
          </p>
        ) : null}
        {investigation && busy && investigation.evidence.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-4" />
            Đang chạy các truy vấn của project…
          </p>
        ) : null}
        {investigation?.status === 'failed' ? (
          <FormError message={investigation.error ?? 'Thu thập bằng chứng không thành công.'} />
        ) : null}
        {investigation?.evidence.map((evidence) => (
          <EvidenceItem
            key={evidence.id}
            evidence={evidence}
            investigation={investigation}
            startedAt={startedAt}
            markers={markers}
          />
        ))}
        {investigation?.status === 'done' && investigation.evidence.length === 1 ? (
          <p className="text-sm text-muted-foreground">
            Project chưa có truy vấn nào: thêm truy vấn metric, log, trace ở trang project để
            ForgeFlow thu thập thêm.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function EvidenceItem({
  evidence,
  investigation,
  startedAt,
  markers,
}: {
  evidence: Evidence;
  investigation: Investigation;
  startedAt: string;
  markers: ChartMarker[];
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">{evidence.title}</h3>
        {evidence.kind !== 'deployment' ? (
          <Badge variant="outline">{TEMPLATE_KIND_LABELS[evidence.kind]}</Badge>
        ) : null}
        {evidence.datasource ? (
          <span className="text-xs text-muted-foreground">từ {evidence.datasource.name}</span>
        ) : null}
        {evidence.status !== 'ok' ? (
          <Badge variant={evidence.status === 'error' ? 'destructive' : 'secondary'}>
            {evidence.status === 'error' ? <AlertTriangle /> : null}
            {EVIDENCE_STATUS_LABELS[evidence.status]}
          </Badge>
        ) : null}
      </div>
      {evidence.note ? (
        <p className="text-xs break-words text-muted-foreground">{evidence.note}</p>
      ) : null}
      {evidence.kind === 'deployment' && evidence.data ? (
        <DeploymentList data={evidence.data} startedAt={startedAt} />
      ) : null}
      {evidence.kind === 'metric' && evidence.data && evidence.data.series.length > 0 ? (
        <MetricChart
          data={evidence.data}
          windowStart={investigation.windowStart}
          windowEnd={investigation.windowEnd}
          markers={markers}
          title={evidence.title}
        />
      ) : null}
      {evidence.kind === 'log' && evidence.data && evidence.data.lines.length > 0 ? (
        <LogLines data={evidence.data} />
      ) : null}
      {evidence.kind === 'trace' && evidence.data && evidence.data.traces.length > 0 ? (
        <TraceList data={evidence.data} />
      ) : null}
      {evidence.query ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground select-none">Truy vấn</summary>
          <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-2 font-mono whitespace-pre-wrap">
            {evidence.query}
          </pre>
        </details>
      ) : null}
    </section>
  );
}

function DeploymentList({ data, startedAt }: { data: DeploymentData; startedAt: string }) {
  if (data.deployments.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {data.deployments.map((d) => {
        const href = safeHref(d.url);
        return (
          <li key={d.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-mono text-xs">{d.version ?? d.sha?.slice(0, 7) ?? '—'}</span>
            {d.environment ? (
              <span className="text-xs text-muted-foreground">{d.environment}</span>
            ) : null}
            <Badge variant="outline">
              {DEPLOYMENT_STATUS_LABELS[d.status as keyof typeof DEPLOYMENT_STATUS_LABELS] ??
                d.status}
            </Badge>
            <span className="text-xs text-muted-foreground">
              {clock.format(new Date(d.at))} · {relativeToStart(d.at, startedAt)}
            </span>
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="text-xs underline underline-offset-4"
              >
                Chi tiết
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function LogLines({ data }: { data: LogData }) {
  return (
    <ol className="max-h-80 overflow-auto rounded-md border font-mono text-xs">
      {data.lines.map((line, i) => (
        <li key={i} className="flex gap-3 border-b px-2 py-1 last:border-b-0">
          <time className="shrink-0 text-muted-foreground tabular-nums" dateTime={line.at}>
            {clockSeconds.format(new Date(line.at))}
          </time>
          {(line.labels.level ?? line.labels.detected_level) ? (
            <span className="w-12 shrink-0 text-muted-foreground uppercase">
              {line.labels.level ?? line.labels.detected_level}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 break-all whitespace-pre-wrap">{line.line}</span>
          {line.labels.trace_id ? (
            <span
              className="shrink-0 text-muted-foreground"
              title={`Trace ${line.labels.trace_id}`}
            >
              trace {line.labels.trace_id.slice(0, 8)}
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function TraceList({ data }: { data: TraceData }) {
  return (
    <ul className="viz-root flex flex-col gap-3">
      {data.traces.map((trace) => {
        const href = safeHref(trace.url);
        return (
          <li key={trace.traceId} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
              <span className="font-medium">{trace.rootService || '?'}</span>
              <span className="break-all">{trace.rootName}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatMs(trace.durationMs)} · {clockSeconds.format(new Date(trace.at))}
              </span>
              <code className="font-mono text-xs text-muted-foreground">
                {trace.traceId.slice(0, 16)}
              </code>
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs underline underline-offset-4"
                >
                  Mở trace
                  <ExternalLink className="size-3" />
                </a>
              ) : null}
            </div>
            {trace.spans && trace.spans.length > 0 ? (
              <SpanWaterfall spans={trace.spans} total={trace.durationMs} />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** The first spans of a trace on its timeline; errors in the critical colour, named "lỗi". */
function SpanWaterfall({
  spans,
  total,
}: {
  spans: NonNullable<TraceData['traces'][number]['spans']>;
  total: number;
}) {
  const span = Math.max(total, ...spans.map((s) => s.offsetMs + s.durationMs), 0.001);
  return (
    <ol className="flex flex-col gap-0.5 rounded-md border p-2 text-xs">
      {spans.map((s, i) => (
        <li key={i} className="grid grid-cols-[minmax(0,14rem)_1fr] items-center gap-2">
          <span
            className="truncate"
            style={{ paddingLeft: `${Math.min(s.depth, 8) * 0.75}rem` }}
            title={`${s.service}: ${s.name}`}
          >
            {s.error ? <span className="font-medium text-destructive">lỗi · </span> : null}
            {s.name}
          </span>
          <span className="relative h-3" title={`${s.name}: ${formatMs(s.durationMs)}`}>
            <span
              className="absolute top-0.5 h-2 rounded-sm"
              style={{
                left: `${(s.offsetMs / span) * 100}%`,
                width: `max(2px, ${(s.durationMs / span) * 100}%)`,
                background: s.error ? 'var(--viz-critical)' : 'var(--viz-series-1)',
              }}
            />
          </span>
        </li>
      ))}
    </ol>
  );
}
