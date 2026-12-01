import { Global, Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module.js';
import { ErrorReporterService } from './error-reporter.service.js';

/** Operating ForgeFlow itself: the error emails to its operators. In the api and the worker. */
@Global()
@Module({
  imports: [MailModule],
  providers: [ErrorReporterService],
  exports: [ErrorReporterService],
})
export class OpsModule {}
