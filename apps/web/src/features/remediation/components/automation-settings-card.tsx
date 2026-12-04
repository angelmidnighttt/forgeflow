'use client';

import {
  APPROVAL_TTL_MINUTES_MAX,
  APPROVAL_TTL_MINUTES_MIN,
  APPROVALS_MAX,
  can,
  updateAutomationSettingsRequestSchema,
  type AutomationSettings,
  type UpdateAutomationSettingsRequest,
} from '@forgeflow/contracts';
import { OctagonX, Play } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { formatDateTime, formatRelative } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError, FormSuccess } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { remediationApi } from '../remediation-api';

function person(p: { name: string | null; email: string } | null): string {
  return p ? (p.name ?? p.email) : 'Một quản trị viên';
}

/**
 * The organization's automation: the kill switch that stops every remediation before it runs,
 * and the approval policy (how many approvals, by whom, for how long).
 */
export function AutomationSettingsCard() {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [settings, setSettings] = useState<AutomationSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSettings(await withAccessToken((t) => remediationApi.settings(t, organization.id)));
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
      <CardHeader>
        <CardTitle>Khắc phục tự động</CardTitle>
        <CardDescription>
          ForgeFlow chỉ thực hiện action khắc phục đã cấu hình sẵn cho từng environment, sau khi đủ
          người duyệt. Kill switch dừng mọi khắc phục của organization trước khi thực hiện.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <FormError message={error} />
        {settings === null && !error ? <Spinner className="size-5" /> : null}
        {settings ? (
          <>
            <KillSwitch settings={settings} onChanged={setSettings} />
            <PolicyForm settings={settings} onSaved={setSettings} />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function KillSwitch({
  settings,
  onChanged,
}: {
  settings: AutomationSettings;
  onChanged: (settings: AutomationSettings) => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const mayToggle = can(organization.role, 'automation.kill_switch');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { killSwitch, globalKillSwitch } = settings;

  async function set(on: boolean) {
    setBusy(true);
    setError(null);
    try {
      onChanged(
        await withAccessToken((t) =>
          remediationApi.setKillSwitch(t, organization.id, {
            on,
            ...(on && reason.trim() ? { reason: reason.trim() } : {}),
          }),
        ),
      );
      setReason('');
    } catch (switchError) {
      setError(errorMessage(switchError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-medium">Kill switch</h3>
      {globalKillSwitch.on ? (
        <Alert variant="destructive">
          <OctagonX />
          <AlertTitle>
            Đội vận hành ForgeFlow đã tắt khắc phục tự động cho mọi organization
          </AlertTitle>
          <AlertDescription>
            {globalKillSwitch.reason ? `Lý do: ${globalKillSwitch.reason}. ` : ''}
            Không khắc phục nào được thực hiện cho tới khi họ bật lại.
          </AlertDescription>
        </Alert>
      ) : null}
      {killSwitch.on ? (
        <Alert variant="destructive">
          <OctagonX />
          <AlertTitle>Đang bật: không khắc phục nào của organization được thực hiện</AlertTitle>
          <AlertDescription>
            {person(killSwitch.changedBy)} bật
            {killSwitch.changedAt ? (
              <>
                {' '}
                <time dateTime={killSwitch.changedAt} title={formatDateTime(killSwitch.changedAt)}>
                  {formatRelative(killSwitch.changedAt)}
                </time>
              </>
            ) : null}
            .{killSwitch.reason ? ` Lý do: ${killSwitch.reason}` : ''}
          </AlertDescription>
        </Alert>
      ) : (
        <p className="text-sm text-muted-foreground">
          Đang tắt: khắc phục đã được duyệt sẽ được thực hiện.
          {killSwitch.changedAt
            ? ` ${person(killSwitch.changedBy)} tắt ${formatRelative(killSwitch.changedAt)}.`
            : ''}
        </p>
      )}
      <FormError message={error} />
      {mayToggle && !killSwitch.on ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <Field className="sm:max-w-md">
            <FieldLabel htmlFor="kill-switch-reason">Lý do (không bắt buộc)</FieldLabel>
            <Input
              id="kill-switch-reason"
              maxLength={500}
              placeholder="Đang bảo trì hệ thống deploy"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <ConfirmDialog
            trigger={
              <Button variant="destructive" disabled={busy}>
                {busy ? <Spinner /> : <OctagonX />}
                Bật kill switch
              </Button>
            }
            title="Bật kill switch?"
            description="Không khắc phục nào của organization được thực hiện cho tới khi tắt: đề xuất đã duyệt mà chưa chạy bị chặn, và không ai phê duyệt được. Action đã gửi đi thì không thu hồi được."
            confirmLabel="Bật kill switch"
            onConfirm={() => void set(true)}
          />
        </div>
      ) : null}
      {mayToggle && killSwitch.on ? (
        <div>
          <Button variant="outline" disabled={busy} onClick={() => void set(false)}>
            {busy ? <Spinner /> : <Play />}
            Tắt kill switch
          </Button>
        </div>
      ) : null}
      {!mayToggle ? (
        <p className="text-xs text-muted-foreground">
          Chỉ chủ sở hữu và quản trị viên bật, tắt được kill switch.
        </p>
      ) : null}
    </section>
  );
}

/** The approval policy; owners and admins change it, others read it. */
function PolicyForm({
  settings,
  onSaved,
}: {
  settings: AutomationSettings;
  onSaved: (settings: AutomationSettings) => void;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const editable = can(organization.role, 'remediation.configure');
  const [approvals, setApprovals] = useState(String(settings.approvals));
  const [protectedApprovals, setProtectedApprovals] = useState(String(settings.protectedApprovals));
  const [ttl, setTtl] = useState(String(settings.approvalTtlMinutes));
  const [selfApproval, setSelfApproval] = useState(settings.allowSelfApproval);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSaved(false);
    const body: UpdateAutomationSettingsRequest = {};
    if (Number(approvals) !== settings.approvals) body.approvals = Number(approvals);
    if (Number(protectedApprovals) !== settings.protectedApprovals) {
      body.protectedApprovals = Number(protectedApprovals);
    }
    if (Number(ttl) !== settings.approvalTtlMinutes) body.approvalTtlMinutes = Number(ttl);
    if (selfApproval !== settings.allowSelfApproval) body.allowSelfApproval = selfApproval;
    if (Object.keys(body).length === 0) {
      setFields({});
      setSaved(true);
      return;
    }
    const checked = updateAutomationSettingsRequestSchema.safeParse(body);
    if (!checked.success) {
      const next: Record<string, string> = {};
      for (const issue of checked.error.issues) {
        const key = String(issue.path[0] ?? '');
        next[key] ??=
          key === 'approvalTtlMinutes'
            ? `Từ ${APPROVAL_TTL_MINUTES_MIN} đến ${APPROVAL_TTL_MINUTES_MAX} phút.`
            : `Từ 1 đến ${APPROVALS_MAX} phiếu.`;
      }
      setFields(next);
      return;
    }
    setFields({});
    setSaving(true);
    try {
      onSaved(
        await withAccessToken((t) =>
          remediationApi.updateSettings(t, organization.id, checked.data),
        ),
      );
      setSaved(true);
    } catch (saveError) {
      setError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4 border-t pt-6">
      <h3 className="text-sm font-medium">Chính sách phê duyệt</h3>
      {saved ? <FormSuccess>Đã lưu chính sách. Áp dụng cho đề xuất mới.</FormSuccess> : null}
      <FormError message={error} />
      <div className="grid gap-4 sm:grid-cols-3">
        <Field data-invalid={Boolean(fields.approvals)}>
          <FieldLabel htmlFor="policy-approvals">Số phiếu duyệt</FieldLabel>
          <Input
            id="policy-approvals"
            type="number"
            min={1}
            max={APPROVALS_MAX}
            disabled={!editable}
            value={approvals}
            onChange={(e) => setApprovals(e.target.value)}
          />
          <FieldDescription>
            Environment thường: chủ sở hữu, quản trị viên, thành viên.
          </FieldDescription>
          <FieldError>{fields.approvals}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields.protectedApprovals)}>
          <FieldLabel htmlFor="policy-protected">Số phiếu (được bảo vệ)</FieldLabel>
          <Input
            id="policy-protected"
            type="number"
            min={1}
            max={APPROVALS_MAX}
            disabled={!editable}
            value={protectedApprovals}
            onChange={(e) => setProtectedApprovals(e.target.value)}
          />
          <FieldDescription>
            Environment được bảo vệ: chỉ chủ sở hữu và quản trị viên.
          </FieldDescription>
          <FieldError>{fields.protectedApprovals}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fields.approvalTtlMinutes)}>
          <FieldLabel htmlFor="policy-ttl">Thời hạn duyệt (phút)</FieldLabel>
          <Input
            id="policy-ttl"
            type="number"
            min={APPROVAL_TTL_MINUTES_MIN}
            max={APPROVAL_TTL_MINUTES_MAX}
            disabled={!editable}
            value={ttl}
            onChange={(e) => setTtl(e.target.value)}
          />
          <FieldDescription>Chưa đủ phiếu khi hết hạn thì đề xuất hết hiệu lực.</FieldDescription>
          <FieldError>{fields.approvalTtlMinutes}</FieldError>
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={selfApproval}
          disabled={!editable}
          onChange={(e) => setSelfApproval(e.target.checked)}
          className="size-4 accent-primary"
        />
        Cho người đề xuất tự duyệt đề xuất của mình (phiếu của họ được tính)
      </label>
      {editable ? (
        <div>
          <Button type="submit" disabled={saving}>
            {saving ? <Spinner /> : null}
            Lưu chính sách
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Chỉ chủ sở hữu và quản trị viên đổi được chính sách.
        </p>
      )}
    </form>
  );
}
