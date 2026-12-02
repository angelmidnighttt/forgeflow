import { z } from 'zod';

/** The telemetry backends an organization connects (integrations of these kinds). */
export const DATASOURCE_KINDS = ['prometheus', 'loki', 'tempo'] as const;
export const datasourceKindSchema = z.enum(DATASOURCE_KINDS);
export type DatasourceKind = z.infer<typeof datasourceKindSchema>;

export const DATASOURCE_AUTHS = ['none', 'basic', 'bearer'] as const;
export const datasourceAuthSchema = z.enum(DATASOURCE_AUTHS);
export type DatasourceAuth = z.infer<typeof datasourceAuthSchema>;

/** Which datasource kind a template's kind needs. */
export const DATASOURCE_FOR_TEMPLATE = {
  metric: 'prometheus',
  log: 'loki',
  trace: 'tempo',
} as const;

const ref = z.object({ id: z.uuid(), name: z.string() });
const person = z.object({ id: z.uuid(), name: z.string().nullable(), email: z.string() });
const secretValue = z.string().min(1).max(4096);

/** http(s) only, no credentials in the URL (they go in the auth fields), no fragment. */
export const datasourceUrlSchema = z
  .url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' })
  .max(2000)
  .refine((value) => {
    const url = new URL(value);
    return url.username === '' && url.password === '' && url.hash === '';
  }, 'put the credentials in the authentication fields, not in the URL');

// ------------------------------------------------------------------------------------ datasources

export const datasourceSchema = z.object({
  id: z.uuid(),
  kind: datasourceKindSchema,
  name: z.string(),
  url: z.string(),
  auth: datasourceAuthSchema,
  /** Basic auth's user name. */
  username: z.string().nullable(),
  /** Whether a password / token is stored (never returned). */
  hasSecret: z.boolean(),
  /**
   * Tempo only: where to open a trace, with {traceId} in it (a Grafana Explore link…). Without
   * it ForgeFlow shows the spans it stored.
   */
  traceUrlTemplate: z.string().nullable(),
  status: z.enum(['active', 'disabled']),
  createdAt: z.iso.datetime(),
});
export type Datasource = z.infer<typeof datasourceSchema>;

const traceUrlTemplate = z
  .url({ protocol: /^https?$/ })
  .max(2000)
  .refine((value) => value.includes('{traceId}'), 'must contain {traceId}');

/** POST /api/v1/organizations/:orgId/telemetry/datasources */
export const createDatasourceRequestSchema = z
  .object({
    kind: datasourceKindSchema,
    name: z.string().trim().min(1).max(100),
    url: datasourceUrlSchema,
    auth: datasourceAuthSchema.default('none'),
    username: z.string().trim().min(1).max(200).optional(),
    /** Basic auth's password. */
    password: secretValue.optional(),
    /** Bearer token. */
    token: secretValue.optional(),
    traceUrlTemplate: traceUrlTemplate.nullable().default(null),
  })
  .superRefine((body, ctx) => {
    if (body.auth === 'basic' && (!body.username || !body.password)) {
      ctx.addIssue({
        code: 'custom',
        path: ['password'],
        message: 'basic needs username and password',
      });
    }
    if (body.auth === 'bearer' && !body.token) {
      ctx.addIssue({ code: 'custom', path: ['token'], message: 'bearer needs a token' });
    }
  });
export type CreateDatasourceRequest = z.infer<typeof createDatasourceRequestSchema>;

/**
 * PATCH …/telemetry/datasources/:datasourceId: only the fields given change. A new password or
 * token replaces the stored one (a new secret version); changing `auth` needs its credential.
 */
export const updateDatasourceRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    url: datasourceUrlSchema,
    auth: datasourceAuthSchema,
    username: z.string().trim().min(1).max(200),
    password: secretValue,
    token: secretValue,
    traceUrlTemplate: traceUrlTemplate.nullable(),
    status: z.enum(['active', 'disabled']),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Change at least one field.' });
export type UpdateDatasourceRequest = z.infer<typeof updateDatasourceRequestSchema>;

/** Why a request to a datasource gave nothing to use. */
export const TELEMETRY_FAILURES = [
  /** The URL is not a public address (ForgeFlow never connects inside a network). */
  'blocked_address',
  'unreachable',
  'timeout',
  /** It answered an error status (the message says which, and why). */
  'http_status',
  /** ForgeFlow follows no redirect. */
  'redirect',
  'too_large',
  /** Not the API's answer. */
  'bad_response',
  /** It failed several times in a row: left alone for a while. */
  'circuit_open',
] as const;
export type TelemetryFailure = (typeof TELEMETRY_FAILURES)[number];

/** POST …/telemetry/datasources/:datasourceId/test */
export const datasourceTestResultSchema = z.object({
  ok: z.boolean(),
  /** What answered, or why it failed (no secret in it; the backend's words, in English). */
  message: z.string(),
  /** Why it failed, for a message in the reader's language; null when it worked. */
  reason: z.enum(TELEMETRY_FAILURES).nullable(),
  latencyMs: z.number().int().nullable(),
});
export type DatasourceTestResult = z.infer<typeof datasourceTestResultSchema>;

