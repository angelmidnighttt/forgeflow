import {
  alertIntegrationSchema,
  alertPageSchema,
  alertRuleSchema,
  createdAlertIntegrationSchema,
  incidentDetailSchema,
  incidentEventSchema,
  incidentPageSchema,
  incidentSchema,
  notificationRuleSchema,
  rotatedIntegrationSecretSchema,
  type CreateAlertIntegrationRequest,
  type CreateAlertRuleRequest,
  type CreateIncidentRequest,
  type CreateNotificationRuleRequest,
  type UpdateAlertRuleRequest,
  type UpdateIncidentRequest,
  type UpdateNotificationRuleRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { apiData, apiRequest } from '@/lib/api-client';

const orgPath = (orgId: string) => `/api/v1/organizations/${encodeURIComponent(orgId)}`;
const incidentPath = (orgId: string, id: string) =>
  `${orgPath(orgId)}/incidents/${encodeURIComponent(id)}`;

function query(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** Incidents of an organization. Errors are ApiError / NetworkError. */
export const incidentsApi = {
  list: (
    token: string,
    orgId: string,
    params: { active?: string; severity?: string; projectId?: string; cursor?: string } = {},
  ) =>
    apiData(`${orgPath(orgId)}/incidents${query(params)}`, incidentPageSchema, {
      accessToken: token,
    }),

  get: (token: string, orgId: string, id: string) =>
    apiData(incidentPath(orgId, id), incidentDetailSchema, { accessToken: token }),

  create: (token: string, orgId: string, body: CreateIncidentRequest) =>
    apiData(`${orgPath(orgId)}/incidents`, incidentSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  /** Against the `version` read; VERSION_CONFLICT when someone changed it meanwhile. */
  update: (token: string, orgId: string, id: string, body: UpdateIncidentRequest) =>
    apiData(incidentPath(orgId, id), incidentSchema, {
      method: 'PATCH',
      body,
      accessToken: token,
    }),

  addNote: (token: string, orgId: string, id: string, body: string) =>
    apiData(`${incidentPath(orgId, id)}/notes`, incidentEventSchema, {
      method: 'POST',
      body: { body },
      accessToken: token,
    }),
};

/** Alert sources, label rules, notification rules and received alerts. */
export const alertingApi = {
  integrations: (token: string, orgId: string) =>
    apiData(`${orgPath(orgId)}/alerting/integrations`, z.array(alertIntegrationSchema), {
      accessToken: token,
    }),

  /** The answer holds the token, shown this once. */
  createIntegration: (token: string, orgId: string, body: CreateAlertIntegrationRequest) =>
    apiData(`${orgPath(orgId)}/alerting/integrations`, createdAlertIntegrationSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  /** A new token (the old one stops working at once), shown this once. */
  rotateToken: (token: string, orgId: string, integrationId: string) =>
    apiData(
      `${orgPath(orgId)}/integrations/${encodeURIComponent(integrationId)}/secrets/token/rotate`,
      rotatedIntegrationSecretSchema,
      { method: 'POST', body: {}, accessToken: token },
    ),

  rules: (token: string, orgId: string) =>
    apiData(`${orgPath(orgId)}/alerting/rules`, z.array(alertRuleSchema), { accessToken: token }),

  createRule: (token: string, orgId: string, body: CreateAlertRuleRequest) =>
    apiData(`${orgPath(orgId)}/alerting/rules`, alertRuleSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  updateRule: (token: string, orgId: string, ruleId: string, body: UpdateAlertRuleRequest) =>
    apiData(`${orgPath(orgId)}/alerting/rules/${encodeURIComponent(ruleId)}`, alertRuleSchema, {
      method: 'PATCH',
      body,
      accessToken: token,
    }),

  removeRule: (token: string, orgId: string, ruleId: string) =>
    apiRequest(`${orgPath(orgId)}/alerting/rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE',
      accessToken: token,
    }),

  notificationRules: (token: string, orgId: string) =>
    apiData(`${orgPath(orgId)}/alerting/notification-rules`, z.array(notificationRuleSchema), {
      accessToken: token,
    }),

  createNotificationRule: (token: string, orgId: string, body: CreateNotificationRuleRequest) =>
    apiData(`${orgPath(orgId)}/alerting/notification-rules`, notificationRuleSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  updateNotificationRule: (
    token: string,
    orgId: string,
    ruleId: string,
    body: UpdateNotificationRuleRequest,
  ) =>
    apiData(
      `${orgPath(orgId)}/alerting/notification-rules/${encodeURIComponent(ruleId)}`,
      notificationRuleSchema,
      { method: 'PATCH', body, accessToken: token },
    ),

  removeNotificationRule: (token: string, orgId: string, ruleId: string) =>
    apiRequest(`${orgPath(orgId)}/alerting/notification-rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE',
      accessToken: token,
    }),

  alerts: (token: string, orgId: string, params: { mapped?: string; cursor?: string } = {}) =>
    apiData(`${orgPath(orgId)}/alerts${query(params)}`, alertPageSchema, { accessToken: token }),
};
