import type { EmailContent } from '../types/mail.types.js';
import { renderEmailLayout } from './email-layout.template.js';

export interface IncidentNotificationInput {
  event: 'incident.opened' | 'incident.resolved' | 'remediation.failed';
  /** For remediation.failed: what was tried and why it failed. */
  remediation?: { title: string; reason: string | null } | null;
  organizationName: string;
  title: string;
  severity: string;
  projectName: string;
  environmentName: string | null;
  startedAt: Date;
  resolvedAt: Date | null;
  /** The incident's page in the web app. */
  url: string;
}

function minutesBetween(from: Date, to: Date): string {
  const minutes = Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

/** The email sent to a notification rule's recipients when an incident opens or is resolved. */
export function incidentNotificationTemplate(input: IncidentNotificationInput): EmailContent {
  const where = input.environmentName
    ? `${input.projectName} / ${input.environmentName}`
    : input.projectName;
  const severity = input.severity.toUpperCase();
  if (input.event === 'remediation.failed') {
    const what = input.remediation?.title ?? 'A remediation';
    return {
      subject: `[Remediation failed] ${input.title} (${where})`,
      ...renderEmailLayout({
        heading: `Remediation failed: ${input.title}`,
        paragraphs: [
          `${what} did not bring ${where} (${input.organizationName}) back: the ${severity} incident stays open and needs a person.`,
          ...(input.remediation?.reason ? [`Why: ${input.remediation.reason}`] : []),
        ],
        action: { label: 'Open the incident', url: input.url },
        footnote:
          'You receive this because a notification rule of the organization names you, or you proposed or approved this remediation.',
      }),
    };
  }
  if (input.event === 'incident.resolved') {
    const duration = input.resolvedAt ? minutesBetween(input.startedAt, input.resolvedAt) : null;
    return {
      subject: `[Resolved] ${input.title} (${where})`,
      ...renderEmailLayout({
        heading: `Resolved: ${input.title}`,
        paragraphs: [
          `The ${severity} incident in ${where} (${input.organizationName}) was resolved${duration ? ` after ${duration}` : ''}.`,
        ],
        action: { label: 'Open the incident', url: input.url },
        footnote: 'You receive this because a notification rule of the organization names you.',
      }),
    };
  }
  return {
    subject: `[${severity}] ${input.title} (${where})`,
    ...renderEmailLayout({
      heading: input.title,
      paragraphs: [
        `A ${severity} incident opened in ${where} (${input.organizationName}) at ${input.startedAt.toISOString().replace('T', ' ').slice(0, 16)} UTC.`,
        'Open it to see its alerts, the recent deployments and who is on it.',
      ],
      action: { label: 'Open the incident', url: input.url },
      footnote: 'You receive this because a notification rule of the organization names you.',
    }),
  };
}
