import { z } from 'zod';

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const severitySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof severitySchema>;

export const INCIDENT_STATUSES = ['open', 'investigating', 'mitigating', 'resolved'] as const;
export const incidentStatusSchema = z.enum(INCIDENT_STATUSES);
export type IncidentStatus = z.infer<typeof incidentStatusSchema>;

export const ALERT_STATUSES = ['firing', 'resolved'] as const;
export const alertStatusSchema = z.enum(ALERT_STATUSES);
export type AlertStatus = z.infer<typeof alertStatusSchema>;

/** Which status may follow which (resolved is final: a new firing opens a new incident). */
export const INCIDENT_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  open: ['investigating', 'mitigating', 'resolved'],
  investigating: ['mitigating', 'resolved'],
  mitigating: ['investigating', 'resolved'],
  resolved: [],
};

export function canTransition(from: IncidentStatus, to: IncidentStatus): boolean {
  return INCIDENT_TRANSITIONS[from].includes(to);
}

/** critical > high > medium > low. */
export function severityRank(severity: Severity): number {
  return SEVERITIES.length - SEVERITIES.indexOf(severity);
}

const labelName = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,99}$/, 'must be a label name');
const labelMap = z.record(z.string().max(200), z.string().max(2000));
const ref = z.object({ id: z.uuid(), name: z.string() });
const person = z.object({ id: z.uuid(), name: z.string().nullable(), email: z.string() });
const cursorSchema = z.string().min(1).max(200).optional();

// ------------------------------------------------------------------------------- incoming alerts

/**
 * POST /api/v1/webhooks/alertmanager/:integrationId: Alertmanager's webhook payload (version 4),
 * with Authorization: Bearer <the integration's token>. Unknown fields are ignored.
 */
export const alertmanagerPayloadSchema = z.object({
  version: z.string().optional(),
  groupKey: z.string().max(4000).default(''),
  status: alertStatusSchema,
  receiver: z.string().optional(),
  externalURL: z.string().optional(),
  alerts: z
    .array(
      z.object({
        status: alertStatusSchema,
        labels: labelMap,
        annotations: labelMap.default({}),
        startsAt: z.iso.datetime({ offset: true }),
        endsAt: z.string().optional(),
        generatorURL: z.string().max(4000).optional(),
        fingerprint: z.string().max(200).optional(),
      }),
    )
    .min(1)
    .max(1000),
});
export type AlertmanagerPayload = z.infer<typeof alertmanagerPayloadSchema>;

/**
 * POST /api/v1/webhooks/alerts/:integrationId: the plain alert webhook, for sources other than
 * Alertmanager (Grafana alerting, a script…). The same alert (name + labels, or `fingerprint`)
 * sent again updates it; `status: "resolved"` ends it.
 */
export const genericAlertPayloadSchema = z.object({
  alerts: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        status: alertStatusSchema.default('firing'),
        severity: severitySchema.optional(),
        labels: labelMap.default({}),
        summary: z.string().max(2000).optional(),
        description: z.string().max(10000).optional(),
        startsAt: z.iso.datetime({ offset: true }).optional(),
        endsAt: z.iso.datetime({ offset: true }).optional(),
        fingerprint: z.string().max(200).optional(),
        url: z.httpUrl().max(4000).optional(),
      }),
    )
    .min(1)
    .max(1000),
});
export type GenericAlertPayload = z.infer<typeof genericAlertPayloadSchema>;

export const ALERT_INTEGRATION_KINDS = ['alertmanager', 'webhook'] as const;

/** POST /api/v1/organizations/:orgId/alerting/integrations */
export const createAlertIntegrationRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  kind: z.enum(ALERT_INTEGRATION_KINDS),
});
export type CreateAlertIntegrationRequest = z.infer<typeof createAlertIntegrationRequestSchema>;

/** Its answer: the token is shown this once (rotate it from the integration to get a new one). */
export const createdAlertIntegrationSchema = z.object({
  integrationId: z.uuid(),
  kind: z.enum(ALERT_INTEGRATION_KINDS),
  name: z.string(),
  webhookUrl: z.string(),
  token: z.string(),
});
export type CreatedAlertIntegration = z.infer<typeof createdAlertIntegrationSchema>;

