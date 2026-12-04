'use client';

import {
  can,
  ErrorCode,
  type CreateRecommendationRequest,
  type Deployment,
  type IncidentDetail,
  type Recommendation,
  type RecommendationPreview,
  type RemediationAction,
} from '@forgeflow/contracts';
import { Eye, Send, Wrench } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { formatDateTime } from '@/features/account/format-time';
import { useAuth } from '@/features/auth/auth-provider';
import { FormError } from '@/features/auth/components/form-alert';
import { errorMessage } from '@/features/auth/messages';
import { useOrganization } from '@/features/organizations/components/organization-scope';
import { deploymentsApi } from '@/features/projects/projects-api';
import { ApiError } from '@/lib/api-client';
import {
  ACTION_TYPE_LABELS,
  ADAPTER_LABELS,
  isFinished,
  otherFieldErrors,
  recommendationTitle,
  remediationFieldErrors,
} from '../labels';
import { remediationApi } from '../remediation-api';
import { approvalsChanged } from '../use-awaiting-approvals';
import { RecommendationsTable } from './approvals-view';
import { approvalRequirement, PlanDetails, PolicyProblems } from './plan-details';

/**
 * The remediations of an incident, and proposing one: an action configured for the incident's
 * environment, previewed (dry-run) before it is sent for approval.
 */
