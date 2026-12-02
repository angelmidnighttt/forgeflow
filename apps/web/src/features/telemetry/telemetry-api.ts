import {
  datasourceSchema,
  datasourceTestResultSchema,
  investigationSchema,
  queryTemplateSchema,
  type CreateDatasourceRequest,
  type CreateQueryTemplateRequest,
  type UpdateDatasourceRequest,
  type UpdateQueryTemplateRequest,
} from '@forgeflow/contracts';
import { z } from 'zod';
import { apiData, apiRequest } from '@/lib/api-client';

const orgPath = (orgId: string) => `/api/v1/organizations/${encodeURIComponent(orgId)}`;
const datasourcePath = (orgId: string, id: string) =>
  `${orgPath(orgId)}/telemetry/datasources/${encodeURIComponent(id)}`;
const templatesPath = (orgId: string, projectId: string) =>
  `${orgPath(orgId)}/projects/${encodeURIComponent(projectId)}/query-templates`;
const investigationsPath = (orgId: string, incidentId: string) =>
  `${orgPath(orgId)}/incidents/${encodeURIComponent(incidentId)}/investigations`;

/** Telemetry: datasources, a project's query templates, an incident's evidence. */
export const telemetryApi = {
  datasources: (token: string, orgId: string) =>
    apiData(`${orgPath(orgId)}/telemetry/datasources`, z.array(datasourceSchema), {
      accessToken: token,
    }),

  createDatasource: (token: string, orgId: string, body: CreateDatasourceRequest) =>
    apiData(`${orgPath(orgId)}/telemetry/datasources`, datasourceSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  updateDatasource: (token: string, orgId: string, id: string, body: UpdateDatasourceRequest) =>
    apiData(datasourcePath(orgId, id), datasourceSchema, {
      method: 'PATCH',
      body,
      accessToken: token,
    }),

  removeDatasource: (token: string, orgId: string, id: string) =>
    apiRequest(datasourcePath(orgId, id), { method: 'DELETE', accessToken: token }),

  testDatasource: (token: string, orgId: string, id: string) =>
    apiData(`${datasourcePath(orgId, id)}/test`, datasourceTestResultSchema, {
      method: 'POST',
      accessToken: token,
    }),

  templates: (token: string, orgId: string, projectId: string) =>
    apiData(templatesPath(orgId, projectId), z.array(queryTemplateSchema), {
      accessToken: token,
    }),

  createTemplate: (
    token: string,
    orgId: string,
    projectId: string,
    body: CreateQueryTemplateRequest,
  ) =>
    apiData(templatesPath(orgId, projectId), queryTemplateSchema, {
      method: 'POST',
      body,
      accessToken: token,
    }),

  updateTemplate: (
    token: string,
    orgId: string,
    projectId: string,
    id: string,
    body: UpdateQueryTemplateRequest,
  ) =>
    apiData(`${templatesPath(orgId, projectId)}/${encodeURIComponent(id)}`, queryTemplateSchema, {
      method: 'PATCH',
      body,
      accessToken: token,
    }),

  removeTemplate: (token: string, orgId: string, projectId: string, id: string) =>
    apiRequest(`${templatesPath(orgId, projectId)}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      accessToken: token,
    }),

  latestInvestigation: (token: string, orgId: string, incidentId: string) =>
    apiData(`${investigationsPath(orgId, incidentId)}/latest`, investigationSchema.nullable(), {
      accessToken: token,
    }),

  investigate: (token: string, orgId: string, incidentId: string) =>
    apiData(investigationsPath(orgId, incidentId), investigationSchema, {
      method: 'POST',
      accessToken: token,
    }),
};
