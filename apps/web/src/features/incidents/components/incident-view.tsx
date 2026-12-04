'use client';

import {
  can,
  ErrorCode,
  SEVERITIES,
  type IncidentDetail,
  type IncidentStatus,
  type Member,
  type Severity,
  type UpdateIncidentRequest,
} from '@forgeflow/contracts';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
import { safeHref } from '@/features/integrations/labels';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { organizationsApi } from '@/features/organizations/organizations-api';
import { IncidentRemediationCard } from '@/features/remediation/components/incident-remediation-card';
import { EvidenceCard } from '@/features/telemetry/components/evidence-card';
import { ApiError } from '@/lib/api-client';
import { incidentsApi } from '../incidents-api';
import {
  describeIncidentEvent,
  INCIDENT_STATUS_LABELS,
  nextStatuses,
  notificationEventLabel,
  NOTIFICATION_STATUS_LABELS,
  remediationEventDetail,
  remediationEventLink,
  SEVERITY_LABELS,
  severityVariant,
  STATUS_ACTION_LABELS,
  statusVariant,
} from '../labels';
import { useIncidentStream } from '../use-incident-stream';
import { LiveBadge } from './incidents-view';

const UNASSIGNED = 'none';

function person(p: { name: string | null; email: string } | null): string {
  return p ? (p.name ?? p.email) : 'ForgeFlow';
}