export function IncidentRemediationCard({
  incident,
  refreshKey,
}: {
  incident: IncidentDetail;
  /** Changes when the incident changes (its live stream): the list reloads. */
  refreshKey: number;
}) {
  const organization = useOrganization();
  const { withAccessToken } = useAuth();
  const [items, setItems] = useState<Recommendation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [proposing, setProposing] = useState(false);

  const load = useCallback(async () => {
    try {
      const page = await withAccessToken((t) =>
        remediationApi.recommendations(t, organization.id, { incidentId: incident.id, limit: 20 }),
      );
      setItems(page.recommendations);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    }
  }, [withAccessToken, organization.id, incident.id]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const underway = items?.some((item) => !isFinished(item.status)) ?? false;
  const environment = incident.environment;
  const mayPropose =
    can(organization.role, 'remediation.propose') &&
    incident.status !== 'resolved' &&
    environment !== null &&
    !underway;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <CardTitle>Khắc phục</CardTitle>
          <CardDescription>
            Đề xuất một action đã cấu hình sẵn cho environment (rollback, gọi webhook). ForgeFlow
            chỉ thực hiện sau khi đủ người duyệt, rồi kiểm tra environment đã hồi phục chưa.
          </CardDescription>
        </div>
        {mayPropose && !proposing ? (
          <Button onClick={() => setProposing(true)}>
            <Wrench />
            Đề xuất khắc phục
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormError message={error} />
        {environment === null ? (
          <p className="text-sm text-muted-foreground">
            Incident này không gắn environment nào, nên không có action khắc phục để đề xuất.
          </p>
        ) : null}
        {proposing && environment ? (
          <ProposeForm
            incident={incident}
            environment={environment}
            onCancel={() => setProposing(false)}
          />
        ) : null}
        {underway && can(organization.role, 'remediation.propose') ? (
          <p className="text-sm text-muted-foreground">
            Mỗi environment chỉ có một đề xuất khắc phục chờ duyệt hoặc đang chạy tại một thời điểm.
          </p>
        ) : null}
        {items === null && !error ? <Spinner className="size-5" /> : null}
        {items?.length === 0 && !proposing && environment ? (
          <p className="text-sm text-muted-foreground">Chưa có đề xuất khắc phục nào.</p>
        ) : null}
        {items && items.length > 0 ? (
          <RecommendationsTable items={items} showIncident={false} />
        ) : null}
      </CardContent>
    </Card>
  );
}

function deploymentName(deployment: Deployment): string {
  return deployment.version ?? deployment.sha?.slice(0, 7) ?? deployment.id.slice(0, 8);
}

function ProposeForm({
  incident,
  environment,
  onCancel,
}: {
  incident: IncidentDetail;
  environment: { id: string; name: string };
  onCancel: () => void;
}) {
  const organization = useOrganization();
  const router = useRouter();
  const { withAccessToken } = useAuth();
  const [actions, setActions] = useState<RemediationAction[] | null>(null);
  const [deployments, setDeployments] = useState<Deployment[] | null>(null);
  const [actionId, setActionId] = useState('');
  const [deploymentId, setDeploymentId] = useState('');
  const [rationale, setRationale] = useState('');
  const [preview, setPreview] = useState<RecommendationPreview | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState<string | null>(null);
  const [busy, setBusy] = useState<'preview' | 'propose' | null>(null);
  const projectId = incident.project.id;

  useEffect(() => {
    void withAccessToken((t) => remediationApi.actions(t, organization.id, projectId))
      .then((list) => {
        const usable = list.filter((a) => a.environment.id === environment.id && a.enabled);
        setActions(usable);
        if (usable.length === 1) setActionId(usable[0]!.id);
      })
      .catch((loadError) => setError(errorMessage(loadError)));
  }, [withAccessToken, organization.id, projectId, environment.id]);

  const action = actions?.find((a) => a.id === actionId) ?? null;
  const needsDeployment = action?.type === 'rollback_deployment';

  useEffect(() => {
    if (!needsDeployment || deployments !== null) return;
    void withAccessToken((t) =>
      deploymentsApi.list(t, organization.id, projectId, {
        environmentId: environment.id,
        kind: 'deployment',
      }),
    )
      .then((page) => {
        const usable = page.deployments.filter(
          (d) => d.status === 'success' || d.status === 'inactive',
        );
        setDeployments(usable);
        // The newest is most likely the one that broke it: the one before it by default.
        const target = usable[1] ?? usable[0];
        if (target) setDeploymentId(target.id);
      })
      .catch((loadError) => setError(errorMessage(loadError)));
  }, [withAccessToken, organization.id, projectId, environment.id, needsDeployment, deployments]);

  /** What is proposed is what was previewed: any change asks for a new preview. */
  function changed() {
    setPreview(null);
    setFields({});
    setError(null);
    setExisting(null);
  }

  function body(): CreateRecommendationRequest {
    return {
      actionId,
      parameters: needsDeployment ? { deploymentId } : {},
      ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
    };
  }

  async function send(kind: 'preview' | 'propose') {
    setBusy(kind);
    setError(null);
    setFields({});
    setExisting(null);
    try {
      if (kind === 'preview') {
        setPreview(
          await withAccessToken((t) =>
            remediationApi.preview(t, organization.id, incident.id, body()),
          ),
        );
        setBusy(null);
      } else {
        const created = await withAccessToken((t) =>
          remediationApi.propose(t, organization.id, incident.id, body()),
        );
        approvalsChanged();
        router.push(`/orgs/${organization.id}/approvals/${created.id}`);
      }
    } catch (sendError) {
      if (sendError instanceof ApiError && sendError.code === ErrorCode.RemediationInProgress) {
        const details = sendError.details as { recommendationId?: unknown } | undefined;
        setExisting(
          typeof details?.recommendationId === 'string' ? details.recommendationId : null,
        );
      }
      const byField = remediationFieldErrors(sendError);
      setFields(byField);
      setError(
        Object.keys(byField).length > 0
          ? otherFieldErrors(byField, ['actionId', 'parameters.deploymentId', 'rationale'])
          : errorMessage(sendError),
      );
      setPreview(null);
      setBusy(null);
    }
  }

  if (actions === null) {
    return error ? <FormError message={error} /> : <Spinner className="size-5" />;
  }
  if (actions.length === 0) {
    return (
      <div className="flex flex-col gap-3 rounded-lg border p-4 text-sm">
        <p className="text-muted-foreground">
          Environment {environment.name} chưa có action khắc phục nào đang bật.{' '}
          {can(organization.role, 'remediation.configure') ? (
            <>
              Thêm trong{' '}
              <Link
                href={`/orgs/${organization.id}/projects/${projectId}`}
                className="underline underline-offset-4"
              >
                trang project {incident.project.name}
              </Link>
              .
            </>
          ) : (
            'Chủ sở hữu hoặc quản trị viên thêm trong trang project.'
          )}
        </p>
        <Button variant="ghost" className="self-start" onClick={onCancel}>
          Đóng
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <Field data-invalid={Boolean(fields.actionId)}>
        <FieldLabel htmlFor="propose-action">Action</FieldLabel>
        <Select
          value={actionId}
          onValueChange={(value) => {
            setActionId(value);
            changed();
          }}
        >
          <SelectTrigger id="propose-action">
            <SelectValue placeholder="Chọn action" />
          </SelectTrigger>
          <SelectContent>
            {actions.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name} ({ACTION_TYPE_LABELS[a.type]} qua {ADAPTER_LABELS[a.adapter]})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription>
          Các action đang bật của {environment.name}, do chủ sở hữu hoặc quản trị viên cấu hình
          trong trang project.
        </FieldDescription>
        <FieldError>{fields.actionId}</FieldError>
      </Field>

      {needsDeployment ? (
        <Field data-invalid={Boolean(fields['parameters.deploymentId'])}>
          <FieldLabel htmlFor="propose-deployment">Quay về deployment</FieldLabel>
          {deployments === null ? (
            <Spinner className="size-5" />
          ) : deployments.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Chưa có deployment thành công nào của {environment.name} để quay về.
            </p>
          ) : (
            <Select
              value={deploymentId}
              onValueChange={(value) => {
                setDeploymentId(value);
                changed();
              }}
            >
              <SelectTrigger id="propose-deployment">
                <SelectValue placeholder="Chọn deployment" />
              </SelectTrigger>
              <SelectContent>
                {deployments.map((d, index) => (
                  <SelectItem key={d.id} value={d.id}>
                    {deploymentName(d)} · {formatDateTime(d.createdAt)}
                    {index === 0 ? ' (mới nhất)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <FieldDescription>
            Các deployment thành công của {environment.name}, mới nhất trước. Mặc định là bản ngay
            trước bản mới nhất.
          </FieldDescription>
          <FieldError>{fields['parameters.deploymentId']}</FieldError>
        </Field>
      ) : null}

      <Field data-invalid={Boolean(fields.rationale)}>
        <FieldLabel htmlFor="propose-rationale">Lý do (không bắt buộc)</FieldLabel>
        <Textarea
          id="propose-rationale"
          maxLength={5000}
          placeholder="Vì sao nên làm việc này: deploy nào gây lỗi, đã thấy gì…"
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
        />
        <FieldError>{fields.rationale}</FieldError>
      </Field>

      {preview ? (
        <div className="flex flex-col gap-3 rounded-lg bg-muted/40 p-3">
          <p className="font-medium">{recommendationTitle(preview.title)}</p>
          <PlanDetails plan={preview.plan} actionName={action?.name} />
          <p className="text-sm">
            {approvalRequirement(preview.policy)} Đề xuất hết hạn sau{' '}
            {preview.policy.approvalTtlMinutes} phút nếu chưa đủ phiếu.
          </p>
          <PolicyProblems
            problems={preview.policy.problems}
            okText="Lúc này không có gì chặn việc thực hiện."
          />
        </div>
      ) : null}

      <FormError message={error} />
      {existing ? (
        <Link
          href={`/orgs/${organization.id}/approvals/${existing}`}
          className="text-sm underline underline-offset-4"
        >
          Xem đề xuất đang mở của environment này
        </Link>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {preview ? (
          <Button onClick={() => void send('propose')} disabled={busy !== null}>
            {busy === 'propose' ? <Spinner /> : <Send />}
            Gửi đề xuất
          </Button>
        ) : (
          <Button
            onClick={() => void send('preview')}
            disabled={busy !== null || !actionId || (needsDeployment && !deploymentId)}
          >
            {busy === 'preview' ? <Spinner /> : <Eye />}
            Xem trước (dry-run)
          </Button>
        )}
        <Button variant="ghost" onClick={onCancel}>
          Huỷ
        </Button>
      </div>
    </div>
  );
}
