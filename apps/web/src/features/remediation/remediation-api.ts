import {
  actionWebhookSchema,
  automationRunSchema,
  automationSettingsSchema,
  createdActionWebhookSchema,
  recommendationDetailSchema,
  recommendationPageSchema,
  recommendationPreviewSchema,
  remediationActionSchema,
  rotatedIntegrationSecretSchema,
  type CreateActionWebhookRequest,
  type CreateRecommendationRequest,
  type CreateRemediationActionRequest,
  type RecommendationStatus,
  type SetKillSwitchRequest,
  type UpdateActionWebhookRequest,
  type UpdateAutomationSettingsRequest,
  type UpdateRemediationActionRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { apiData, apiRequest } from '@/lib/api-client';

const orgPath = (orgId: string) => `/api/v1/organizations/${encodeURIComponent(orgId)}`;
const actionsPath = (orgId: string, projectId: string) =>
  `${orgPath(orgId)}/projects/${encodeURIComponent(projectId)}/remediation-actions`;
const webhooksPath = (orgId: string) => `${orgPath(orgId)}/automation/webhooks`;
const recommendationPath = (orgId: string, id: string) =>
  `${orgPath(orgId)}/recommendations/${encodeURIComponent(id)}`;

/**
 * A new Idempotency-Key for a vote. randomUUID needs a secure context (https or localhost); the
 * same 128 random bits in hex otherwise.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The name of an action webhook's signing secret among its integration's secrets. */
const SIGNING_SECRET = 'signing_secret';

/**
 * Remediation (Phase 6): the actions each environment allows, the webhooks they go to, the
 * approval policy and kill switch, and the recommendations people propose and approve.
 */
export const remediationApi = {
  actions: (token: string, orgId: string, projectId: string) =>
    apiData(actionsPath(orgId, projectId), z.array(remediationActionSchema), {
      accessToken: token,
    }),

  createAction: (
    token: string,
    orgId: string,
    projectId: string,
    body: CreateRemediationActionRequest,
  ) =>
    apiData(actionsPath(orgId, projectId), remediationActionSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  updateAction: (
    token: string,
    orgId: string,
    projectId: string,
    actionId: string,
    body: UpdateRemediationActionRequest,
  ) =>
    apiData(
      `${actionsPath(orgId, projectId)}/${encodeURIComponent(actionId)}`,
      remediationActionSchema,
      { method: 'PATCH', body, accessToken: token },
    ),

  removeAction: (token: string, orgId: string, projectId: string, actionId: string) =>
    apiRequest(`${actionsPath(orgId, projectId)}/${encodeURIComponent(actionId)}`, {
      method: 'DELETE',
      accessToken: token,
    }),

  webhooks: (token: string, orgId: string) =>
    apiData(webhooksPath(orgId), z.array(actionWebhookSchema), { accessToken: token }),

  /** The signing secret is in this answer only. */
  createWebhook: (token: string, orgId: string, body: CreateActionWebhookRequest) =>
    apiData(webhooksPath(orgId), createdActionWebhookSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  updateWebhook: (
    token: string,
    orgId: string,
    webhookId: string,
    body: UpdateActionWebhookRequest,
  ) =>
    apiData(`${webhooksPath(orgId)}/${encodeURIComponent(webhookId)}`, actionWebhookSchema, {
      method: 'PATCH',
      body,
      accessToken: token,
    }),

  removeWebhook: (token: string, orgId: string, webhookId: string) =>
    apiRequest(`${webhooksPath(orgId)}/${encodeURIComponent(webhookId)}`, {
      method: 'DELETE',
      accessToken: token,
    }),

  /** A new signing secret (the old one stops signing at once), shown this once. */
  rotateWebhookSecret: (token: string, orgId: string, webhookId: string) =>
    apiData(
      `${orgPath(orgId)}/integrations/${encodeURIComponent(webhookId)}/secrets/${SIGNING_SECRET}/rotate`,
      rotatedIntegrationSecretSchema,
      { method: 'POST', body: {}, accessToken: token },
    ),

  settings: (token: string, orgId: string) =>
    apiData(`${orgPath(orgId)}/automation/settings`, automationSettingsSchema, {
      accessToken: token,
    }),

  updateSettings: (token: string, orgId: string, body: UpdateAutomationSettingsRequest) =>
    apiData(`${orgPath(orgId)}/automation/settings`, automationSettingsSchema, {
      method: 'PATCH',
      body,
      accessToken: token,
    }),

  setKillSwitch: (token: string, orgId: string, body: SetKillSwitchRequest) =>
    apiData(`${orgPath(orgId)}/automation/kill-switch`, automationSettingsSchema, {
      method: 'PUT',
      body,
      accessToken: token,
    }),

  recommendations: (
    token: string,
    orgId: string,
    query: {
      active?: boolean;
      status?: RecommendationStatus;
      incidentId?: string;
      limit?: number;
      cursor?: string;
    },
  ) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) search.set(key, String(value));
    const text = search.toString();
    return apiData(
      `${orgPath(orgId)}/recommendations${text ? `?${text}` : ''}`,
      recommendationPageSchema,
      { accessToken: token },
    );
  },

  recommendation: (token: string, orgId: string, id: string) =>
    apiData(recommendationPath(orgId, id), recommendationDetailSchema, { accessToken: token }),

  /** The dry-run: what proposing this would do and what approving it takes. Saves nothing. */
  preview: (token: string, orgId: string, incidentId: string, body: CreateRecommendationRequest) =>
    apiData(
      `${orgPath(orgId)}/incidents/${encodeURIComponent(incidentId)}/recommendations/preview`,
      recommendationPreviewSchema,
      { method: 'POST', body, accessToken: token },
    ),

  propose: (token: string, orgId: string, incidentId: string, body: CreateRecommendationRequest) =>
    apiData(
      `${orgPath(orgId)}/incidents/${encodeURIComponent(incidentId)}/recommendations`,
      recommendationDetailSchema,
      { method: 'POST', body, accessToken: token },
    ),

  /**
   * Approves or rejects. `idempotencyKey` stays the same when the same vote is sent again (after
   * a network error): the API then answers as the first time, and counts one vote.
   */
  vote: (
    token: string,
    orgId: string,
    id: string,
    decision: 'approve' | 'reject',
    idempotencyKey: string,
    comment?: string,
  ) =>
    apiData(`${recommendationPath(orgId, id)}/${decision}`, recommendationDetailSchema, {
      method: 'POST',
      body: comment ? { comment } : {},
      headers: { 'Idempotency-Key': idempotencyKey },
      accessToken: token,
    }),

  cancel: (token: string, orgId: string, id: string, reason?: string) =>
    apiData(`${recommendationPath(orgId, id)}/cancel`, recommendationDetailSchema, {
      method: 'POST',
      body: reason ? { reason } : {},
      accessToken: token,
    }),

  automationRun: (token: string, orgId: string, runId: string) =>
    apiData(`${orgPath(orgId)}/automation-runs/${encodeURIComponent(runId)}`, automationRunSchema, {
      accessToken: token,
    }),
};
