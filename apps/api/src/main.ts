import { EnvValidationError } from '@forgeflow/config';
import { createApp } from './app.factory.js';
import { reportFatalErrors } from './common/utils/process-errors.util.js';
import { loadApiEnv } from './config/env.js';
import { ErrorReporterService } from './modules/ops/error-reporter.service.js';

try {
  const env = loadApiEnv();
  const app = await createApp(env);
  reportFatalErrors(app.get(ErrorReporterService), 'api');
  await app.listen(env.API_PORT);
} catch (error) {
  if (error instanceof EnvValidationError) {
    console.error(error.message);
  } else {
    console.error('API failed to start:', error);
  }
  process.exit(1);
}
