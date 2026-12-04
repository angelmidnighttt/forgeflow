'use client';

import {
  ACTION_CONFIG_SCHEMAS,
  ACTION_PLACEHOLDERS,
  ACTION_TYPES,
  ADAPTERS_FOR_ACTION,
  can,
  ErrorCode,
  verificationSchema,
  type ActionAdapter,
  type ActionType,
  type ActionWebhook,
  type Datasource,
  type Project,
  type RemediationAction,
  type Repository,
  type Verification,
} from '@forgeflow/contracts';
import { Pencil, Plus, Power, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { z } from 'zod';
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
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { integrationsApi } from '@/features/integrations/integrations-api';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { telemetryApi } from '@/features/telemetry/telemetry-api';
import {
  ACTION_TYPE_LABELS,
  ADAPTER_DESCRIPTIONS,
  ADAPTER_LABELS,
  fieldErrorsOf,
  HEALTHY_WHEN_LABELS,
  inputsText,
  otherFieldErrors,
  parseInputs,
  remediationFieldErrors,
  VERIFICATION_KIND_LABELS,
  verificationBrief,
} from '../labels';
import { remediationApi } from '../remediation-api';

/**
 * The actions a project's environments allow (the allowlist): only these can ever be proposed,
 * with the settings given here. Owners and admins configure them.
 */
export function RemediationActionsCard({ project }: { project: Project }) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const mayConfigure = can(organization.role, 'remediation.configure');
  const [actions, setActions] = useState<RemediationAction[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setActions(
        await withAccessToken((t) => remediationApi.actions(t, organization.id, project.id)),
      );
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id, project.id]);
  useEffect(() => {
    void load();
  }, [load]);

  // In the project's order of environments (development → production), then by name.
  const order = new Map(project.environments.map((e, index) => [e.id, index]));
  const sorted = [...(actions ?? [])].sort(
    (a, b) =>
      (order.get(a.environment.id) ?? 0) - (order.get(b.environment.id) ?? 0) ||
      a.name.localeCompare(b.name),
  );

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Action khắc phục</CardTitle>
          <CardDescription>
            Những gì được phép đề xuất khi có incident, cho từng environment: rollback về một
            deployment trước, hoặc gọi một webhook. Không gì khác được thực hiện, và chỉ sau khi đủ
            người duyệt.
          </CardDescription>
        </div>
        {mayConfigure && !adding ? (
          <Button onClick={() => setAdding(true)}>
            <Plus />
            Thêm action
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {adding ? (
          <ActionForm
            project={project}
            onSaved={() => {
              setAdding(false);
              void load();
            }}
            onCancel={() => setAdding(false)}
          />
        ) : null}
        {actions === null && !error ? <Spinner className="size-5" /> : null}
        {actions?.length === 0 && !adding ? (
          <p className="text-sm text-muted-foreground">
            Chưa có action nào: chưa đề xuất khắc phục được cho incident của project này.
            {mayConfigure ? '' : ' Chủ sở hữu hoặc quản trị viên sẽ thêm.'}
          </p>
        ) : null}
        {sorted.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {sorted.map((action) => (
              <ActionRow
                key={action.id}
                project={project}
                action={action}
                mayConfigure={mayConfigure}
                onChanged={() => void load()}
              />
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}

function ActionRow({
  project,
  action,
  mayConfigure,
  onChanged,
}: {
  project: Project;
  action: RemediationAction;
  mayConfigure: boolean;
  onChanged: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      await withAccessToken((t) =>
        remediationApi.updateAction(t, organization.id, project.id, action.id, {
          enabled: !action.enabled,
        }),
      );
      onChanged();
    } catch (toggleError) {
      setError(errorMessage(toggleError));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setError(null);
    try {
      await withAccessToken((t) =>
        remediationApi.removeAction(t, organization.id, project.id, action.id),
      );
      onChanged();
    } catch (removeError) {
      setError(errorMessage(removeError));
    }
  }

  if (editing) {
    return (
      <li className="py-3">
        <ActionForm
          project={project}
          action={action}
          onSaved={() => {
            setEditing(false);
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
            <span className="font-medium">{action.name}</span>
            <Badge variant="outline">
              {action.environment.name}
              {action.environment.protected ? ' · được bảo vệ' : ''}
            </Badge>
            {!action.enabled ? <Badge variant="secondary">Đang tắt</Badge> : null}
          </div>
          <span className="text-xs text-muted-foreground">
            {ACTION_TYPE_LABELS[action.type]} qua {ADAPTER_LABELS[action.adapter]}
            {action.via ? ` (${action.via})` : ''} · kiểm tra:{' '}
            {verificationBrief(action.verification)}
          </span>
        </div>
        {mayConfigure ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void toggle()}>
              {busy ? <Spinner /> : <Power />}
              {action.enabled ? 'Tắt' : 'Bật'}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <Pencil />
              Sửa
            </Button>
            <ConfirmDialog
              trigger={
                <Button variant="outline" size="sm" aria-label={`Xoá ${action.name}`}>
                  <Trash2 />
                </Button>
              }
              title={`Xoá action “${action.name}”?`}
              description="Đề xuất đang chờ duyệt dùng action này sẽ bị chặn khi tới lúc thực hiện. Đề xuất đã xong vẫn được giữ."
              confirmLabel="Xoá"
              onConfirm={() => void remove()}
            />
          </div>
        ) : null}
      </div>
      <FormError message={error} />
    </li>
  );
}

/** What the form edits, as typed (numbers as text until saved). */
interface Values {
  environmentId: string;
  name: string;
  type: ActionType;
  adapter: ActionAdapter;
  repositoryId: string;
  workflow: string;
  ref: string;
  inputs: string;
  timeoutMinutes: string;
  webhookId: string;
  payload: string;
  timeoutSeconds: string;
  outcome: 'success' | 'failure';
  durationSeconds: string;
  verificationKind: Verification['kind'];
  url: string;
  expectStatus: string;
  datasourceId: string;
  query: string;
  healthyWhen: 'empty' | 'below' | 'above';
  threshold: string;
  initialDelaySeconds: string;
  intervalSeconds: string;
  checks: string;
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
}

function initialValues(project: Project, action?: RemediationAction): Values {
  const config = action?.config ?? {};
  const verification = action?.verification;
  const production = project.environments.find((e) => e.protected) ?? project.environments.at(-1);
  return {
    environmentId: action?.environment.id ?? production?.id ?? '',
    name: action?.name ?? '',
    type: action?.type ?? 'rollback_deployment',
    adapter: action?.adapter ?? 'github_actions',
    repositoryId: str(config.repositoryId, ''),
    workflow: str(config.workflow, 'rollback.yml'),
    ref: str(config.ref, 'main'),
    inputs:
      config.inputs && typeof config.inputs === 'object'
        ? inputsText(config.inputs as Record<string, string>)
        : 'sha={{sha}}\nidempotency_key={{idempotency_key}}',
    timeoutMinutes: str(config.timeoutMinutes, '30'),
    webhookId: str(config.webhookId, ''),
    payload:
      config.payload && typeof config.payload === 'object'
        ? JSON.stringify(config.payload, null, 2)
        : '{}',
    timeoutSeconds: str(config.timeoutSeconds, '30'),
    outcome: config.outcome === 'failure' ? 'failure' : 'success',
    durationSeconds: str(config.durationSeconds, '5'),
    verificationKind: verification?.kind ?? 'alerts_cleared',
    url: verification?.kind === 'http' ? verification.url : '',
    expectStatus:
      verification?.kind === 'http' && verification.expectStatus !== null
        ? String(verification.expectStatus)
        : '',
    datasourceId: verification?.kind === 'prometheus' ? verification.datasourceId : '',
    query: verification?.kind === 'prometheus' ? verification.query : '',
    healthyWhen: verification?.kind === 'prometheus' ? verification.healthyWhen : 'empty',
    threshold:
      verification?.kind === 'prometheus' && verification.threshold !== null
        ? String(verification.threshold)
        : '',
    initialDelaySeconds: String(verification?.initialDelaySeconds ?? 30),
    intervalSeconds: String(verification?.intervalSeconds ?? 30),
    checks: String(verification?.checks ?? 10),
  };
}

/** A number typed in a field; blank is left out (the default applies), anything else is sent. */
function num(text: string): number | undefined {
  return text.trim() === '' ? undefined : Number(text);
}

type ConfigResult =
  { ok: true; config: Record<string, unknown> } | { ok: false; field: string; message: string };

/** The adapter's settings from the form, or the Vietnamese reason one field cannot be read. */
function configOf(values: Values): ConfigResult {
  switch (values.adapter) {
    case 'github_actions': {
      const inputs = parseInputs(values.inputs);
      if (typeof inputs === 'string') return { ok: false, field: 'config.inputs', message: inputs };
      return {
        ok: true,
        config: {
          repositoryId: values.repositoryId,
          workflow: values.workflow,
          ref: values.ref,
          inputs,
          timeoutMinutes: num(values.timeoutMinutes),
        },
      };
    }
    case 'webhook': {
      let payload: unknown;
      try {
        payload = values.payload.trim() ? JSON.parse(values.payload) : {};
      } catch {
        return { ok: false, field: 'config.payload', message: 'Payload không phải JSON hợp lệ.' };
      }
      return {
        ok: true,
        config: {
          webhookId: values.webhookId,
          payload,
          timeoutSeconds: num(values.timeoutSeconds),
        },
      };
    }
    case 'simulated':
      return {
        ok: true,
        config: { outcome: values.outcome, durationSeconds: num(values.durationSeconds) },
      };
  }
}

function verificationOf(values: Values): Record<string, unknown> {
  const timing = {
    initialDelaySeconds: num(values.initialDelaySeconds),
    intervalSeconds: num(values.intervalSeconds),
    checks: num(values.checks),
  };
  switch (values.verificationKind) {
    case 'alerts_cleared':
      return { kind: 'alerts_cleared', ...timing };
    case 'http':
      return {
        kind: 'http',
        url: values.url.trim(),
        expectStatus: num(values.expectStatus) ?? null,
        ...timing,
      };
    case 'prometheus':
      return {
        kind: 'prometheus',
        datasourceId: values.datasourceId,
        query: values.query,
        healthyWhen: values.healthyWhen,
        threshold: values.healthyWhen === 'empty' ? null : (num(values.threshold) ?? null),
        ...timing,
      };
  }
}

/** The fields the form shows an error under; others go above its buttons. */
const SHOWN_FIELDS = [
  'name',
  'environmentId',
  'adapter',
  'config.repositoryId',
  'config.workflow',
  'config.ref',
  'config.inputs',
  'config.timeoutMinutes',
  'config.webhookId',
  'config.payload',
  'config.timeoutSeconds',
  'config.durationSeconds',
  'verification.url',
  'verification.expectStatus',
  'verification.datasourceId',
  'verification.query',
  'verification.threshold',
  'verification.initialDelaySeconds',
  'verification.intervalSeconds',
  'verification.checks',
];

/** Adds an action, or edits one (its environment, type and way of running stay). */
function ActionForm({
  project,
  action,
  onSaved,
  onCancel,
}: {
  project: Project;
  action?: RemediationAction;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [values, setValues] = useState<Values>(() => initialValues(project, action));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [repositories, setRepositories] = useState<Repository[] | null>(null);
  const [webhooks, setWebhooks] = useState<ActionWebhook[] | null>(null);
  const [datasources, setDatasources] = useState<Datasource[] | null>(null);
  const id = action?.id ?? 'new';
  const set = <K extends keyof Values>(key: K, value: Values[K]) =>
    setValues((previous) => ({ ...previous, [key]: value }));

  // What the selects offer: the project's repositories, the webhooks, the Prometheus sources.
  useEffect(() => {
    void withAccessToken(async (t) => {
      const integrations = await integrationsApi.list(t, organization.id);
      const lists = await Promise.all(
        integrations
          .filter((integration) => integration.kind === 'github')
          .map((integration) => integrationsApi.repositories(t, organization.id, integration.id)),
      );
      return lists.flat().filter((repository) => repository.projectId === project.id);
    })
      .then(setRepositories)
      .catch(() => setRepositories([]));
    void withAccessToken((t) => remediationApi.webhooks(t, organization.id))
      .then(setWebhooks)
      .catch(() => setWebhooks([]));
    void withAccessToken((t) => telemetryApi.datasources(t, organization.id))
      .then((list) => setDatasources(list.filter((d) => d.kind === 'prometheus')))
      .catch(() => setDatasources([]));
  }, [withAccessToken, organization.id, project.id]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setFields({});
    const read = configOf(values);
    if (!read.ok) {
      setFields({ [read.field]: read.message });
      return;
    }
    const { config } = read;
    const verification = verificationOf(values);
    // Checked here with the API's own schemas first, for messages under the fields.
    const configSchema: z.ZodType = ACTION_CONFIG_SCHEMAS[values.adapter];
    const local = [
      ...(configSchema.safeParse(config).error?.issues.map((i) => ({
        path: ['config', ...i.path].join('.'),
        message: i.message,
      })) ?? []),
      ...(verificationSchema.safeParse(verification).error?.issues.map((i) => ({
        path: ['verification', ...i.path].join('.'),
        message: i.message,
      })) ?? []),
      ...(values.name.trim() ? [] : [{ path: 'name', message: 'required' }]),
    ];
    if (local.length > 0) {
      const byField = fieldErrorsOf(local);
      setFields(byField);
      setError(otherFieldErrors(byField, SHOWN_FIELDS));
      return;
    }
    setSaving(true);
    try {
      if (action) {
        await withAccessToken((t) =>
          remediationApi.updateAction(t, organization.id, project.id, action.id, {
            name: values.name.trim(),
            config,
            verification: verification as Verification,
          }),
        );
      } else {
        await withAccessToken((t) =>
          remediationApi.createAction(t, organization.id, project.id, {
            environmentId: values.environmentId,
            name: values.name.trim(),
            type: values.type,
            adapter: values.adapter,
            config,
            verification: verification as Verification,
            enabled: true,
          }),
        );
      }
      onSaved();
    } catch (saveError) {
      const byField = remediationFieldErrors(saveError);
      setFields(byField);
      setError(
        Object.keys(byField).length > 0
          ? otherFieldErrors(byField, SHOWN_FIELDS)
          : errorMessage(saveError, {
              [ErrorCode.NameTaken]: 'Environment này đã có action tên này.',
            }),
      );
    } finally {
      setSaving(false);
    }
  }

  const adapters = ADAPTERS_FOR_ACTION[values.type];
  const fixed = action !== undefined;

  return (
    <form
      noValidate
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={Boolean(fields.environmentId)}>
          <FieldLabel htmlFor={`ra-env-${id}`}>Environment</FieldLabel>
          <Select
            value={values.environmentId}
            onValueChange={(v) => set('environmentId', v)}
            disabled={fixed}
          >
            <SelectTrigger id={`ra-env-${id}`}>
              <SelectValue placeholder="Chọn environment" />
            </SelectTrigger>
            <SelectContent>
              {project.environments.map((environment) => (
                <SelectItem key={environment.id} value={environment.id}>
                  {environment.name}
                  {environment.protected ? ' (được bảo vệ)' : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldError>{fields.environmentId}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields.name)}>
          <FieldLabel htmlFor={`ra-name-${id}`}>Tên</FieldLabel>
          <Input
            id={`ra-name-${id}`}
            required
            maxLength={100}
            placeholder="Rollback production"
            value={values.name}
            onChange={(e) => set('name', e.target.value)}
            aria-invalid={Boolean(fields.name)}
          />
          <FieldError>{fields.name}</FieldError>
        </Field>
        <Field>
          <FieldLabel htmlFor={`ra-type-${id}`}>Loại</FieldLabel>
          <Select
            value={values.type}
            disabled={fixed}
            onValueChange={(v) => {
              const type = v as ActionType;
              setValues((previous) => ({
                ...previous,
                type,
                adapter: ADAPTERS_FOR_ACTION[type].includes(previous.adapter)
                  ? previous.adapter
                  : ADAPTERS_FOR_ACTION[type][0]!,
              }));
            }}
          >
            <SelectTrigger id={`ra-type-${id}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ACTION_TYPES.map((type) => (
                <SelectItem key={type} value={type}>
                  {ACTION_TYPE_LABELS[type]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field data-invalid={Boolean(fields.adapter)}>
          <FieldLabel htmlFor={`ra-adapter-${id}`}>Thực hiện qua</FieldLabel>
          <Select
            value={values.adapter}
            disabled={fixed}
            onValueChange={(v) => set('adapter', v as ActionAdapter)}
          >
            <SelectTrigger id={`ra-adapter-${id}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {adapters.map((adapter) => (
                <SelectItem key={adapter} value={adapter}>
                  {ADAPTER_LABELS[adapter]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldError>{fields.adapter}</FieldError>
        </Field>
      </div>
      <p className="text-sm text-muted-foreground">{ADAPTER_DESCRIPTIONS[values.adapter]}</p>

      {values.adapter === 'github_actions' ? (
        <GithubFields
          id={id}
          values={values}
          set={set}
          fields={fields}
          repositories={repositories}
        />
      ) : null}
      {values.adapter === 'webhook' ? (
        <WebhookFields id={id} values={values} set={set} fields={fields} webhooks={webhooks} />
      ) : null}
      {values.adapter === 'simulated' ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={`ra-outcome-${id}`}>Kết quả</FieldLabel>
            <Select
              value={values.outcome}
              onValueChange={(v) => set('outcome', v as Values['outcome'])}
            >
              <SelectTrigger id={`ra-outcome-${id}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="success">Thành công</SelectItem>
                <SelectItem value="failure">Thất bại</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field data-invalid={Boolean(fields['config.durationSeconds'])}>
            <FieldLabel htmlFor={`ra-duration-${id}`}>Kéo dài (giây)</FieldLabel>
            <Input
              id={`ra-duration-${id}`}
              type="number"
              min={0}
              max={120}
              value={values.durationSeconds}
              onChange={(e) => set('durationSeconds', e.target.value)}
            />
            <FieldError>{fields['config.durationSeconds']}</FieldError>
          </Field>
        </div>
      ) : null}

      <VerificationFields
        id={id}
        values={values}
        set={set}
        fields={fields}
        datasources={datasources}
      />

      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={saving}>
          {saving ? <Spinner /> : null}
          {action ? 'Lưu' : 'Thêm action'}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Huỷ
        </Button>
      </div>
    </form>
  );
}

interface FieldsProps {
  id: string;
  values: Values;
  set: <K extends keyof Values>(key: K, value: Values[K]) => void;
  fields: Record<string, string>;
}

function GithubFields({
  id,
  values,
  set,
  fields,
  repositories,
}: FieldsProps & { repositories: Repository[] | null }) {
  const organization = useOrganization();
  return (
    <div className="flex flex-col gap-4">
      <Field data-invalid={Boolean(fields['config.repositoryId'])}>
        <FieldLabel htmlFor={`ra-repo-${id}`}>Repository</FieldLabel>
        {repositories === null ? (
          <Spinner className="size-5" />
        ) : repositories.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Chưa có repository nào gắn với project này. Gắn trong{' '}
            <Link
              href={`/orgs/${organization.id}/integrations`}
              className="underline underline-offset-4"
            >
              Tích hợp
            </Link>
            .
          </p>
        ) : (
          <Select value={values.repositoryId} onValueChange={(v) => set('repositoryId', v)}>
            <SelectTrigger id={`ra-repo-${id}`}>
              <SelectValue placeholder="Chọn repository" />
            </SelectTrigger>
            <SelectContent>
              {repositories.map((repository) => (
                <SelectItem key={repository.id} value={repository.id}>
                  {repository.fullName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <FieldError>{fields['config.repositoryId']}</FieldError>
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field data-invalid={Boolean(fields['config.workflow'])}>
          <FieldLabel htmlFor={`ra-workflow-${id}`}>File workflow</FieldLabel>
          <Input
            id={`ra-workflow-${id}`}
            placeholder="rollback.yml"
            value={values.workflow}
            onChange={(e) => set('workflow', e.target.value)}
          />
          <FieldError>{fields['config.workflow']}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields['config.ref'])}>
          <FieldLabel htmlFor={`ra-ref-${id}`}>Branch / tag</FieldLabel>
          <Input
            id={`ra-ref-${id}`}
            placeholder="main"
            value={values.ref}
            onChange={(e) => set('ref', e.target.value)}
          />
          <FieldError>{fields['config.ref']}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields['config.timeoutMinutes'])}>
          <FieldLabel htmlFor={`ra-gh-timeout-${id}`}>Thời hạn (phút)</FieldLabel>
          <Input
            id={`ra-gh-timeout-${id}`}
            type="number"
            min={5}
            max={120}
            value={values.timeoutMinutes}
            onChange={(e) => set('timeoutMinutes', e.target.value)}
          />
          <FieldError>{fields['config.timeoutMinutes']}</FieldError>
        </Field>
      </div>
      <Field data-invalid={Boolean(fields['config.inputs'])}>
        <FieldLabel htmlFor={`ra-inputs-${id}`}>Input của workflow</FieldLabel>
        <Textarea
          id={`ra-inputs-${id}`}
          className="font-mono text-xs"
          rows={4}
          value={values.inputs}
          onChange={(e) => set('inputs', e.target.value)}
        />
        <FieldDescription>
          Mỗi dòng một input, dạng tên=giá trị. Placeholder:{' '}
          {ACTION_PLACEHOLDERS.map((p) => `{{${p}}}`).join(' ')}. Workflow nên đặt{' '}
          {'{{idempotency_key}}'} vào run-name, để lần thử lại tìm thấy run đã chạy thay vì chạy
          thêm.
        </FieldDescription>
        <FieldError>{fields['config.inputs']}</FieldError>
      </Field>
    </div>
  );
}

function WebhookFields({
  id,
  values,
  set,
  fields,
  webhooks,
}: FieldsProps & { webhooks: ActionWebhook[] | null }) {
  const organization = useOrganization();
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={Boolean(fields['config.webhookId'])}>
          <FieldLabel htmlFor={`ra-webhook-${id}`}>Webhook</FieldLabel>
          {webhooks === null ? (
            <Spinner className="size-5" />
          ) : webhooks.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Chưa có webhook nào. Thêm trong{' '}
              <Link
                href={`/orgs/${organization.id}/integrations`}
                className="underline underline-offset-4"
              >
                Tích hợp
              </Link>
              .
            </p>
          ) : (
            <Select value={values.webhookId} onValueChange={(v) => set('webhookId', v)}>
              <SelectTrigger id={`ra-webhook-${id}`}>
                <SelectValue placeholder="Chọn webhook" />
              </SelectTrigger>
              <SelectContent>
                {webhooks.map((webhook) => (
                  <SelectItem key={webhook.id} value={webhook.id}>
                    {webhook.name}
                    {webhook.status !== 'active' ? ' (đang tắt)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <FieldError>{fields['config.webhookId']}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields['config.timeoutSeconds'])}>
          <FieldLabel htmlFor={`ra-wh-timeout-${id}`}>Thời hạn trả lời (giây)</FieldLabel>
          <Input
            id={`ra-wh-timeout-${id}`}
            type="number"
            min={1}
            max={60}
            value={values.timeoutSeconds}
            onChange={(e) => set('timeoutSeconds', e.target.value)}
          />
          <FieldError>{fields['config.timeoutSeconds']}</FieldError>
        </Field>
      </div>
      <Field data-invalid={Boolean(fields['config.payload'])}>
        <FieldLabel htmlFor={`ra-payload-${id}`}>Payload (JSON)</FieldLabel>
        <Textarea
          id={`ra-payload-${id}`}
          className="font-mono text-xs"
          rows={4}
          value={values.payload}
          onChange={(e) => set('payload', e.target.value)}
        />
        <FieldDescription>
          Gửi kèm nguyên văn trong trường payload, ví dụ {'{ "service": "checkout" }'}. ForgeFlow
          thêm action, environment, incident, deployment quay về và Idempotency-Key.
        </FieldDescription>
        <FieldError>{fields['config.payload']}</FieldError>
      </Field>
    </div>
  );
}

function VerificationFields({
  id,
  values,
  set,
  fields,
  datasources,
}: FieldsProps & { datasources: Datasource[] | null }) {
  return (
    <fieldset className="flex flex-col gap-4 rounded-lg bg-muted/40 p-3">
      <legend className="sr-only">Kiểm tra sau khi thực hiện</legend>
      <Field>
        <FieldLabel htmlFor={`ra-verify-${id}`}>Kiểm tra sau khi thực hiện</FieldLabel>
        <Select
          value={values.verificationKind}
          onValueChange={(v) => set('verificationKind', v as Values['verificationKind'])}
        >
          <SelectTrigger id={`ra-verify-${id}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(VERIFICATION_KIND_LABELS) as Array<Verification['kind']>).map((kind) => (
              <SelectItem key={kind} value={kind}>
                {VERIFICATION_KIND_LABELS[kind]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription>
          Hồi phục ở lần kiểm tra đầu tiên đạt thì incident được đánh dấu đã xử lý; hết số lần mà
          chưa đạt thì khắc phục tính là thất bại, incident vẫn mở.
        </FieldDescription>
      </Field>
      {values.verificationKind === 'http' ? (
        <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
          <Field data-invalid={Boolean(fields['verification.url'])}>
            <FieldLabel htmlFor={`ra-url-${id}`}>URL</FieldLabel>
            <Input
              id={`ra-url-${id}`}
              type="url"
              placeholder="https://shop.example.com/health"
              value={values.url}
              onChange={(e) => set('url', e.target.value)}
            />
            <FieldError>{fields['verification.url']}</FieldError>
          </Field>
          <Field data-invalid={Boolean(fields['verification.expectStatus'])}>
            <FieldLabel htmlFor={`ra-status-${id}`}>Mã HTTP mong đợi</FieldLabel>
            <Input
              id={`ra-status-${id}`}
              type="number"
              placeholder="2xx"
              value={values.expectStatus}
              onChange={(e) => set('expectStatus', e.target.value)}
            />
            <FieldError>{fields['verification.expectStatus']}</FieldError>
          </Field>
        </div>
      ) : null}
      {values.verificationKind === 'prometheus' ? (
        <div className="flex flex-col gap-4">
          <Field data-invalid={Boolean(fields['verification.datasourceId'])}>
            <FieldLabel htmlFor={`ra-ds-${id}`}>Nguồn Prometheus</FieldLabel>
            {datasources === null ? (
              <Spinner className="size-5" />
            ) : datasources.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Chưa có nguồn Prometheus nào (thêm trong Tích hợp).
              </p>
            ) : (
              <Select value={values.datasourceId} onValueChange={(v) => set('datasourceId', v)}>
                <SelectTrigger id={`ra-ds-${id}`}>
                  <SelectValue placeholder="Chọn nguồn" />
                </SelectTrigger>
                <SelectContent>
                  {datasources.map((datasource) => (
                    <SelectItem key={datasource.id} value={datasource.id}>
                      {datasource.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <FieldError>{fields['verification.datasourceId']}</FieldError>
          </Field>
          <Field data-invalid={Boolean(fields['verification.query'])}>
            <FieldLabel htmlFor={`ra-query-${id}`}>Truy vấn (PromQL)</FieldLabel>
            <Textarea
              id={`ra-query-${id}`}
              className="font-mono text-xs"
              rows={3}
              placeholder={'sum(rate(http_requests_total{job="{{label.job}}", status=~"5.."}[2m]))'}
              value={values.query}
              onChange={(e) => set('query', e.target.value)}
            />
            <FieldDescription>
              Dùng được placeholder như truy vấn mẫu: {'{{project}}'}, {'{{environment}}'},{' '}
              {'{{alertname}}'}, {'{{label.<tên>}}'}.
            </FieldDescription>
            <FieldError>{fields['verification.query']}</FieldError>
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`ra-healthy-${id}`}>Coi là hồi phục khi</FieldLabel>
              <Select
                value={values.healthyWhen}
                onValueChange={(v) => set('healthyWhen', v as Values['healthyWhen'])}
              >
                <SelectTrigger id={`ra-healthy-${id}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(['empty', 'below', 'above'] as const).map((when) => (
                    <SelectItem key={when} value={when}>
                      {HEALTHY_WHEN_LABELS[when]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {values.healthyWhen !== 'empty' ? (
              <Field data-invalid={Boolean(fields['verification.threshold'])}>
                <FieldLabel htmlFor={`ra-threshold-${id}`}>Ngưỡng</FieldLabel>
                <Input
                  id={`ra-threshold-${id}`}
                  type="number"
                  step="any"
                  value={values.threshold}
                  onChange={(e) => set('threshold', e.target.value)}
                />
                <FieldError>{fields['verification.threshold']}</FieldError>
              </Field>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field data-invalid={Boolean(fields['verification.initialDelaySeconds'])}>
          <FieldLabel htmlFor={`ra-delay-${id}`}>Chờ trước lần đầu (giây)</FieldLabel>
          <Input
            id={`ra-delay-${id}`}
            type="number"
            min={0}
            max={600}
            value={values.initialDelaySeconds}
            onChange={(e) => set('initialDelaySeconds', e.target.value)}
          />
          <FieldError>{fields['verification.initialDelaySeconds']}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields['verification.intervalSeconds'])}>
          <FieldLabel htmlFor={`ra-interval-${id}`}>Cách nhau (giây)</FieldLabel>
          <Input
            id={`ra-interval-${id}`}
            type="number"
            min={10}
            max={600}
            value={values.intervalSeconds}
            onChange={(e) => set('intervalSeconds', e.target.value)}
          />
          <FieldError>{fields['verification.intervalSeconds']}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields['verification.checks'])}>
          <FieldLabel htmlFor={`ra-checks-${id}`}>Số lần tối đa</FieldLabel>
          <Input
            id={`ra-checks-${id}`}
            type="number"
            min={1}
            max={20}
            value={values.checks}
            onChange={(e) => set('checks', e.target.value)}
          />
          <FieldError>{fields['verification.checks']}</FieldError>
        </Field>
      </div>
    </fieldset>
  );
}
