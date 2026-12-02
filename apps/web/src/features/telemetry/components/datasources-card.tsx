'use client';

import {
  can,
  DATASOURCE_AUTHS,
  DATASOURCE_KINDS,
  type Datasource,
  type DatasourceAuth,
  type DatasourceKind,
  type DatasourceTestResult,
  type UpdateDatasourceRequest,
} from '@forgeflow/contracts';
import { CheckCircle2, Pencil, Plug, Plus, Trash2, XCircle } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import {
  DATASOURCE_AUTH_LABELS,
  DATASOURCE_KIND_LABELS,
  FAILURE_MESSAGES,
  telemetryFieldErrors,
} from '../labels';
import { telemetryApi } from '../telemetry-api';

/**
 * The organization's Prometheus, Loki and Tempo: where ForgeFlow reads metrics, logs and traces
 * when it gathers evidence about an incident. Credentials are write-only.
 */
export function DatasourcesCard() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const mayManage = can(organization.role, 'integrations.manage');
  const [datasources, setDatasources] = useState<Datasource[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDatasources(await withAccessToken((t) => telemetryApi.datasources(t, organization.id)));
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Nguồn dữ liệu telemetry</CardTitle>
          <CardDescription>
            Prometheus, Loki, Tempo của bạn. Khi incident mở, ForgeFlow chạy các truy vấn mẫu của
            project trên các nguồn này để thu thập bằng chứng (metric, log, trace). Chỉ đọc, và chỉ
            kết nối tới địa chỉ công khai.
          </CardDescription>
        </div>
        {mayManage && !adding ? (
          <Button onClick={() => setAdding(true)}>
            <Plus />
            Thêm nguồn
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {adding ? (
          <DatasourceForm
            onSaved={() => {
              setAdding(false);
              void load();
            }}
            onCancel={() => setAdding(false)}
          />
        ) : null}
        {datasources === null && !error ? <Spinner className="size-5" /> : null}
        {datasources?.length === 0 && !adding ? (
          <p className="text-sm text-muted-foreground">
            Chưa có nguồn dữ liệu nào.
            {mayManage ? '' : ' Chủ sở hữu hoặc quản trị viên sẽ thêm.'}
          </p>
        ) : null}
        {datasources && datasources.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {datasources.map((datasource) => (
              <DatasourceRow
                key={datasource.id}
                datasource={datasource}
                mayManage={mayManage}
                onChanged={() => void load()}
              />
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}

function DatasourceRow({
  datasource,
  mayManage,
  onChanged,
}: {
  datasource: Datasource;
  mayManage: boolean;
  onChanged: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<DatasourceTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function test() {
    setTesting(true);
    setError(null);
    setResult(null);
    try {
      setResult(
        await withAccessToken((t) =>
          telemetryApi.testDatasource(t, organization.id, datasource.id),
        ),
      );
    } catch (testError) {
      setError(errorMessage(testError));
    } finally {
      setTesting(false);
    }
  }

  async function remove() {
    setError(null);
    try {
      await withAccessToken((t) =>
        telemetryApi.removeDatasource(t, organization.id, datasource.id),
      );
      onChanged();
    } catch (removeError) {
      setError(errorMessage(removeError));
    }
  }

  if (editing) {
    return (
      <li className="py-3">
        <DatasourceForm
          datasource={datasource}
          onSaved={() => {
            setEditing(false);
            setResult(null);
            onChanged();
          }}
          onCancel={() => setEditing(false)}
        />
      </li>
    );
  }

  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{datasource.name}</span>
            <Badge variant="outline">{DATASOURCE_KIND_LABELS[datasource.kind]}</Badge>
            {datasource.status !== 'active' ? <Badge variant="secondary">Đã tắt</Badge> : null}
          </div>
          <code className="font-mono text-xs break-all text-muted-foreground">
            {datasource.url}
          </code>
          <span className="text-xs text-muted-foreground">
            {DATASOURCE_AUTH_LABELS[datasource.auth]}
            {datasource.auth === 'basic' && datasource.username
              ? ` · user ${datasource.username}`
              : ''}
            {datasource.auth !== 'none' && !datasource.hasSecret ? ' · chưa có mật khẩu/token' : ''}
          </span>
        </div>
        {mayManage ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => void test()} disabled={testing}>
              {testing ? <Spinner /> : <Plug />}
              Kiểm tra kết nối
            </Button>
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <Pencil />
              Sửa
            </Button>
            <ConfirmDialog
              trigger={
                <Button variant="outline" size="sm" aria-label={`Xoá ${datasource.name}`}>
                  <Trash2 />
                </Button>
              }
              title={`Xoá nguồn “${datasource.name}”?`}
              description="Các truy vấn mẫu dùng nguồn này cũng bị xoá. Bằng chứng đã thu thập vẫn được giữ."
              confirmLabel="Xoá"
              onConfirm={() => void remove()}
            />
          </div>
        ) : null}
      </div>
      <FormError message={error} />
      {result ? <TestResult result={result} /> : null}
    </li>
  );
}

function TestResult({ result }: { result: DatasourceTestResult }) {
  if (result.ok) {
    return (
      <p className="flex items-start gap-2 text-sm">
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span>
          Kết nối được{result.latencyMs !== null ? ` (${result.latencyMs} ms)` : ''}.{' '}
          <span className="text-muted-foreground">{result.message}</span>
        </span>
      </p>
    );
  }
  return (
    <div className="flex items-start gap-2 text-sm">
      <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="flex flex-col gap-0.5">
        <span>{result.reason ? FAILURE_MESSAGES[result.reason] : 'Không kết nối được.'}</span>
        <span className="font-mono text-xs break-all text-muted-foreground">{result.message}</span>
      </div>
    </div>
  );
}

/** Adds a datasource, or edits one (a blank password or token keeps the stored one). */
function DatasourceForm({
  datasource,
  onSaved,
  onCancel,
}: {
  datasource?: Datasource;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [kind, setKind] = useState<DatasourceKind>(datasource?.kind ?? 'prometheus');
  const [name, setName] = useState(datasource?.name ?? '');
  const [url, setUrl] = useState(datasource?.url ?? '');
  const [auth, setAuth] = useState<DatasourceAuth>(datasource?.auth ?? 'none');
  const [username, setUsername] = useState(datasource?.username ?? '');
  const [secret, setSecret] = useState('');
  const [traceUrl, setTraceUrl] = useState(datasource?.traceUrlTemplate ?? '');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = datasource?.id ?? 'new';
  // Editing with the same authentication: the stored credential stays unless one is typed.
  const keepsSecret = datasource !== undefined && datasource.auth === auth && datasource.hasSecret;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setFields({});
    const credential =
      auth === 'basic' && secret
        ? { password: secret }
        : auth === 'bearer' && secret
          ? { token: secret }
          : {};
    try {
      if (datasource) {
        const body: UpdateDatasourceRequest = { ...credential };
        if (name !== datasource.name) body.name = name;
        if (url !== datasource.url) body.url = url;
        if (auth !== datasource.auth) body.auth = auth;
        if (auth === 'basic' && username !== (datasource.username ?? '')) body.username = username;
        if (kind === 'tempo' && traceUrl !== (datasource.traceUrlTemplate ?? '')) {
          body.traceUrlTemplate = traceUrl || null;
        }
        if (Object.keys(body).length > 0) {
          await withAccessToken((t) =>
            telemetryApi.updateDatasource(t, organization.id, datasource.id, body),
          );
        }
      } else {
        await withAccessToken((t) =>
          telemetryApi.createDatasource(t, organization.id, {
            kind,
            name,
            url,
            auth,
            ...(auth === 'basic' ? { username } : {}),
            ...credential,
            traceUrlTemplate: kind === 'tempo' && traceUrl ? traceUrl : null,
          }),
        );
      }
      onSaved();
    } catch (saveError) {
      const byField = telemetryFieldErrors(saveError);
      setFields(byField);
      if (Object.keys(byField).length === 0) setError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      noValidate
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`ds-kind-${id}`}>Loại</FieldLabel>
          <Select
            value={kind}
            onValueChange={(v) => setKind(v as DatasourceKind)}
            disabled={datasource !== undefined}
          >
            <SelectTrigger id={`ds-kind-${id}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DATASOURCE_KINDS.map((k) => (
                <SelectItem key={k} value={k}>
                  {DATASOURCE_KIND_LABELS[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field data-invalid={Boolean(fields.name)}>
          <FieldLabel htmlFor={`ds-name-${id}`}>Tên</FieldLabel>
          <Input
            id={`ds-name-${id}`}
            required
            maxLength={100}
            placeholder={`${DATASOURCE_KIND_LABELS[kind]} production`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={Boolean(fields.name)}
          />
          <FieldError>{fields.name}</FieldError>
        </Field>
      </div>
      <Field data-invalid={Boolean(fields.url)}>
        <FieldLabel htmlFor={`ds-url-${id}`}>URL</FieldLabel>
        <Input
          id={`ds-url-${id}`}
          required
          type="url"
          placeholder={
            kind === 'prometheus'
              ? 'https://prometheus.example.com'
              : kind === 'loki'
                ? 'https://loki.example.com'
                : 'https://tempo.example.com'
          }
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-invalid={Boolean(fields.url)}
        />
        <FieldDescription>
          Địa chỉ gốc của API (có thể kèm đường dẫn, ví dụ …/api/prom). Phải truy cập được từ
          internet; ForgeFlow không theo chuyển hướng.
        </FieldDescription>
        <FieldError>{fields.url}</FieldError>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`ds-auth-${id}`}>Xác thực</FieldLabel>
          <Select value={auth} onValueChange={(v) => setAuth(v as DatasourceAuth)}>
            <SelectTrigger id={`ds-auth-${id}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DATASOURCE_AUTHS.map((a) => (
                <SelectItem key={a} value={a}>
                  {DATASOURCE_AUTH_LABELS[a]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {auth === 'basic' ? (
          <Field data-invalid={Boolean(fields.username)}>
            <FieldLabel htmlFor={`ds-user-${id}`}>Tên đăng nhập</FieldLabel>
            <Input
              id={`ds-user-${id}`}
              autoComplete="off"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              aria-invalid={Boolean(fields.username)}
            />
            <FieldError>{fields.username}</FieldError>
          </Field>
        ) : null}
      </div>
      {auth !== 'none' ? (
        <Field data-invalid={Boolean(fields.password ?? fields.token)}>
          <FieldLabel htmlFor={`ds-secret-${id}`}>
            {auth === 'basic' ? 'Mật khẩu' : 'Token'}
          </FieldLabel>
          <Input
            id={`ds-secret-${id}`}
            type="password"
            autoComplete="new-password"
            placeholder={keepsSecret ? 'Để trống để giữ nguyên' : undefined}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            aria-invalid={Boolean(fields.password ?? fields.token)}
          />
          <FieldDescription>Được mã hoá khi lưu và không bao giờ hiển thị lại.</FieldDescription>
          <FieldError>{fields.password ?? fields.token}</FieldError>
        </Field>
      ) : null}
      {kind === 'tempo' ? (
        <Field data-invalid={Boolean(fields.traceUrlTemplate)}>
          <FieldLabel htmlFor={`ds-trace-${id}`}>Link mở trace (không bắt buộc)</FieldLabel>
          <Input
            id={`ds-trace-${id}`}
            type="url"
            placeholder="https://grafana.example.com/explore?…{traceId}…"
            value={traceUrl}
            onChange={(e) => setTraceUrl(e.target.value)}
            aria-invalid={Boolean(fields.traceUrlTemplate)}
          />
          <FieldDescription>
            Ví dụ link Grafana Explore, có {'{traceId}'} ở chỗ mã trace. Bỏ trống thì ForgeFlow chỉ
            hiện các span đã lưu.
          </FieldDescription>
          <FieldError>{fields.traceUrlTemplate}</FieldError>
        </Field>
      ) : null}
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={saving}>
          {saving ? <Spinner /> : null}
          {datasource ? 'Lưu' : 'Thêm nguồn'}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Huỷ
        </Button>
      </div>
    </form>
  );
}
