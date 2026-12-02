'use client';

import {
  can,
  DATASOURCE_FOR_TEMPLATE,
  TEMPLATE_KINDS,
  type Datasource,
  type Project,
  type QueryTemplate,
  type TemplateKind,
} from '@forgeflow/contracts';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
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
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import {
  DATASOURCE_KIND_LABELS,
  TEMPLATE_KIND_LABELS,
  TEMPLATE_SAMPLES,
  telemetryFieldErrors,
} from '../labels';
import { telemetryApi } from '../telemetry-api';

/** A project holds at most this many (the API's limit). */
const MAX_TEMPLATES = 10;

/**
 * The queries ForgeFlow runs against the organization's datasources when an incident of the
 * project is investigated, in order.
 */
export function QueryTemplatesCard({ project }: { project: Project }) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const mayManage = can(organization.role, 'projects.manage');
  const [templates, setTemplates] = useState<QueryTemplate[] | null>(null);
  const [datasources, setDatasources] = useState<Datasource[]>([]);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, sources] = await withAccessToken((t) =>
        Promise.all([
          telemetryApi.templates(t, organization.id, project.id),
          telemetryApi.datasources(t, organization.id),
        ]),
      );
      setTemplates(list);
      setDatasources(sources);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id, project.id]);
  useEffect(() => {
    void load();
  }, [load]);

  /** Moves a template one place up or down, renumbering the positions that change. */
  async function move(index: number, by: -1 | 1) {
    if (!templates) return;
    const order = [...templates];
    const [moved] = order.splice(index, 1);
    order.splice(index + by, 0, moved!);
    setError(null);
    try {
      await withAccessToken((t) =>
        Promise.all(
          order.flatMap((template, position) =>
            template.position === position
              ? []
              : [
                  telemetryApi.updateTemplate(t, organization.id, project.id, template.id, {
                    position,
                  }),
                ],
          ),
        ),
      );
    } catch (moveError) {
      setError(errorMessage(moveError));
    }
    await load();
  }

  const full = (templates?.length ?? 0) >= MAX_TEMPLATES;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Truy vấn khi có incident</CardTitle>
          <CardDescription>
            Khi một incident của project mở (hoặc khi bấm thu thập lại), ForgeFlow chạy các truy vấn
            này trên khoảng 30 phút trước đến 30 phút sau lúc incident bắt đầu và lưu kết quả làm
            bằng chứng.
          </CardDescription>
        </div>
        {mayManage && !adding && !full ? (
          <Button onClick={() => setAdding(true)}>
            <Plus />
            Thêm truy vấn
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {adding ? (
          <TemplateForm
            project={project}
            datasources={datasources}
            onSaved={() => {
              setAdding(false);
              void load();
            }}
            onCancel={() => setAdding(false)}
          />
        ) : null}
        {templates === null && !error ? <Spinner className="size-5" /> : null}
        {templates?.length === 0 && !adding ? (
          <p className="text-sm text-muted-foreground">
            Chưa có truy vấn nào: bằng chứng của incident chỉ gồm các lần deploy.
            {datasources.length === 0 ? (
              <>
                {' '}
                Trước hết hãy thêm nguồn dữ liệu ở trang{' '}
                <Link
                  href={`/orgs/${organization.id}/integrations`}
                  className="underline underline-offset-4"
                >
                  Tích hợp
                </Link>
                .
              </>
            ) : null}
          </p>
        ) : null}
        {templates && templates.length > 0 ? (
          <ol className="flex flex-col divide-y">
            {templates.map((template, index) => (
              <TemplateRow
                key={template.id}
                project={project}
                template={template}
                datasources={datasources}
                mayManage={mayManage}
                first={index === 0}
                last={index === templates.length - 1}
                onMove={(by) => void move(index, by)}
                onChanged={() => void load()}
              />
            ))}
          </ol>
        ) : null}
        {full && mayManage ? (
          <p className="text-xs text-muted-foreground">
            Đã đủ {MAX_TEMPLATES} truy vấn, mức tối đa của một project.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function TemplateRow({
  project,
  template,
  datasources,
  mayManage,
  first,
  last,
  onMove,
  onChanged,
}: {
  project: Project;
  template: QueryTemplate;
  datasources: Datasource[];
  mayManage: boolean;
  first: boolean;
  last: boolean;
  onMove: (by: -1 | 1) => void;
  onChanged: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setError(null);
    try {
      await withAccessToken((t) =>
        telemetryApi.removeTemplate(t, organization.id, project.id, template.id),
      );
      onChanged();
    } catch (removeError) {
      setError(errorMessage(removeError));
    }
  }

  if (editing) {
    return (
      <li className="py-3">
        <TemplateForm
          project={project}
          datasources={datasources}
          template={template}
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
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{template.name}</span>
          <Badge variant="outline">{TEMPLATE_KIND_LABELS[template.kind]}</Badge>
          <span className="text-xs text-muted-foreground">trên {template.datasource.name}</span>
        </div>
        {mayManage ? (
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Chạy sớm hơn"
              disabled={first}
              onClick={() => onMove(-1)}
            >
              <ArrowUp />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Chạy muộn hơn"
              disabled={last}
              onClick={() => onMove(1)}
            >
              <ArrowDown />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={`Sửa ${template.name}`}
              onClick={() => setEditing(true)}
            >
              <Pencil />
            </Button>
            <ConfirmDialog
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label={`Xoá ${template.name}`}
                >
                  <Trash2 />
                </Button>
              }
              title={`Xoá truy vấn “${template.name}”?`}
              description="Bằng chứng đã thu thập bằng truy vấn này vẫn được giữ."
              confirmLabel="Xoá"
              onConfirm={() => void remove()}
            />
          </div>
        ) : null}
      </div>
      <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
        {template.query}
      </pre>
      <FormError message={error} />
    </li>
  );
}

function TemplateForm({
  project,
  datasources,
  template,
  onSaved,
  onCancel,
}: {
  project: Project;
  datasources: Datasource[];
  template?: QueryTemplate;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [kind, setKind] = useState<TemplateKind>(template?.kind ?? 'metric');
  const usable = datasources.filter((d) => d.kind === DATASOURCE_FOR_TEMPLATE[kind]);
  const [datasourceId, setDatasourceId] = useState(template?.datasource.id ?? '');
  const [name, setName] = useState(template?.name ?? '');
  const [query, setQuery] = useState(template?.query ?? '');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = template?.id ?? 'new';
  const chosen = usable.some((d) => d.id === datasourceId) ? datasourceId : (usable[0]?.id ?? '');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setFields({});
    try {
      if (template) {
        await withAccessToken((t) =>
          telemetryApi.updateTemplate(t, organization.id, project.id, template.id, {
            ...(name !== template.name ? { name } : {}),
            ...(query !== template.query ? { query } : {}),
            ...(chosen !== template.datasource.id ? { datasourceId: chosen } : {}),
            // Something to change, so an untouched form still saves.
            position: template.position,
          }),
        );
      } else {
        await withAccessToken((t) =>
          telemetryApi.createTemplate(t, organization.id, project.id, {
            kind,
            name,
            query,
            datasourceId: chosen,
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
          <FieldLabel htmlFor={`tpl-kind-${id}`}>Loại</FieldLabel>
          <Select
            value={kind}
            onValueChange={(v) => setKind(v as TemplateKind)}
            disabled={template !== undefined}
          >
            <SelectTrigger id={`tpl-kind-${id}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TEMPLATE_KINDS.map((k) => (
                <SelectItem key={k} value={k}>
                  {TEMPLATE_KIND_LABELS[k]} ({DATASOURCE_KIND_LABELS[DATASOURCE_FOR_TEMPLATE[k]]})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field data-invalid={Boolean(fields.datasourceId)}>
          <FieldLabel htmlFor={`tpl-source-${id}`}>Nguồn dữ liệu</FieldLabel>
          {usable.length > 0 ? (
            <Select value={chosen} onValueChange={setDatasourceId}>
              <SelectTrigger id={`tpl-source-${id}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {usable.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <p className="text-sm text-muted-foreground">
              Chưa có nguồn {DATASOURCE_KIND_LABELS[DATASOURCE_FOR_TEMPLATE[kind]]} nào. Thêm ở
              trang{' '}
              <Link
                href={`/orgs/${organization.id}/integrations`}
                className="underline underline-offset-4"
              >
                Tích hợp
              </Link>
              .
            </p>
          )}
          <FieldError>{fields.datasourceId}</FieldError>
        </Field>
      </div>
      {!template ? (
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">Bắt đầu từ mẫu</span>
          <div className="flex flex-wrap gap-2">
            {TEMPLATE_SAMPLES[kind].map((sample) => (
              <Button
                key={sample.name}
                type="button"
                variant="outline"
                size="sm"
                title={sample.hint}
                onClick={() => {
                  setName(sample.name);
                  setQuery(sample.query);
                }}
              >
                {sample.name}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      <Field data-invalid={Boolean(fields.name)}>
        <FieldLabel htmlFor={`tpl-name-${id}`}>Tên</FieldLabel>
        <Input
          id={`tpl-name-${id}`}
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={Boolean(fields.name)}
        />
        <FieldError>{fields.name}</FieldError>
      </Field>
      <Field data-invalid={Boolean(fields.query)}>
        <FieldLabel htmlFor={`tpl-query-${id}`}>
          Truy vấn ({kind === 'metric' ? 'PromQL' : kind === 'log' ? 'LogQL' : 'TraceQL'})
        </FieldLabel>
        <Textarea
          id={`tpl-query-${id}`}
          rows={4}
          maxLength={4000}
          className="font-mono text-xs"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-invalid={Boolean(fields.query)}
        />
        <FieldDescription>
          Placeholder lấy từ incident, đặt trong dấu nháy kép: {'{{project}}'}, {'{{environment}}'},{' '}
          {'{{alertname}}'}, {'{{label.<tên>}}'} (label của alert đầu tiên). Thiếu giá trị thì truy
          vấn không chạy.
        </FieldDescription>
        <FieldError>{fields.query}</FieldError>
      </Field>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={saving || !chosen}>
          {saving ? <Spinner /> : null}
          {template ? 'Lưu' : 'Thêm truy vấn'}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Huỷ
        </Button>
      </div>
    </form>
  );
}
