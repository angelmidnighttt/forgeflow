import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { WorkflowsController } from './workflows.controller.js';
import { WorkflowsService } from './workflows.service.js';

/**
 * The organization's workflow runs (the durable workflow engine, docs/adr/ADR-0004) for its
 * managers. The runs themselves execute in the workflow worker process (workflow-worker.ts).
 */
@Module({
  imports: [AuditModule],
  controllers: [WorkflowsController],
  providers: [WorkflowsService],
})
export class WorkflowsModule {}