// -------------------------------------------------------------------------------- query templates

export const TEMPLATE_KINDS = ['metric', 'log', 'trace'] as const;
export const templateKindSchema = z.enum(TEMPLATE_KINDS);
export type TemplateKind = z.infer<typeof templateKindSchema>;

/**
 * Placeholders a template may use, filled from the incident (values escaped for a double-quoted
 * string): {{project}}, {{environment}}, {{alertname}}, {{label.<name>}} (a label of the
 * incident's first alert).
 */
export const TEMPLATE_PLACEHOLDER =
  /\{\{\s*(project|environment|alertname|label\.[a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

export const queryTemplateSchema = z.object({
  id: z.uuid(),
  kind: templateKindSchema,
  name: z.string(),
  query: z.string(),
  datasource: ref.extend({ kind: datasourceKindSchema }),
  position: z.number().int(),
  createdAt: z.iso.datetime(),
});
export type QueryTemplate = z.infer<typeof queryTemplateSchema>;

/** POST /api/v1/organizations/:orgId/projects/:projectId/query-templates */
export const createQueryTemplateRequestSchema = z.object({
  kind: templateKindSchema,
  name: z.string().trim().min(1).max(100),
  query: z.string().trim().min(1).max(4000),
  datasourceId: z.uuid(),
});
export type CreateQueryTemplateRequest = z.infer<typeof createQueryTemplateRequestSchema>;

/** PATCH …/query-templates/:templateId */
export const updateQueryTemplateRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    query: z.string().trim().min(1).max(4000),
    datasourceId: z.uuid(),
    position: z.number().int().min(0),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Change at least one field.' });
export type UpdateQueryTemplateRequest = z.infer<typeof updateQueryTemplateRequestSchema>;

// ---------------------------------------------------------------------------- evidence (results)

export const EVIDENCE_STATUSES = ['ok', 'truncated', 'empty', 'error'] as const;

const evidenceBase = z.object({
  id: z.uuid(),
  status: z.enum(EVIDENCE_STATUSES),
  title: z.string(),
  /** The query as run, placeholders filled. */
  query: z.string().nullable(),
  datasource: ref.nullable(),
  /** What was cut at a limit, or why it failed. */
  note: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

export const metricDataSchema = z.object({
  stepSeconds: z.number().int(),
  series: z.array(
    z.object({
      labels: z.record(z.string(), z.string()),
      /** [unix seconds, value]; null where Prometheus had no sample or a non-number. */
      points: z.array(z.tuple([z.number(), z.number().nullable()])),
    }),
  ),
});
export type MetricData = z.infer<typeof metricDataSchema>;

export const logDataSchema = z.object({
  lines: z.array(
    z.object({
      at: z.iso.datetime(),
      /** Secrets redacted, cut at the line limit. */
      line: z.string(),
      labels: z.record(z.string(), z.string()),
    }),
  ),
});
export type LogData = z.infer<typeof logDataSchema>;

export const traceSpanSchema = z.object({
  name: z.string(),
  service: z.string(),
  /** From the start of the trace. */
  offsetMs: z.number(),
  durationMs: z.number(),
  error: z.boolean(),
  depth: z.number().int(),
});
export const traceDataSchema = z.object({
  traces: z.array(
    z.object({
      traceId: z.string(),
      rootService: z.string(),
      rootName: z.string(),
      at: z.iso.datetime(),
      durationMs: z.number(),
      /** The first spans (by start), for the few traces shown in detail. */
      spans: z.array(traceSpanSchema).nullable(),
      /** The datasource's trace URL template filled in, if it has one. */
      url: z.string().nullable(),
    }),
  ),
});
export type TraceData = z.infer<typeof traceDataSchema>;

export const deploymentDataSchema = z.object({
  deployments: z.array(
    z.object({
      id: z.uuid(),
      version: z.string().nullable(),
      sha: z.string().nullable(),
      environment: z.string().nullable(),
      status: z.string(),
      at: z.iso.datetime(),
      url: z.string().nullable(),
    }),
  ),
});
export type DeploymentData = z.infer<typeof deploymentDataSchema>;

export const evidenceSchema = z.discriminatedUnion('kind', [
  evidenceBase.extend({ kind: z.literal('metric'), data: metricDataSchema.nullable() }),
  evidenceBase.extend({ kind: z.literal('log'), data: logDataSchema.nullable() }),
  evidenceBase.extend({ kind: z.literal('trace'), data: traceDataSchema.nullable() }),
  evidenceBase.extend({ kind: z.literal('deployment'), data: deploymentDataSchema.nullable() }),
]);
export type Evidence = z.infer<typeof evidenceSchema>;

// ---------------------------------------------------------------------------------- investigations

export const investigationSchema = z.object({
  id: z.uuid(),
  incidentId: z.uuid(),
  status: z.enum(['pending', 'running', 'done', 'failed']),
  trigger: z.enum(['incident_opened', 'manual']),
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  requestedBy: person.nullable(),
  error: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  evidence: z.array(evidenceSchema),
});
export type Investigation = z.infer<typeof investigationSchema>;
