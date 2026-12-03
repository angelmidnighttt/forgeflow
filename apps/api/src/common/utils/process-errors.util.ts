import type { ErrorReporterService } from '../../modules/ops/error-reporter.service.js';

/**
 * A crash (an uncaught exception, or an unhandled rejection, which Node turns into one) is
 * logged and emailed, then the process exits as it would have; Docker starts it again.
 */
export function reportFatalErrors(
  reporter: ErrorReporterService,
  name: 'api' | 'worker' | 'workflow-worker',
): void {
  process.on('uncaughtException', (error) => {
    console.error(`${name}: uncaught exception, exiting`, error);
    reporter.report(error, { kind: 'process', process: name });
    void reporter.flush(5_000).finally(() => process.exit(1));
  });
}
