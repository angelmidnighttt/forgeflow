import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { MailModule } from '../mail/mail.module.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { NotificationRulesController } from './notification-rules.controller.js';
import { NotificationRulesService } from './notification-rules.service.js';
import { NotificationsService } from './notifications.service.js';

/**
 * Email notifications of incidents: the rules (under /organizations/:orgId/alerting), the
 * deliveries incidents create, and the worker's sending of them (topic notification.email).
 */
@Module({
  imports: [AuditModule, MailModule, OutboxModule],
  controllers: [NotificationRulesController],
  providers: [NotificationRulesService, NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
