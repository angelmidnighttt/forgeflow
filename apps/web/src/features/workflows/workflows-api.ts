import {
  workflowRunDetailSchema,
  workflowRunPageSchema,
  type WorkflowRunStatus,
} from '@forgeflow/contracts';
import { apiData, apiRequest } from '@/lib/api-client';

const runsPath = (orgId: string) =>
  `/api/v1/organizations/${encodeURIComponent(orgId)}/workflows/runs`;
const runPath = (orgId: string, runId: string) => `${runsPath(orgId)}/${encodeURIComponent(runId)}`;

/** The organization's workflow runs (owners and admins). */
export const workflowsApi = {
  list: (
    token: string,
    orgId: string,
    query: { status?: WorkflowRunStatus; workflow?: string; cursor?: string; limit?: number },
  ) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) search.set(key, String(value));
    const text = search.toString();
    return apiData(`${runsPath(orgId)}${text ? `?${text}` : ''}`, workflowRunPageSchema, {
      accessToken: token,
    });
  },

  get: (token: string, orgId: string, runId: string) =>
    apiData(runPath(orgId, runId), workflowRunDetailSchema, { accessToken: token }),

  cancel: (token: string, orgId: string, runId: string, reason?: string) =>
    apiRequest(`${runPath(orgId, runId)}/cancel`, {
      method: 'POST',
      body: reason ? { reason } : {},
      accessToken: token,
    }),

  retry: (token: string, orgId: string, runId: string) =>
    apiRequest(`${runPath(orgId, runId)}/retry`, { method: 'POST', accessToken: token }),

  signal: (token: string, orgId: string, runId: string, name: string, payload: unknown) =>
    apiRequest(`${runPath(orgId, runId)}/signals`, {
      method: 'POST',
      body: { name, payload },
      accessToken: token,
    }),
};
