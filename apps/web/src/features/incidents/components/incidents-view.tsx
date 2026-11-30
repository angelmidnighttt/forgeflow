'use client';

import {
  can,
  SEVERITIES,
  type CreateIncidentRequest,
  type Incident,
  type Project,
  type Severity,
} from '@forgeflow/contracts';
import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { projectsApi } from '@/features/projects/projects-api';
import { incidentsApi } from '../incidents-api';
import { INCIDENT_STATUS_LABELS, SEVERITY_LABELS, severityVariant, statusVariant } from '../labels';
import { useIncidentStream, type StreamStatus } from '../use-incident-stream';

const ALL = 'all';
/** Changes arriving together (an alert storm) reload the list once. */
const RELOAD_DEBOUNCE_MS = 300;

interface Filters {
  active: string;
  severity: string;
  projectId: string;
}

export function LiveBadge({ status }: { status: StreamStatus }) {
  if (status === 'live') {
    return (
      <Badge variant="outline" className="gap-1.5">
        <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
        Trực tiếp
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="gap-1.5 text-muted-foreground">
      <span className="size-2 rounded-full bg-muted-foreground/50" aria-hidden />
      {status === 'connecting' ? 'Đang kết nối…' : 'Mất kết nối, đang thử lại…'}
    </Badge>
  );
}

/** The organization's incidents, newest first, updated live. */
export function IncidentsView() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [filters, setFilters] = useState<Filters>({
    active: 'true',
    severity: ALL,
    projectId: ALL,
  });
  const [projects, setProjects] = useState<Project[]>([]);
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const mayManage = can(organization.role, 'incidents.manage');

  useEffect(() => {
    void withAccessToken((t) => projectsApi.list(t, organization.id))
      .then(setProjects)
      .catch(() => setProjects([]));
  }, [withAccessToken, organization.id]);

  const listRef = useRef(0);
  const load = useCallback(
    async (cursor?: string) => {
      const list = cursor ? listRef.current : ++listRef.current;
      try {
        const page = await withAccessToken((t) =>
          incidentsApi.list(t, organization.id, {
            active: filters.active === ALL ? undefined : filters.active,
            severity: filters.severity === ALL ? undefined : filters.severity,
            projectId: filters.projectId === ALL ? undefined : filters.projectId,
            cursor,
          }),
        );
        if (list !== listRef.current) return;
        setError(null);
        setIncidents((previous) =>
          cursor ? [...(previous ?? []), ...page.incidents] : page.incidents,
        );
        setNextCursor(page.nextCursor);
      } catch (loadError) {
        if (list === listRef.current) setError(errorMessage(loadError));
      }
    },
    [withAccessToken, organization.id, filters],
  );

  useEffect(() => {
    setIncidents(null);
    void load();
  }, [load]);

  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reloadSoon = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), RELOAD_DEBOUNCE_MS);
  }, [load]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const live = useIncidentStream(organization.id, { onIncident: reloadSoon, onResync: reloadSoon });

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    await load(nextCursor);
    setLoadingMore(false);
  }

  const setFilter = (key: keyof Filters) => (value: string) =>
    setFilters((current) => ({ ...current, [key]: value }));

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">Incident</h1>
            <LiveBadge status={live} />
          </div>
          <p className="text-sm text-muted-foreground">
            Sự cố của các project: mở tự động từ alert (mỗi project, environment và tên alert một
            incident), hoặc mở tay.
          </p>
        </div>
        {mayManage && !creating ? (
          <Button onClick={() => setCreating(true)}>
            <Plus />
            Mở incident
          </Button>
        ) : null}
      </div>

      {creating ? (
        <CreateIncidentCard projects={projects} onDone={() => setCreating(false)} />
      ) : null}

      <div className="flex flex-wrap gap-3">
        <Select value={filters.active} onValueChange={setFilter('active')}>
          <SelectTrigger className="min-w-40" aria-label="Lọc theo trạng thái">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="true">Đang mở</SelectItem>
            <SelectItem value="false">Đã xử lý</SelectItem>
            <SelectItem value={ALL}>Tất cả</SelectItem>
          </SelectContent>
        </Select>
        <Select value={filters.severity} onValueChange={setFilter('severity')}>
          <SelectTrigger className="min-w-40" aria-label="Lọc theo mức độ">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Mọi mức độ</SelectItem>
            {SEVERITIES.map((severity) => (
              <SelectItem key={severity} value={severity}>
                {SEVERITY_LABELS[severity]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={filters.projectId} onValueChange={setFilter('projectId')}>
          <SelectTrigger className="min-w-44" aria-label="Lọc theo project">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Mọi project</SelectItem>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4">
          <FormError message={error} />
          {incidents === null && !error ? (
            <div className="flex justify-center py-6">
              <Spinner className="size-5" />
            </div>
          ) : null}
          {incidents?.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {filters.active === 'true'
                ? 'Không có incident nào đang mở.'
                : 'Không có incident nào khớp bộ lọc.'}{' '}
              Alert từ Prometheus/Alertmanager mở incident sau khi bạn kết nối nguồn alert và thêm
              quy tắc gắn alert (trang Cảnh báo).
            </p>
          ) : null}
          {incidents && incidents.length > 0 ? <IncidentTable incidents={incidents} /> : null}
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
    </div>
  );
}

export function IncidentTable({ incidents }: { incidents: Incident[] }) {
  const organization = useOrganization();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Mức độ</TableHead>
          <TableHead>Incident</TableHead>
          <TableHead>Trạng thái</TableHead>
          <TableHead className="hidden md:table-cell">Alert đang bắn</TableHead>
          <TableHead className="hidden md:table-cell">Phụ trách</TableHead>
          <TableHead>Bắt đầu</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {incidents.map((incident) => (
          <TableRow key={incident.id}>
            <TableCell>
              <Badge variant={severityVariant(incident.severity)}>
                {SEVERITY_LABELS[incident.severity]}
              </Badge>
            </TableCell>
            <TableCell className="whitespace-normal">
              <Link
                href={`/orgs/${organization.id}/incidents/${incident.id}`}
                className="font-medium hover:underline"
              >
                {incident.title}
              </Link>
              <div className="text-xs text-muted-foreground">
                {incident.project.name}
                {incident.environment ? ` · ${incident.environment.name}` : ''}
              </div>
            </TableCell>
            <TableCell>
              <Badge variant={statusVariant(incident.status)}>
                {INCIDENT_STATUS_LABELS[incident.status]}
              </Badge>
            </TableCell>
            <TableCell className="hidden md:table-cell">
              {incident.alerts.firing > 0 ? incident.alerts.firing : '—'}
            </TableCell>
            <TableCell className="hidden md:table-cell">
              {incident.assignee ? (incident.assignee.name ?? incident.assignee.email) : '—'}
            </TableCell>
            <TableCell className="text-muted-foreground">
              <time dateTime={incident.startedAt} title={formatDateTime(incident.startedAt)}>
                {formatRelative(incident.startedAt)}
              </time>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const NO_ENVIRONMENT = 'none';

function CreateIncidentCard({ projects, onDone }: { projects: Project[]; onDone: () => void }) {
  const organization = useOrganization();
  const router = useRouter();
  const { withAccessToken } = useAuth();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [severity, setSeverity] = useState<Severity>('high');
  const [projectId, setProjectId] = useState('');
  const [environmentId, setEnvironmentId] = useState(NO_ENVIRONMENT);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const project = projects.find((p) => p.id === projectId);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!projectId) {
      setError('Chọn project của incident.');
      return;
    }
    setSaving(true);
    setError(null);
    const body: CreateIncidentRequest = {
      title,
      description: description.trim() || undefined,
      severity,
      projectId,
      environmentId: environmentId === NO_ENVIRONMENT ? null : environmentId,
    };
    try {
      const created = await withAccessToken((t) => incidentsApi.create(t, organization.id, body));
      router.push(`/orgs/${organization.id}/incidents/${created.id}`);
    } catch (createError) {
      setError(errorMessage(createError));
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Mở incident</CardTitle>
      </CardHeader>
      <CardContent>
        <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
          <FormError message={error} />
          <div className="flex flex-col gap-2">
            <Label htmlFor="incident-title">Tiêu đề</Label>
            <Input
              id="incident-title"
              required
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Thanh toán chậm ở production"
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="flex flex-col gap-2">
              <Label>Mức độ</Label>
              <Select value={severity} onValueChange={(v) => setSeverity(v as Severity)}>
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
              <Label>Project</Label>
              <Select
                value={projectId}
                onValueChange={(v) => {
                  setProjectId(v);
                  setEnvironmentId(NO_ENVIRONMENT);
                }}
              >
                <SelectTrigger aria-label="Project">
                  <SelectValue placeholder="Chọn project" />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-2">
              <Label>Environment</Label>
              <Select value={environmentId} onValueChange={setEnvironmentId} disabled={!project}>
                <SelectTrigger aria-label="Environment">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_ENVIRONMENT}>Không chọn</SelectItem>
                  {project?.environments.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="incident-description">Mô tả (không bắt buộc)</Label>
            <Textarea
              id="incident-description"
              maxLength={10000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={saving}>
              {saving ? <Spinner /> : null}
              Mở incident
            </Button>
            <Button type="button" variant="ghost" onClick={onDone}>
              Huỷ
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