/**
 * GET …/alerting/integrations: the alert sources, with where they post and when they last did.
 * Rotate the token with POST …/integrations/:integrationId/secrets/token/rotate.
 */
export const alertIntegrationSchema = z.object({
  id: z.uuid(),
  kind: z.enum(ALERT_INTEGRATION_KINDS),
  name: z.string(),
  status: z.string(),
  webhookUrl: z.string(),
  lastReceivedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type AlertIntegration = z.infer<typeof alertIntegrationSchema>;

export const alertSchema = z.object({
  id: z.uuid(),
  integrationId: z.uuid(),
  fingerprint: z.string(),
  name: z.string(),
  status: alertStatusSchema,
  severity: severitySchema,
  labels: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.string()),
  sourceUrl: z.string().nullable(),
  project: ref.nullable(),
  environment: ref.nullable(),
  incidentId: z.uuid().nullable(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullable(),
  lastReceivedAt: z.iso.datetime(),
});
export type Alert = z.infer<typeof alertSchema>;

/** GET /api/v1/organizations/:orgId/alerts: newest first; `mapped=false` lists what no rule caught. */
export const alertQuerySchema = z.object({
  mapped: z.enum(['true', 'false']).optional(),
  status: alertStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: cursorSchema,
});
export type AlertQuery = z.infer<typeof alertQuerySchema>;
export const alertPageSchema = z.object({
  alerts: z.array(alertSchema),
  nextCursor: z.string().nullable(),
});
export type AlertPage = z.infer<typeof alertPageSchema>;

// ------------------------------------------------------------------------------------ alert rules

export const alertRuleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  matchers: z.record(z.string(), z.string()),
  project: ref,
  environment: ref.nullable(),
  position: z.number().int(),
  createdAt: z.iso.datetime(),
});
export type AlertRule = z.infer<typeof alertRuleSchema>;

const matchersSchema = z
  .record(labelName, z.string().min(1).max(200))
  .refine((m) => Object.keys(m).length >= 1 && Object.keys(m).length <= 10, {
    message: 'Give 1 to 10 labels.',
  });

// The fields without their defaults: zod applies a default inside .partial() too, which would
// make a PATCH reset every field it does not name.
const alertRuleFields = {
  name: z.string().trim().min(1).max(100),
  matchers: matchersSchema,
  projectId: z.uuid(),
  environmentId: z.uuid().nullable(),
};

/** POST /api/v1/organizations/:orgId/alerting/rules: appended after the other rules. */
export const createAlertRuleRequestSchema = z.object({
  ...alertRuleFields,
  environmentId: alertRuleFields.environmentId.default(null),
});
export type CreateAlertRuleRequest = z.infer<typeof createAlertRuleRequestSchema>;

/** PATCH …/alerting/rules/:ruleId: only the fields given change. */
export const updateAlertRuleRequestSchema = z
  .object({ ...alertRuleFields, position: z.number().int().min(0) })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Change at least one field.' });
export type UpdateAlertRuleRequest = z.infer<typeof updateAlertRuleRequestSchema>;

// -------------------------------------------------------------------------------------- incidents

