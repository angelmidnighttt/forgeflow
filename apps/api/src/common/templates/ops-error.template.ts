import type { EmailContent } from '../types/mail.types.js';
import type { ErrorContext } from '../types/ops.types.js';
import { renderEmailLayout } from './email-layout.template.js';

export interface OpsErrorInput {
  error: Error;
  context: ErrorContext;
  /** The server's host (from APP_ORIGIN) and the version it runs. */
  host: string;
  version: string;
  at: Date;
  /** Occurrences held back since the last email about this error. */
  repeats: number;
}

/** Stack lines shown; the log line of the error has all of them. */
const STACK_LINES = 15;

/** What failed, in a few words: "500 GET /api/v1/…", "job alerts.received given up"… */
function whereOf(context: ErrorContext): string {
  switch (context.kind) {
    case 'http':
      return `500 ${context.method ?? '?'} ${context.route ?? '?'}`;
    case 'outbox':
      return `job ${context.topic ?? '?'} given up`;
    case 'worker':
      return 'worker loop failed';
    case 'process':
      return `${context.process} process crashed`;
    case 'workflow':
      return `workflow ${context.workflow ?? '?'} failed`;
  }
}

function utc(at: Date): string {
  return `${at.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/**
 * The email to ForgeFlow's operators (OPS_ALERT_EMAILS) when ForgeFlow itself fails. It names
 * the request or job, never its body or anyone's email, and says how to find the log lines.
 */
export function opsErrorTemplate(input: OpsErrorInput): EmailContent {
  const { error, context } = input;
  const where = whereOf(context);
  const summary = `${error.name}: ${error.message}`.replace(/\s+/g, ' ').slice(0, 300);
  const ids = [
    context.requestId ? `request ${context.requestId}` : null,
    context.traceId ? `trace ${context.traceId}` : null,
    context.eventId ? `job ${context.eventId} (attempt ${context.attempts ?? '?'})` : null,
    context.runId ? `workflow run ${context.runId}` : null,
    context.organizationId ? `organization ${context.organizationId}` : null,
    context.userId ? `user ${context.userId}` : null,
  ].filter((id): id is string => id !== null);
  const stack = (error.stack ?? summary).split('\n').slice(0, STACK_LINES).join('\n');
  const logs = context.requestId
    ? `forgeflow-logs ${context.requestId}`
    : `forgeflow-logs --errors --since "${utc(input.at).slice(0, 16)}"`;
  return {
    subject: `[ForgeFlow] ${where}: ${summary}`.slice(0, 200),
    ...renderEmailLayout({
      heading: `${where} on ${input.host}`,
      paragraphs: [
        `${summary}`,
        `At ${utc(input.at)}, version ${input.version.slice(0, 12)}${ids.length > 0 ? `; ${ids.join(', ')}` : ''}.`,
        input.repeats > 0
          ? `It happened ${input.repeats} more times since the last email about it.`
          : 'If it happens again within the hour, the next email about it says how many times.',
      ],
      code: stack,
      footnote:
        `On the server, the log lines: ${logs}` +
        (context.traceId
          ? `. The trace: Jaeger (ssh -L 16686:127.0.0.1:16686 root@<server>), http://localhost:16686/trace/${context.traceId}`
          : ''),
    }),
  };
}
