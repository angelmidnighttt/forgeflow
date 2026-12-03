import { Module, type DynamicModule } from '@nestjs/common';
import { coreImports } from './app.module.js';
import type { ApiEnv } from './config/env.js';
import { TelemetryModule } from './modules/telemetry/telemetry.module.js';
import { WorkflowWorkerService } from './modules/workflows/workflow-worker.service.js';

/** The workflow worker process (workflow-worker.ts): the engine and the workflows it runs. No HTTP. */
@Module({})
export class WorkflowWorkerModule {
  static forRoot(env: ApiEnv): DynamicModule {
    return {
      module: WorkflowWorkerModule,
      imports: [...coreImports(env), TelemetryModule],
      providers: [WorkflowWorkerService],
    };
  }
}