/** One incident: what happened (alerts, deployments, timeline) and working it. */
export function IncidentView() {
  const organization = useOrganization();
  const { incidentId } = useParams<{ incidentId: string }>();
  const { withAccessToken } = useAuth();
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const mayManage = can(organization.role, 'incidents.manage');

  const load = useCallback(async () => {
    try {
      setIncident(await withAccessToken((t) => incidentsApi.get(t, organization.id, incidentId)));
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id, incidentId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!mayManage) return;
    void withAccessToken((t) => organizationsApi.members(t, organization.id))
      .then(setMembers)
      .catch(() => setMembers([]));
  }, [withAccessToken, organization.id, mayManage]);

  /** Counts the stream's news of this incident, so the evidence reloads with it. */
  const [streamTick, setStreamTick] = useState(0);
  const live = useIncidentStream(organization.id, {
    onIncident: (event) => {
      if (event.incidentId !== incidentId) return;
      void load();
      setStreamTick((n) => n + 1);
    },
    onResync: () => {
      void load();
      setStreamTick((n) => n + 1);
    },
  });

  async function change(body: Omit<UpdateIncidentRequest, 'version'>) {
    if (!incident) return;
    setSaving(true);
    setNotice(null);
    try {
      await withAccessToken((t) =>
        incidentsApi.update(t, organization.id, incident.id, {
          ...body,
          version: incident.version,
        }),
      );
      await load();
    } catch (changeError) {
      if (changeError instanceof ApiError && changeError.code === ErrorCode.VersionConflict) {
        setNotice('Incident vừa được người khác thay đổi. Đã tải lại, hãy xem rồi thử lại.');
        await load();
      } else {
        setNotice(errorMessage(changeError));
      }
    } finally {
      setSaving(false);
    }
  }

  if (!incident) {
    return error ? (
      <FormError message={error} />
    ) : (
      <div className="flex justify-center py-12">
        <Spinner className="size-6" />
      </div>
    );
  }

  const statusButtons = nextStatuses(incident.status).map((status) => {
    const button = (
      <Button
        key={status}
        variant={status === 'resolved' ? 'default' : 'outline'}
        disabled={saving}
        onClick={
          status === 'resolved' && incident.alerts.firing > 0
            ? undefined
            : () => void change({ status })
        }
      >
        {STATUS_ACTION_LABELS[status]}
      </Button>
    );
    if (status !== 'resolved' || incident.alerts.firing === 0) return button;
    return (
      <ConfirmDialog
        key={status}
        trigger={button}
        title="Vẫn còn alert đang bắn"
        description={`${incident.alerts.firing} alert của incident này vẫn đang bắn. Đánh dấu đã xử lý dù vậy?`}
        confirmLabel="Vẫn đánh dấu đã xử lý"
        onConfirm={() => void change({ status: 'resolved' as IncidentStatus, confirm: true })}
      />
    );
  });

  return (
    <div className="flex flex-col gap-6">
      <Button variant="ghost" size="sm" className="-ml-2.5 self-start" asChild>
        <Link href={`/orgs/${organization.id}/incidents`}>
          <ArrowLeft />
          Incident
        </Link>
      </Button>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={severityVariant(incident.severity)}>
            {SEVERITY_LABELS[incident.severity]}
          </Badge>
          <Badge variant={statusVariant(incident.status)}>
            {INCIDENT_STATUS_LABELS[incident.status]}
          </Badge>
          <LiveBadge status={live} />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{incident.title}</h1>
        <p className="text-sm text-muted-foreground">
          {incident.project.name}
          {incident.environment ? ` · ${incident.environment.name}` : ''} · bắt đầu{' '}
          <time dateTime={incident.startedAt} title={formatDateTime(incident.startedAt)}>
            {formatRelative(incident.startedAt)}
          </time>
          {incident.source === 'manual' ? ' · mở tay' : ''}
        </p>
        {incident.description ? (
          <p className="text-sm whitespace-pre-wrap">{incident.description}</p>
        ) : null}
      </div>

      <FormError message={notice} />

      <Card>
        <CardHeader>
          <CardTitle>Xử lý</CardTitle>
          <CardDescription>
            {incident.acknowledgedAt
              ? `${person(incident.acknowledgedBy)} nhận xử lý ${formatRelative(incident.acknowledgedAt)}.`
              : 'Chưa ai nhận xử lý.'}{' '}
            {incident.resolvedAt
              ? `${person(incident.resolvedBy)} đánh dấu đã xử lý ${formatRelative(incident.resolvedAt)}.`
              : ''}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {mayManage ? (
            <>
              {statusButtons.length > 0 ? (
                <div className="flex flex-wrap gap-2">{statusButtons}</div>
              ) : null}
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-medium">Mức độ</span>
                  <Select
                    value={incident.severity}
                    disabled={saving}
                    onValueChange={(v) => void change({ severity: v as Severity })}
                  >
                    <SelectTrigger aria-label="Mức độ">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SEVERITIES.map((s) => (
                        <SelectItem key={s} value={s}>
                          {SEVERITY_LABELS[s]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-medium">Người phụ trách</span>
                  <Select
                    value={incident.assignee?.id ?? UNASSIGNED}
                    disabled={saving}
                    onValueChange={(v) => void change({ assigneeId: v === UNASSIGNED ? null : v })}
                  >
                    <SelectTrigger aria-label="Người phụ trách">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={UNASSIGNED}>Chưa giao</SelectItem>
                      {members.map((m) => (
                        <SelectItem key={m.userId} value={m.userId}>
                          {m.name ?? m.email}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Người phụ trách: {incident.assignee ? person(incident.assignee) : 'chưa giao'}.
            </p>
          )}
        </CardContent>
      </Card>

      <EvidenceCard
        incidentId={incident.id}
        startedAt={incident.startedAt}
        refreshKey={streamTick}
      />

      <IncidentRemediationCard incident={incident} refreshKey={streamTick} />

      <Card>
        <CardHeader>
          <CardTitle>Diễn biến</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <ol className="flex flex-col gap-3">
            {incident.timeline.map((event) => (
              <li key={event.id} className="flex flex-col gap-0.5 border-l-2 pl-3">
                <div className="text-sm">
                  <span className="font-medium">{person(event.actor)}</span>{' '}
                  <span className="text-muted-foreground">·</span> {describeIncidentEvent(event)}
                </div>
                {event.type === 'note' && typeof event.data.body === 'string' ? (
                  <p className="text-sm whitespace-pre-wrap">{event.data.body}</p>
                ) : null}
                {remediationEventDetail(event) ? (
                  <p className="text-sm whitespace-pre-wrap text-muted-foreground">
                    {remediationEventDetail(event)}
                  </p>
                ) : null}
                {remediationEventLink(event) ? (
                  <Link
                    href={`/orgs/${organization.id}/approvals/${remediationEventLink(event)}`}
                    className="text-xs text-muted-foreground hover:underline"
                  >
                    Xem đề xuất khắc phục
                  </Link>
                ) : null}
                {event.type === 'deployment' && safeHref(event.data.url as string | null) ? (
                  <a
                    href={safeHref(event.data.url as string | null)!}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline"
                  >
                    Log deploy <ExternalLink className="size-3" />
                  </a>
                ) : null}
                <time
                  className="text-xs text-muted-foreground"
                  dateTime={event.createdAt}
                  title={formatDateTime(event.createdAt)}
                >
                  {formatRelative(event.createdAt)}
                </time>
              </li>
            ))}
          </ol>
          {mayManage ? <NoteForm incidentId={incident.id} onAdded={() => void load()} /> : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Alert</CardTitle>
          <CardDescription>
            {incident.alerts.firing} đang bắn, {incident.alerts.resolved} đã hết.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {incident.alertList.length === 0 ? (
            <p className="text-sm text-muted-foreground">Incident mở tay, không có alert.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Alert</TableHead>
                  <TableHead>Trạng thái</TableHead>
                  <TableHead className="hidden md:table-cell">Label</TableHead>
                  <TableHead>Bắt đầu</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {incident.alertList.map((alert) => (
                  <TableRow key={alert.id}>
                    <TableCell className="whitespace-normal">
                      <div className="font-medium">{alert.name}</div>
                      {alert.annotations.summary ? (
                        <div className="text-xs text-muted-foreground">
                          {alert.annotations.summary}
                        </div>
                      ) : null}
                      {safeHref(alert.sourceUrl) ? (
                        <a
                          href={safeHref(alert.sourceUrl)!}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:underline"
                        >
                          Nguồn <ExternalLink className="size-3" />
                        </a>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Badge variant={alert.status === 'firing' ? 'destructive' : 'secondary'}>
                        {alert.status === 'firing' ? 'Đang bắn' : 'Đã hết'}
                      </Badge>
                    </TableCell>
                    <TableCell className="hidden max-w-md whitespace-normal md:table-cell">
                      <Labels labels={alert.labels} />
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      <time dateTime={alert.startsAt} title={formatDateTime(alert.startsAt)}>
                        {formatRelative(alert.startsAt)}
                      </time>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Email thông báo</CardTitle>
        </CardHeader>
        <CardContent>
          {incident.notifications.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Không có quy tắc thông báo nào khớp incident này.
            </p>
          ) : (
            <ul className="flex flex-col gap-1 text-sm">
              {incident.notifications.map((n) => (
                <li key={n.id}>
                  {person(n.recipient)} · {notificationEventLabel(n.event)} ·{' '}
                  <span className="text-muted-foreground">
                    {NOTIFICATION_STATUS_LABELS[n.status]}
                    {n.status === 'pending' && n.reason ? ` (${n.reason})` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function Labels({ labels }: { labels: Record<string, string> }) {
  return (
    <div className="flex flex-wrap gap-1">
      {Object.entries(labels).map(([key, value]) => (
        <Badge key={key} variant="outline" className="font-mono text-xs font-normal">
          {key}={value}
        </Badge>
      ))}
    </div>
  );
}

function NoteForm({ incidentId, onAdded }: { incidentId: string; onAdded: () => void }) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await withAccessToken((t) => incidentsApi.addNote(t, organization.id, incidentId, body));
      setBody('');
      onAdded();
    } catch (noteError) {
      setError(errorMessage(noteError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
      <FormError message={error} />
      <Textarea
        aria-label="Ghi chú"
        placeholder="Đã làm gì, thấy gì…"
        required
        maxLength={5000}
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      <Button
        type="submit"
        variant="outline"
        className="self-start"
        disabled={saving || !body.trim()}
      >
        {saving ? <Spinner /> : null}
        Thêm ghi chú
      </Button>
    </form>
  );
}
