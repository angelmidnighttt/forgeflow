import { Inject, Injectable, Logger } from '@nestjs/common';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import { API_ENV, CLOCK } from '../../common/constants/injection-tokens.js';
import { opsErrorTemplate } from '../../common/templates/ops-error.template.js';
import type { Clock } from '../../common/types/clock.types.js';
import type { ErrorContext } from '../../common/types/ops.types.js';
import { asError, errorFingerprint, ErrorThrottle } from '../../common/utils/error-report.util.js';
import type { ApiEnv } from '../../config/env.js';
import { MailService } from '../mail/mail.service.js';

/**
 * Emails ForgeFlow's operators (OPS_ALERT_EMAILS) when ForgeFlow itself fails. Straight to SMTP,
 * not through the database or the outbox, so a database outage is reported too. The same error
 * is emailed once, then at most once an hour with a count; never more than 20 emails an hour.
 * Reporting never throws and never delays the request or job that failed.
 */
@Injectable()
export class ErrorReporterService {
  private readonly logger = new Logger(ErrorReporterService.name);
  private readonly throttle = new ErrorThrottle();
  private readonly pending = new Set<Promise<void>>();
  private readonly host: string;

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.host = new URL(env.APP_ORIGIN).host;
  }

  get enabled(): boolean {
    return this.env.OPS_ALERT_EMAILS.length > 0;
  }

  report(thrown: unknown, context: ErrorContext): void {
    if (!this.enabled) return;
    try {
      const error = asError(thrown);
      const at = this.clock();
      const decision = this.throttle.decide(errorFingerprint(error, context), at.getTime());
      if (!decision.send) return;
      // Reported inside the request's or job's span: its trace shows what led to the error.
      const span = trace.getActiveSpan()?.spanContext();
      const traceId = span && isSpanContextValid(span) ? span.traceId : undefined;
      const email = opsErrorTemplate({
        error,
        context: traceId ? { ...context, traceId } : context,
        host: this.host,
        version: this.env.APP_VERSION,
        at,
        repeats: decision.repeats,
      });
      const sending: Promise<void> = this.mail
        .send({ to: this.env.OPS_ALERT_EMAILS.join(', '), ...email })
        .then(
          () => undefined,
          (sendError: unknown) => {
            this.logger.warn({ err: sendError }, 'Could not email the error report');
          },
        )
        .finally(() => this.pending.delete(sending));
      this.pending.add(sending);
    } catch (reportError) {
      this.logger.warn({ err: reportError }, 'Could not prepare the error report');
    }
  }

  /** Waits for the emails being sent, up to `timeoutMs` (before a crashing process exits). */
  async flush(timeoutMs = 5_000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled([...this.pending]), timeout]);
    clearTimeout(timer);
  }
}
