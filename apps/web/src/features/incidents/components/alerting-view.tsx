'use client';

import {
  can,
  SEVERITIES,
  type Alert,
  type AlertIntegration,
  type AlertRule,
  type CreatedAlertIntegration,
  type Member,
  type NotificationRule,
  type Project,
  type Severity,
} from '@forgeflow/contracts';
import { ArrowDown, ArrowUp, Copy, KeyRound, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { formatDateTime, formatRelative } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { organizationsApi } from '@/features/organizations/organizations-api';
import { projectsApi } from '@/features/projects/projects-api';
import { alertingApi } from '../incidents-api';
import {
  alertmanagerConfig,
  genericWebhookExample,
  parseMatchers,
  SEVERITY_LABELS,
} from '../labels';
import { Labels } from './incident-view';

const ANY = 'any';

/** Alerting settings: alert sources, label rules, email notification rules, unmapped alerts. */
export function AlertingView() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [projects, setProjects] = useState<Project[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const mayManage = can(organization.role, 'alerting.manage');

  useEffect(() => {
    void withAccessToken((t) => projectsApi.list(t, organization.id))
      .then(setProjects)
      .catch(() => setProjects([]));
    void withAccessToken((t) => organizationsApi.members(t, organization.id))
      .then(setMembers)
      .catch(() => setMembers([]));
  }, [withAccessToken, organization.id]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Cảnh báo</h1>
        <p className="text-sm text-muted-foreground">
          Alert từ Prometheus/Alertmanager (hoặc một webhook bất kỳ) vào ForgeFlow, được gắn vào
          project theo label rồi mở incident; ai nhận email khi incident mở và được xử lý.
        </p>
      </div>
      <SourcesCard mayManage={mayManage} />
      <RulesCard mayManage={mayManage} projects={projects} />
      <NotificationRulesCard mayManage={mayManage} projects={projects} members={members} />
      <UnmappedCard />
    </div>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2_000);
        })
      }
    >
      <Copy />
      {copied ? 'Đã chép' : label}
    </Button>
  );
}

function Snippet({ text }: { text: string }) {
  return (
    <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre">
      {text}
    </pre>
  );
}

/** What to paste into the alert source, shown once with the new token. */
function SourceSetup({
  created,
  onClose,
}: {
  created: CreatedAlertIntegration;
  onClose: () => void;
}) {
  const snippet =
    created.kind === 'alertmanager'
      ? alertmanagerConfig(created.webhookUrl, created.token)
      : genericWebhookExample(created.webhookUrl, created.token);
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-4">
      <p className="text-sm font-medium">
        Token của “{created.name}” chỉ hiện lần này. Chép ngay vào cấu hình của nguồn alert.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all">
          {created.token}
        </code>
        <CopyButton text={created.token} label="Chép token" />
      </div>
      <p className="text-sm text-muted-foreground">
        {created.kind === 'alertmanager'
          ? 'Thêm receiver này vào alertmanager.yml:'
          : 'Gửi alert bằng một request như sau:'}
      </p>
      <Snippet text={snippet} />
      <div className="flex gap-2">
        <CopyButton text={snippet} label="Chép cấu hình" />
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Đã chép xong
        </Button>
      </div>
    </div>
  );
}

