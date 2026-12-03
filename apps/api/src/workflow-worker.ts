import { NestFactory } from '@nestjs/core';
import { EnvValidationError } from '@forgeflow/config';
import { Logger } from 'nestjs-pino';
import { reportFatalErrors } from './common/utils/process-errors.util.js';
import { loadApiEnv } from './config/env.js';
import { ErrorReporterService } from './modules/ops/error-reporter.service.js';
import { WorkflowWorkerService } from './modules/workflows/workflow-worker.service.js';
import { WorkflowWorkerModule } from './workflow-worker.module.js';

// The workflow worker process: same image and settings as the api, no HTTP (but /metrics on
// WORKFLOW_METRICS_PORT). It executes workflow runs and, on SIGTERM, finishes or lets go of the
// runs in hand before it exits.
try {
  const env = loadApiEnv();
  const app = await NestFactory.createApplicationContext(WorkflowWorkerModule.forRoot(env), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  reportFatalErrors(app.get(ErrorReporterService), 'workflow-worker');
  await app.get(WorkflowWorkerService).start();
} catch (error) {
  if (error instanceof EnvValidationError) {
    console.error(error.message);
  } else {
    console.error('Workflow worker failed to start:', error);
  }
  process.exit(1);
}
