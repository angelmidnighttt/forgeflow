import { createHash } from 'node:crypto';
import type {
  Alert,
  AlertmanagerPayload,
  GenericAlertPayload,
  Severity,
} from '@forgeflow/contracts';
import type { AlertRow } from '@forgeflow/database';
import type { NormalizedAlert } from '../types/alerting.types.js';

const SEVERITY_WORDS: Record<string, Severity> = {
  critical: 'critical',
  crit: 'critical',
  fatal: 'critical',
  emergency: 'critical',
  page: 'high',
  high: 'high',
  error: 'high',
  major: 'high',
  warning: 'medium',
  warn: 'medium',
  medium: 'medium',
  minor: 'medium',
  low: 'low',
  info: 'low',
  informational: 'low',
  none: 'low',
};

/** The `severity` (or `priority`) label as one of ForgeFlow's severities; medium when absent. */
export function severityOf(labels: Record<string, string>): Severity {
  const word = (labels.severity ?? labels.priority ?? '').trim().toLowerCase();
  return SEVERITY_WORDS[word] ?? 'medium';
}

/** A stable id for an alert that came without one: its name and labels, in key order. */
export function fingerprintOf(name: string, labels: Record<string, string>): string {
  const canonical = JSON.stringify([
    name,
    Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** Alertmanager writes 0001-01-01T00:00:00Z as the end of an alert that has not ended. */
function endOf(value: string | undefined): Date | null {
  if (!value || value.startsWith('0001-')) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function normalizeAlertmanager(payload: AlertmanagerPayload): NormalizedAlert[] {
  return payload.alerts.map((alert) => {
    const name = alert.labels.alertname ?? 'alert';
    return {
      fingerprint: alert.fingerprint ?? fingerprintOf(name, alert.labels),
      name,
      status: alert.status,
      severity: severityOf(alert.labels),
      labels: alert.labels,
      annotations: alert.annotations,
      sourceUrl: alert.generatorURL || null,
      startsAt: new Date(alert.startsAt),
      endsAt: alert.status === 'resolved' ? (endOf(alert.endsAt) ?? new Date()) : null,
    };
  });
}

export function normalizeGeneric(payload: GenericAlertPayload, now: Date): NormalizedAlert[] {
  return payload.alerts.map((alert) => {
    const labels = { alertname: alert.name, ...alert.labels };
    const annotations: Record<string, string> = {};
    if (alert.summary) annotations.summary = alert.summary;
    if (alert.description) annotations.description = alert.description;
    return {
      fingerprint: alert.fingerprint ?? fingerprintOf(alert.name, alert.labels),
      name: alert.name,
      status: alert.status,
      severity: alert.severity ?? severityOf(labels),
      labels,
      annotations,
      sourceUrl: alert.url ?? null,
      // Without startsAt, the alert continues the firing already recorded (the processing
      // looks it up), and a resolved one ends it.
      startsAt: alert.startsAt ? new Date(alert.startsAt) : null,
      endsAt: alert.status === 'resolved' ? (alert.endsAt ? new Date(alert.endsAt) : now) : null,
    };
  });
}

/**
 * The delivery's identity for deduplication: the same notification sent again (Alertmanager's
 * repeat, a retry) has the same one, but any change of status or a new firing does not.
 */
export function deliveryIdOf(integrationId: string, alerts: NormalizedAlert[]): string {
  const parts = alerts
    .map(
      (a) =>
        `${a.fingerprint}|${a.startsAt?.toISOString() ?? ''}|${a.status}|${a.endsAt?.toISOString() ?? ''}`,
    )
    .sort();
  return createHash('sha256')
    .update([integrationId, ...parts].join('\n'))
    .digest('hex');
}

/** The first rule (by position) whose every matcher equals the alert's label. */
export function matchRule<R extends { matchers: Record<string, string> }>(
  rules: readonly R[],
  labels: Record<string, string>,
): R | undefined {
  return rules.find((rule) =>
    Object.entries(rule.matchers).every(([key, value]) => labels[key] === value),
  );
}

/** The environment name an alert names, if any. */
export function environmentLabelOf(labels: Record<string, string>): string | undefined {
  return labels.environment ?? labels.env ?? labels.namespace;
}

/** At most one active incident per project, environment and alert name. */
export function dedupKeyOf(
  projectId: string,
  environmentId: string | null,
  alertName: string,
): string {
  return `${projectId}:${environmentId ?? '-'}:${alertName}`;
}

/** A readable title for an incident opened by an alert. */
export function incidentTitleOf(alert: NormalizedAlert): string {
  const summary = alert.annotations.summary ?? alert.annotations.title;
  return (summary?.trim() || alert.name).slice(0, 200);
}

/** The API view of an alert row, with the names of its project and environment. */
export function toAlert(
  row: AlertRow,
  projectName: string | null,
  environmentName: string | null,
): Alert {
  return {
    id: row.id,
    integrationId: row.integrationId,
    fingerprint: row.fingerprint,
    name: row.name,
    status: row.status,
    severity: row.severity,
    labels: row.labels,
    annotations: row.annotations,
    sourceUrl: row.sourceUrl,
    project: row.projectId ? { id: row.projectId, name: projectName ?? '' } : null,
    environment: row.environmentId ? { id: row.environmentId, name: environmentName ?? '' } : null,
    incidentId: row.incidentId,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt?.toISOString() ?? null,
    lastReceivedAt: row.lastReceivedAt.toISOString(),
  };
}
