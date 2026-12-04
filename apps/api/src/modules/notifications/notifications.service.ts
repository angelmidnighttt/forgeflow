import { Inject, Injectable, Logger } from '@nestjs/common';
import { severityRank } from '@forgeflow/contracts';
import {
  environments,
  incidents,
  memberships,
  notificationDeliveries,
  notificationRules,
  organizations,
  projects,
  recommendations,
  users,
  type DatabaseHandle,
  type DbExecutor,
  type IncidentRow,
} from '@forgeflow/database';
import { and, asc, count, desc, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import { API_ENV, DATABASE } from '../../common/constants/injection-tokens.js';
import { incidentNotificationTemplate } from '../../common/templates/incident-notification.template.js';
import type { ClaimedOutboxEvent } from '../../common/types/outbox.types.js';
import { PermanentOutboxError } from '../../common/utils/outbox.util.js';
import { webLink } from '../../common/utils/web-link.util.js';
import type { ApiEnv } from '../../config/env.js';
import { MailService } from '../mail/mail.service.js';
import { OutboxService } from '../outbox/outbox.service.js';

export type NotificationEvent = 'incident.opened' | 'incident.resolved' | 'remediation.failed';

/** The outbox topic of one email to send. */
export const NOTIFICATION_EMAIL_TOPIC = 'notification.email';
/**
 * Storm limit: at most this many incident emails to one person in the window; past it the
 * deliveries are recorded as suppressed (visible on the incident) and nothing is sent.
 */
export const STORM_LIMIT = 10;
export const STORM_WINDOW_MINUTES = 10;

/**
 * Email notifications of incidents. When an incident opens or is resolved, the matching rules
 * decide who hears of it: one delivery per incident, event and person (a unique key), queued in
 * the outbox in the same transaction and sent by the worker, which retries on failure.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MailService) private readonly mail: MailService,
  ) {}

  /**
   * Records (and queues) the deliveries of `event` for `incident`, inside the caller's
   * transaction: to the people of the matching rules, and to `alsoTo` (members only; a failed
   * remediation's proposer and approvers).
   */
  async onIncidentEvent(
    tx: DbExecutor,
    incident: IncidentRow,
    event: NotificationEvent,
    alsoTo: readonly string[] = [],
  ): Promise<void> {
    const organizationId = incident.organizationId;
    const rules = await tx
      .select()
      .from(notificationRules)
      .where(
        and(
          eq(notificationRules.organizationId, organizationId),
          eq(notificationRules.enabled, true),
          or(
            isNull(notificationRules.projectId),
            eq(notificationRules.projectId, incident.projectId),
          ),
          incident.environmentId
            ? or(
                isNull(notificationRules.environmentId),
                eq(notificationRules.environmentId, incident.environmentId),
              )
            : isNull(notificationRules.environmentId),
        ),
      )
      .orderBy(asc(notificationRules.createdAt), asc(notificationRules.id));
    // Each person once, under the first rule that names them.
    const ruleOf = new Map<string, string>();
    for (const rule of rules) {
      if (severityRank(incident.severity) < severityRank(rule.minSeverity)) continue;
      for (const userId of rule.recipientUserIds)
        if (!ruleOf.has(userId)) ruleOf.set(userId, rule.id);
    }
    const extra = new Set(alsoTo.filter((userId) => !ruleOf.has(userId)));
    if (ruleOf.size === 0 && extra.size === 0) return;
    // People who left the organization stay in old rules but hear nothing more.
    const members = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.organizationId, organizationId),
          inArray(memberships.userId, [...ruleOf.keys(), ...extra]),
        ),
      );
    const windowStart = new Date(Date.now() - STORM_WINDOW_MINUTES * 60_000);
    for (const { userId } of members) {
      const [recent] = await tx
        .select({ n: count() })
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.organizationId, organizationId),
            eq(notificationDeliveries.recipientUserId, userId),
            inArray(notificationDeliveries.status, ['pending', 'sent']),
            gt(notificationDeliveries.createdAt, windowStart),
          ),
        );
      const suppressed = (recent?.n ?? 0) >= STORM_LIMIT;
      const [delivery] = await tx
        .insert(notificationDeliveries)
        .values({
          organizationId,
          incidentId: incident.id,
          ruleId: ruleOf.get(userId) ?? null,
          event,
          recipientUserId: userId,
          status: suppressed ? 'suppressed' : 'pending',
          reason: suppressed
            ? `More than ${STORM_LIMIT} incident emails to this person in ${STORM_WINDOW_MINUTES} minutes.`
            : null,
        })
        .onConflictDoNothing()
        .returning({ id: notificationDeliveries.id });
      if (delivery && !suppressed) {
        await this.outbox.enqueue(tx, {
          organizationId,
          topic: NOTIFICATION_EMAIL_TOPIC,
          payload: { deliveryId: delivery.id },
        });
      }
    }
  }

  /**
   * The worker's handler of `notification.email`: sends the delivery's email, then marks it
   * sent. A failure is thrown (the outbox retries with backoff) after noting it on the delivery.
   * The email is sent outside a transaction, so a crash between sending and marking can send it
   * twice; never zero times.
   */
  async handle(event: ClaimedOutboxEvent): Promise<void> {
    const deliveryId = event.payload.deliveryId;
    const organizationId = event.organizationId;
    if (typeof deliveryId !== 'string' || !organizationId) {
      throw new PermanentOutboxError('Malformed notification.email payload');
    }
    const email = await this.database.withTenant({ organizationId }, async (tx) => {
      const [row] = await tx
        .select({
          delivery: notificationDeliveries,
          incident: incidents,
          to: users.email,
          organizationName: organizations.name,
          projectName: projects.name,
          environmentName: environments.name,
        })
        .from(notificationDeliveries)
        .innerJoin(incidents, eq(incidents.id, notificationDeliveries.incidentId))
        .innerJoin(users, eq(users.id, notificationDeliveries.recipientUserId))
        .innerJoin(organizations, eq(organizations.id, notificationDeliveries.organizationId))
        .innerJoin(projects, eq(projects.id, incidents.projectId))
        .leftJoin(environments, eq(environments.id, incidents.environmentId))
        .where(eq(notificationDeliveries.id, deliveryId));
      // Gone with its incident, or already sent by an earlier attempt.
      if (!row || row.delivery.status !== 'pending') return undefined;
      const kind = row.delivery.event as NotificationEvent;
      return {
        to: row.to,
        ...incidentNotificationTemplate({
          event: kind,
          remediation:
            kind === 'remediation.failed' ? await failedRemediation(tx, row.incident.id) : null,
          organizationName: row.organizationName,
          title: row.incident.title,
          severity: row.incident.severity,
          projectName: row.projectName,
          environmentName: row.environmentName,
          startedAt: row.incident.startedAt,
          resolvedAt: row.incident.resolvedAt,
          url: webLink(this.env.APP_ORIGIN, `/orgs/${organizationId}/incidents/${row.incident.id}`),
        }),
      };
    });
    if (!email) return;

    try {
      await this.mail.send(email);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.database.withTenant({ organizationId }, (tx) =>
        tx
          .update(notificationDeliveries)
          .set({ attempts: event.attempts, reason: `Sending failed: ${message}`.slice(0, 500) })
          .where(eq(notificationDeliveries.id, deliveryId)),
      );
      throw error;
    }
    await this.database.withTenant({ organizationId }, (tx) =>
      tx
        .update(notificationDeliveries)
        .set({ status: 'sent', sentAt: new Date(), attempts: event.attempts, reason: null })
        .where(
          and(
            eq(notificationDeliveries.id, deliveryId),
            eq(notificationDeliveries.status, 'pending'),
          ),
        ),
    );
    this.logger.log({ deliveryId }, 'Incident notification sent');
  }
}

/** The latest failed remediation of an incident, for its escalation email. */
async function failedRemediation(
  tx: DbExecutor,
  incidentId: string,
): Promise<{ title: string; reason: string | null } | null> {
  const [row] = await tx
    .select({ title: recommendations.title, reason: recommendations.statusReason })
    .from(recommendations)
    .where(and(eq(recommendations.incidentId, incidentId), eq(recommendations.status, 'failed')))
    .orderBy(desc(recommendations.updatedAt))
    .limit(1);
  return row ?? null;
}
