'use client';

import { can, ErrorCode, type ActionWebhook } from '@forgeflow/contracts';
import { Copy, KeyRound, Pencil, Plus, Power, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { ApiError } from '@/lib/api-client';
import { otherFieldErrors, remediationFieldErrors } from '../labels';
import { remediationApi } from '../remediation-api';

/** How a receiver checks a request came from ForgeFlow (shown with a new signing secret). */
const VERIFY_EXAMPLE = [
  '// Node.js: kiểm tra chữ ký trước khi làm gì',
  "const ts = req.headers['x-forgeflow-timestamp'];",
  "const expected = 'sha256=' + crypto.createHmac('sha256', SECRET)",
  "  .update(`${ts}.${rawBody}`).digest('hex');",
  "// So sánh với req.headers['x-forgeflow-signature'] bằng crypto.timingSafeEqual,",
  '// bỏ qua request có timestamp lệch quá 5 phút, và làm mỗi Idempotency-Key một lần.',
].join('\n');

/**
 * Where webhook actions are sent: a deploy script or internal service of yours. Every request is
 * signed with the webhook's secret (HMAC-SHA256) and carries an Idempotency-Key.
 */
export function ActionWebhooksCard() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const mayConfigure = can(organization.role, 'remediation.configure');
  const [webhooks, setWebhooks] = useState<ActionWebhook[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setWebhooks(await withAccessToken((t) => remediationApi.webhooks(t, organization.id)));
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
          <CardTitle>Webhook khắc phục</CardTitle>
          <CardDescription>
            Nơi ForgeFlow gửi action khắc phục kiểu webhook (một script deploy, một dịch vụ nội bộ
            của bạn), sau khi đủ người duyệt. Mỗi request được ký HMAC-SHA256 bằng secret riêng của
            webhook và mang Idempotency-Key. Chỉ gửi tới địa chỉ công khai.
          </CardDescription>
        </div>
        {mayConfigure && !adding ? (
          <Button onClick={() => setAdding(true)}>
            <Plus />
            Thêm webhook
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {secret ? <SecretOnce secret={secret} onClose={() => setSecret(null)} /> : null}
        {adding ? (
          <WebhookForm
            onSaved={(created) => {
              setAdding(false);
              if (created) setSecret(created);
              void load();
            }}
            onCancel={() => setAdding(false)}
          />
        ) : null}
        {webhooks === null && !error ? <Spinner className="size-5" /> : null}
        {webhooks?.length === 0 && !adding ? (
          <p className="text-sm text-muted-foreground">
            Chưa có webhook nào.
            {mayConfigure ? '' : ' Chủ sở hữu hoặc quản trị viên sẽ thêm.'}
          </p>
        ) : null}
        {webhooks && webhooks.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {webhooks.map((webhook) => (
              <WebhookRow
                key={webhook.id}
                webhook={webhook}
                mayConfigure={mayConfigure}
                onChanged={() => void load()}
                onSecret={(value) => setSecret({ name: webhook.name, value })}
              />
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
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

/** A new signing secret, shown this once, with how to check a signature. */
function SecretOnce({
  secret,
  onClose,
}: {
  secret: { name: string; value: string };
  onClose: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-4">
      <p className="text-sm font-medium">
        Secret ký của “{secret.name}” chỉ hiện lần này. Chép ngay vào cấu hình của bên nhận.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all">
          {secret.value}
        </code>
        <CopyButton text={secret.value} label="Chép secret" />
      </div>
      <p className="text-sm text-muted-foreground">
        Mỗi request có header X-ForgeFlow-Timestamp, X-ForgeFlow-Signature (sha256=HMAC của
        “timestamp.body”) và Idempotency-Key:
      </p>
      <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre">
        {VERIFY_EXAMPLE}
      </pre>
      <div>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Đã chép xong
        </Button>
      </div>
    </div>
  );
}

function WebhookRow({
  webhook,
  mayConfigure,
  onChanged,
  onSecret,
}: {
  webhook: ActionWebhook;
  mayConfigure: boolean;
  onChanged: () => void;
  onSecret: (value: string) => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(work: (token: string) => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await withAccessToken(work);
      onChanged();
    } catch (workError) {
      if (workError instanceof ApiError && workError.code === ErrorCode.InUse) {
        const details = workError.details as { actions?: unknown } | undefined;
        const names = Array.isArray(details?.actions) ? details.actions.join(', ') : '';
        setError(
          `Webhook đang được dùng bởi action ${names || 'khác'}. Đổi hoặc xoá các action đó trước.`,
        );
      } else {
        setError(errorMessage(workError));
      }
    } finally {
      setBusy(false);
    }
  }

  async function rotate() {
    setBusy(true);
    setError(null);
    try {
      const rotated = await withAccessToken((t) =>
        remediationApi.rotateWebhookSecret(t, organization.id, webhook.id),
      );
      if (rotated.value) onSecret(rotated.value);
      onChanged();
    } catch (rotateError) {
      setError(errorMessage(rotateError));
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <li className="py-3">
        <WebhookForm
          webhook={webhook}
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
            <span className="font-medium">{webhook.name}</span>
            {webhook.status !== 'active' ? <Badge variant="secondary">Đang tắt</Badge> : null}
            {!webhook.hasSecret ? <Badge variant="destructive">Secret đã thu hồi</Badge> : null}
          </div>
          <code className="font-mono text-xs break-all text-muted-foreground">{webhook.url}</code>
          <span className="text-xs text-muted-foreground">
            {webhook.actions === 0
              ? 'Chưa action nào dùng.'
              : `${webhook.actions} action đang dùng.`}
          </span>
        </div>
        {mayConfigure ? (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run((t) =>
                  remediationApi.updateWebhook(t, organization.id, webhook.id, {
                    enabled: webhook.status !== 'active',
                  }),
                )
              }
            >
              {busy ? <Spinner /> : <Power />}
              {webhook.status === 'active' ? 'Tắt' : 'Bật'}
            </Button>
            <ConfirmDialog
              trigger={
                <Button variant="outline" size="sm" disabled={busy}>
                  <KeyRound />
                  Đổi secret
                </Button>
              }
              title={`Đổi secret ký của “${webhook.name}”?`}
              description="Secret cũ thôi được dùng ngay. Bên nhận phải cập nhật secret mới, nếu không sẽ từ chối các request sau."
              confirmLabel="Đổi secret"
              onConfirm={() => void rotate()}
            />
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <Pencil />
              Sửa
            </Button>
            <ConfirmDialog
              trigger={
                <Button variant="outline" size="sm" aria-label={`Xoá ${webhook.name}`}>
                  <Trash2 />
                </Button>
              }
              title={`Xoá webhook “${webhook.name}”?`}
              description="Chỉ xoá được webhook không còn action nào dùng."
              confirmLabel="Xoá"
              onConfirm={() =>
                void run((t) => remediationApi.removeWebhook(t, organization.id, webhook.id))
              }
            />
          </div>
        ) : null}
      </div>
      <FormError message={error} />
    </li>
  );
}

function WebhookForm({
  webhook,
  onSaved,
  onCancel,
}: {
  webhook?: ActionWebhook;
  onSaved: (created?: { name: string; value: string }) => void;
  onCancel: () => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [name, setName] = useState(webhook?.name ?? '');
  const [url, setUrl] = useState(webhook?.url ?? '');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = webhook?.id ?? 'new';

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setFields({});
    try {
      if (webhook) {
        const changes = {
          ...(name.trim() !== webhook.name ? { name: name.trim() } : {}),
          ...(url.trim() !== webhook.url ? { url: url.trim() } : {}),
        };
        if (Object.keys(changes).length > 0) {
          await withAccessToken((t) =>
            remediationApi.updateWebhook(t, organization.id, webhook.id, changes),
          );
        }
        onSaved();
      } else {
        const created = await withAccessToken((t) =>
          remediationApi.createWebhook(t, organization.id, { name: name.trim(), url: url.trim() }),
        );
        onSaved({ name: created.webhook.name, value: created.signingSecret });
      }
    } catch (saveError) {
      const byField = remediationFieldErrors(saveError);
      if (saveError instanceof ApiError && saveError.code === ErrorCode.NameTaken) {
        byField.name = 'Organization đã có tích hợp tên này.';
      }
      setFields(byField);
      setError(
        Object.keys(byField).length > 0
          ? otherFieldErrors(byField, ['name', 'url'])
          : errorMessage(saveError),
      );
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
      <div className="grid gap-4 sm:grid-cols-[14rem_1fr]">
        <Field data-invalid={Boolean(fields.name)}>
          <FieldLabel htmlFor={`aw-name-${id}`}>Tên</FieldLabel>
          <Input
            id={`aw-name-${id}`}
            required
            maxLength={100}
            placeholder="Deploy script"
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={Boolean(fields.name)}
          />
          <FieldError>{fields.name}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields.url)}>
          <FieldLabel htmlFor={`aw-url-${id}`}>URL</FieldLabel>
          <Input
            id={`aw-url-${id}`}
            required
            type="url"
            placeholder="https://deploy.example.com/forgeflow"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            aria-invalid={Boolean(fields.url)}
          />
          <FieldDescription>
            ForgeFlow gửi POST tới đây và không theo chuyển hướng.
          </FieldDescription>
          <FieldError>{fields.url}</FieldError>
        </Field>
      </div>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={saving}>
          {saving ? <Spinner /> : null}
          {webhook ? 'Lưu' : 'Thêm webhook'}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Huỷ
        </Button>
      </div>
    </form>
  );
}