function SourcesCard({ mayManage }: { mayManage: boolean }) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [sources, setSources] = useState<AlertIntegration[] | null>(null);
  const [created, setCreated] = useState<CreatedAlertIntegration | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'alertmanager' | 'webhook'>('alertmanager');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSources(await withAccessToken((t) => alertingApi.integrations(t, organization.id)));
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function create(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const result = await withAccessToken((t) =>
        alertingApi.createIntegration(t, organization.id, { name, kind }),
      );
      setCreated(result);
      setName('');
      await load();
    } catch (createError) {
      setError(errorMessage(createError));
    } finally {
      setSaving(false);
    }
  }

  async function rotate(source: AlertIntegration) {
    setError(null);
    try {
      const rotated = await withAccessToken((t) =>
        alertingApi.rotateToken(t, organization.id, source.id),
      );
      if (rotated.value) {
        setCreated({
          integrationId: source.id,
          kind: source.kind,
          name: source.name,
          webhookUrl: source.webhookUrl,
          token: rotated.value,
        });
      }
    } catch (rotateError) {
      setError(errorMessage(rotateError));
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Nguồn alert</CardTitle>
        <CardDescription>
          Mỗi nguồn có URL webhook và token riêng (gửi trong header Authorization: Bearer).
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {created ? <SourceSetup created={created} onClose={() => setCreated(null)} /> : null}
        {sources === null ? <Spinner className="size-5" /> : null}
        {sources?.length === 0 ? (
          <p className="text-sm text-muted-foreground">Chưa có nguồn alert nào.</p>
        ) : null}
        {sources && sources.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {sources.map((source) => (
              <li
                key={source.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{source.name}</span>
                    <Badge variant="outline">
                      {source.kind === 'alertmanager' ? 'Alertmanager' : 'Webhook'}
                    </Badge>
                    {source.status !== 'active' ? <Badge variant="secondary">Đã tắt</Badge> : null}
                  </div>
                  <code className="font-mono text-xs break-all text-muted-foreground">
                    {source.webhookUrl}
                  </code>
                  <span className="text-xs text-muted-foreground">
                    {source.lastReceivedAt
                      ? `Nhận alert gần nhất ${formatRelative(source.lastReceivedAt)}`
                      : 'Chưa nhận alert nào'}
                  </span>
                </div>
                <div className="flex gap-2">
                  <CopyButton text={source.webhookUrl} label="Chép URL" />
                  {mayManage ? (
                    <ConfirmDialog
                      trigger={
                        <Button variant="outline" size="sm">
                          <KeyRound />
                          Đổi token
                        </Button>
                      }
                      title="Đổi token?"
                      description="Token cũ ngừng hoạt động ngay. Nguồn alert sẽ bị từ chối cho tới khi bạn dán token mới vào cấu hình của nó."
                      confirmLabel="Đổi token"
                      onConfirm={() => void rotate(source)}
                    />
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {mayManage ? (
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => void create(e)}>
            <div className="flex min-w-56 flex-1 flex-col gap-2">
              <Label htmlFor="source-name">Tên nguồn mới</Label>
              <Input
                id="source-name"
                required
                maxLength={100}
                placeholder="Prometheus staging"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <Select value={kind} onValueChange={(v) => setKind(v as typeof kind)}>
              <SelectTrigger className="min-w-44" aria-label="Loại nguồn">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="alertmanager">Alertmanager</SelectItem>
                <SelectItem value="webhook">Webhook chung</SelectItem>
              </SelectContent>
            </Select>
            <Button type="submit" disabled={saving}>
              {saving ? <Spinner /> : <Plus />}
              Thêm nguồn
            </Button>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

const BY_LABEL = 'label';

function RulesCard({ mayManage, projects }: { mayManage: boolean; projects: Project[] }) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [rules, setRules] = useState<AlertRule[] | null>(null);
  const [name, setName] = useState('');
  const [matchers, setMatchers] = useState('');
  const [projectId, setProjectId] = useState('');
  const [environmentId, setEnvironmentId] = useState(BY_LABEL);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const project = projects.find((p) => p.id === projectId);

  const load = useCallback(async () => {
    try {
      setRules(await withAccessToken((t) => alertingApi.rules(t, organization.id)));
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(work: (token: string) => Promise<unknown>) {
    setError(null);
    try {
      await withAccessToken(work);
      await load();
      return true;
    } catch (actError) {
      setError(errorMessage(actError));
      return false;
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    const parsed = parseMatchers(matchers);
    if (typeof parsed === 'string') return setError(parsed);
    if (!projectId) return setError('Chọn project nhận các alert này.');
    setSaving(true);
    const ok = await act((t) =>
      alertingApi.createRule(t, organization.id, {
        name,
        matchers: parsed,
        projectId,
        environmentId: environmentId === BY_LABEL ? null : environmentId,
      }),
    );
    setSaving(false);
    if (ok) {
      setName('');
      setMatchers('');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Quy tắc gắn alert</CardTitle>
        <CardDescription>
          Thử từ trên xuống; quy tắc đầu tiên có mọi label khớp sẽ quyết định project. Environment
          lấy từ quy tắc, hoặc từ label environment / env / namespace của alert. Đổi quy tắc chỉ áp
          dụng cho alert nhận từ lúc đó.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {rules?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Chưa có quy tắc: mọi alert sẽ nằm trong danh sách “Alert chưa gắn”.
          </p>
        ) : null}
        {rules && rules.length > 0 ? (
          <ol className="flex flex-col divide-y">
            {rules.map((rule, index) => (
              <li key={rule.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="font-medium">
                    {index + 1}. {rule.name}
                  </span>
                  <Labels labels={rule.matchers} />
                  <span className="text-xs text-muted-foreground">
                    → {rule.project.name}
                    {rule.environment ? ` · ${rule.environment.name}` : ' · environment theo label'}
                  </span>
                </div>
                {mayManage ? (
                  <div className="flex gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Lên trên"
                      disabled={index === 0}
                      onClick={() =>
                        void act((t) =>
                          alertingApi.updateRule(t, organization.id, rule.id, {
                            position: index - 1,
                          }),
                        )
                      }
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Xuống dưới"
                      disabled={index === rules.length - 1}
                      onClick={() =>
                        void act((t) =>
                          alertingApi.updateRule(t, organization.id, rule.id, {
                            position: index + 1,
                          }),
                        )
                      }
                    >
                      <ArrowDown />
                    </Button>
                    <ConfirmDialog
                      trigger={
                        <Button variant="ghost" size="icon" aria-label="Xoá quy tắc">
                          <Trash2 />
                        </Button>
                      }
                      title={`Xoá quy tắc “${rule.name}”?`}
                      description="Alert mới khớp quy tắc này sẽ không còn được gắn vào project."
                      confirmLabel="Xoá"
                      onConfirm={() =>
                        void act((t) => alertingApi.removeRule(t, organization.id, rule.id))
                      }
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        ) : null}
        {mayManage ? (
          <form className="flex flex-col gap-3" onSubmit={(e) => void create(e)}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label htmlFor="rule-name">Tên quy tắc</Label>
                <Input
                  id="rule-name"
                  required
                  maxLength={100}
                  placeholder="demo-app"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="rule-matchers">Label phải khớp</Label>
                <Input
                  id="rule-matchers"
                  required
                  placeholder="service=demo-app, team=payments"
                  value={matchers}
                  onChange={(e) => setMatchers(e.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <Select
                value={projectId}
                onValueChange={(v) => {
                  setProjectId(v);
                  setEnvironmentId(BY_LABEL);
                }}
              >
                <SelectTrigger className="min-w-44" aria-label="Project">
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
              <Select value={environmentId} onValueChange={setEnvironmentId} disabled={!project}>
                <SelectTrigger className="min-w-52" aria-label="Environment">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={BY_LABEL}>Environment theo label</SelectItem>
                  {project?.environments.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button type="submit" disabled={saving}>
                {saving ? <Spinner /> : <Plus />}
                Thêm quy tắc
              </Button>
            </div>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

function NotificationRulesCard({
  mayManage,
  projects,
  members,
}: {
  mayManage: boolean;
  projects: Project[];
  members: Member[];
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [rules, setRules] = useState<NotificationRule[] | null>(null);
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState(ANY);
  const [minSeverity, setMinSeverity] = useState<Severity>('high');
  const [recipients, setRecipients] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRules(await withAccessToken((t) => alertingApi.notificationRules(t, organization.id)));
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(work: (token: string) => Promise<unknown>) {
    setError(null);
    try {
      await withAccessToken(work);
      await load();
      return true;
    } catch (actError) {
      setError(errorMessage(actError));
      return false;
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (recipients.length === 0) return setError('Chọn ít nhất một người nhận.');
    setSaving(true);
    const ok = await act((t) =>
      alertingApi.createNotificationRule(t, organization.id, {
        name,
        projectId: projectId === ANY ? null : projectId,
        environmentId: null,
        minSeverity,
        recipientUserIds: recipients,
        enabled: true,
      }),
    );
    setSaving(false);
    if (ok) {
      setName('');
      setRecipients([]);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Email thông báo</CardTitle>
        <CardDescription>
          Ai nhận email khi incident mở và khi được xử lý. Mỗi người nhận tối đa 10 email trong 10
          phút; quá mức đó email bị giữ lại (vẫn ghi trên incident).
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {rules?.length === 0 ? (
          <p className="text-sm text-muted-foreground">Chưa có quy tắc: không ai nhận email.</p>
        ) : null}
        {rules && rules.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {rules.map((rule) => (
              <li key={rule.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{rule.name}</span>
                    {!rule.enabled ? <Badge variant="secondary">Đang tắt</Badge> : null}
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {rule.project ? rule.project.name : 'Mọi project'}
                    {rule.environment ? ` · ${rule.environment.name}` : ''} · từ mức{' '}
                    {SEVERITY_LABELS[rule.minSeverity].toLocaleLowerCase('vi-VN')} ·{' '}
                    {rule.recipients.map((r) => r.name ?? r.email).join(', ')}
                  </span>
                </div>
                {mayManage ? (
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void act((t) =>
                          alertingApi.updateNotificationRule(t, organization.id, rule.id, {
                            enabled: !rule.enabled,
                          }),
                        )
                      }
                    >
                      {rule.enabled ? 'Tắt' : 'Bật'}
                    </Button>
                    <ConfirmDialog
                      trigger={
                        <Button variant="ghost" size="icon" aria-label="Xoá quy tắc thông báo">
                          <Trash2 />
                        </Button>
                      }
                      title={`Xoá quy tắc “${rule.name}”?`}
                      description="Những người trong quy tắc sẽ không nhận email theo quy tắc này nữa."
                      confirmLabel="Xoá"
                      onConfirm={() =>
                        void act((t) =>
                          alertingApi.removeNotificationRule(t, organization.id, rule.id),
                        )
                      }
                    />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {mayManage ? (
          <form className="flex flex-col gap-3" onSubmit={(e) => void create(e)}>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex min-w-56 flex-1 flex-col gap-2">
                <Label htmlFor="notify-name">Tên quy tắc</Label>
                <Input
                  id="notify-name"
                  required
                  maxLength={100}
                  placeholder="Trực sự cố"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <Select value={projectId} onValueChange={setProjectId}>
                <SelectTrigger className="min-w-44" aria-label="Project">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>Mọi project</SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={minSeverity} onValueChange={(v) => setMinSeverity(v as Severity)}>
                <SelectTrigger className="min-w-44" aria-label="Từ mức độ">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SEVERITIES.map((s) => (
                    <SelectItem key={s} value={s}>
                      Từ mức {SEVERITY_LABELS[s].toLocaleLowerCase('vi-VN')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium">Người nhận</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {members.map((m) => (
                  <label key={m.userId} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={recipients.includes(m.userId)}
                      onChange={(e) =>
                        setRecipients((current) =>
                          e.target.checked
                            ? [...current, m.userId]
                            : current.filter((id) => id !== m.userId),
                        )
                      }
                    />
                    {m.name ?? m.email}
                  </label>
                ))}
              </div>
            </fieldset>
            <Button type="submit" className="self-start" disabled={saving}>
              {saving ? <Spinner /> : <Plus />}
              Thêm quy tắc thông báo
            </Button>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

function UnmappedCard() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void withAccessToken((t) => alertingApi.alerts(t, organization.id, { mapped: 'false' }))
      .then((page) => setAlerts(page.alerts))
      .catch((loadError: unknown) => setError(errorMessage(loadError)));
  }, [withAccessToken, organization.id]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Alert chưa gắn</CardTitle>
        <CardDescription>
          Alert không khớp quy tắc nào: không mở incident. Thêm quy tắc theo label của chúng; alert
          còn bắn sẽ được gắn ở lần gửi kế tiếp của nguồn.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <FormError message={error} />
        {alerts === null && !error ? <Spinner className="size-5" /> : null}
        {alerts?.length === 0 ? (
          <p className="text-sm text-muted-foreground">Không có alert nào chưa gắn.</p>
        ) : null}
        {alerts?.map((alert) => (
          <div key={alert.id} className="flex flex-col gap-1 border-b pb-3 last:border-0">
            <div className="flex items-center gap-2">
              <span className="font-medium">{alert.name}</span>
              <Badge variant={alert.status === 'firing' ? 'destructive' : 'secondary'}>
                {alert.status === 'firing' ? 'Đang bắn' : 'Đã hết'}
              </Badge>
              <time
                className="text-xs text-muted-foreground"
                dateTime={alert.lastReceivedAt}
                title={formatDateTime(alert.lastReceivedAt)}
              >
                {formatRelative(alert.lastReceivedAt)}
              </time>
            </div>
            <Labels labels={alert.labels} />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