export const incidentSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  description: z.string().nullable(),
  status: incidentStatusSchema,
  severity: severitySchema,
  source: z.enum(['alert', 'manual']),
  project: ref,
  environment: ref.nullable(),
  startedAt: z.iso.datetime(),
  acknowledgedAt: z.iso.datetime().nullable(),
  acknowledgedBy: person.nullable(),
  assignee: person.nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  resolvedBy: person.nullable(),
  /** Firing and resolved alerts of the incident. */
  alerts: z.object({ firing: z.number().int(), resolved: z.number().int() }),
  version: z.number().int(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Incident = z.infer<typeof incidentSchema>;

/** One entry of an incident's timeline; actor null means ForgeFlow itself. */
export const incidentEventSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  actor: person.nullable(),
  data: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export type IncidentEvent = z.infer<typeof incidentEventSchema>;

export const notificationDeliverySchema = z.object({
  id: z.uuid(),
  event: z.string(),
  recipient: person,
  status: z.enum(['pending', 'sent', 'suppressed']),
  reason: z.string().nullable(),
  sentAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type NotificationDelivery = z.infer<typeof notificationDeliverySchema>;

/** GET …/incidents/:incidentId */
export const incidentDetailSchema = incidentSchema.extend({
  alertList: z.array(alertSchema),
  timeline: z.array(incidentEventSchema),
  notifications: z.array(notificationDeliverySchema),
});
export type IncidentDetail = z.infer<typeof incidentDetailSchema>;

/** GET /api/v1/organizations/:orgId/incidents: newest first. `active=true`: not resolved. */
export const incidentQuerySchema = z.object({
  status: incidentStatusSchema.optional(),
  active: z.enum(['true', 'false']).optional(),
  severity: severitySchema.optional(),
  projectId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: cursorSchema,
});
export type IncidentQuery = z.infer<typeof incidentQuerySchema>;
export const incidentPageSchema = z.object({
  incidents: z.array(incidentSchema),
  nextCursor: z.string().nullable(),
});
export type IncidentPage = z.infer<typeof incidentPageSchema>;

/** POST …/incidents: an incident opened by hand. */
export const createIncidentRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(10000).optional(),
  severity: severitySchema,
  projectId: z.uuid(),
  environmentId: z.uuid().nullable().default(null),
});
export type CreateIncidentRequest = z.infer<typeof createIncidentRequestSchema>;

/**
 * PATCH …/incidents/:incidentId, with the `version` it was read at. Moving to investigating
 * acknowledges it. Resolving while alerts still fire needs `confirm: true`.
 */
export const updateIncidentRequestSchema = z
  .object({
    version: z.number().int().min(1),
    status: incidentStatusSchema.optional(),
    severity: severitySchema.optional(),
    assigneeId: z.uuid().nullable().optional(),
    confirm: z.boolean().optional(),
  })
  .refine((b) => b.status !== undefined || b.severity !== undefined || b.assigneeId !== undefined, {
    message: 'Change the status, the severity or the assignee.',
  });
export type UpdateIncidentRequest = z.infer<typeof updateIncidentRequestSchema>;

/** POST …/incidents/:incidentId/notes */
export const addIncidentNoteRequestSchema = z.object({ body: z.string().trim().min(1).max(5000) });
export type AddIncidentNoteRequest = z.infer<typeof addIncidentNoteRequestSchema>;

// ----------------------------------------------------------------------------- email notifications

export const NOTIFICATION_EVENTS = ['incident.opened', 'incident.resolved'] as const;

export const notificationRuleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  project: ref.nullable(),
  environment: ref.nullable(),
  minSeverity: severitySchema,
  recipients: z.array(person),
  enabled: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type NotificationRule = z.infer<typeof notificationRuleSchema>;

const notificationRuleFields = {
  name: z.string().trim().min(1).max(100),
  /** Null: every project. */
  projectId: z.uuid().nullable(),
  /** Null: every environment (of the project). */
  environmentId: z.uuid().nullable(),
  minSeverity: severitySchema,
  recipientUserIds: z.array(z.uuid()).min(1).max(50),
  enabled: z.boolean(),
};

/** POST /api/v1/organizations/:orgId/alerting/notification-rules */
export const createNotificationRuleRequestSchema = z.object({
  ...notificationRuleFields,
  projectId: notificationRuleFields.projectId.default(null),
  environmentId: notificationRuleFields.environmentId.default(null),
  minSeverity: notificationRuleFields.minSeverity.default('high'),
  enabled: notificationRuleFields.enabled.default(true),
});
export type CreateNotificationRuleRequest = z.infer<typeof createNotificationRuleRequestSchema>;

/** PATCH …/alerting/notification-rules/:ruleId: only the fields given change. */
export const updateNotificationRuleRequestSchema = z
  .object(notificationRuleFields)
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Change at least one field.' });
export type UpdateNotificationRuleRequest = z.infer<typeof updateNotificationRuleRequestSchema>;

// ------------------------------------------------------------------------------------- live stream

/**
 * GET /api/v1/organizations/:orgId/stream (text/event-stream, Authorization header, so read it
 * with fetch, not EventSource): `event: incident` with this as data when an incident is opened
 * or changes. The stream ends when the access token expires; connect again with a fresh one.
 */
export const streamIncidentEventSchema = z.object({
  incidentId: z.uuid(),
  change: z.enum(['created', 'updated']),
});
export type StreamIncidentEvent = z.infer<typeof streamIncidentEventSchema>;
