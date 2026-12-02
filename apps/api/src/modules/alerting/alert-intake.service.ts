import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { alertmanagerPayloadSchema, genericAlertPayloadSchema } from '@forgeflow/contracts';
import { integrations, type DatabaseHandle } from '@forgeflow/database';
import { eq, sql } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import type {
  AlertIntakeOutcome,
  AlertIntegrationKind,
} from '../../common/types/alerting.types.js';
import { deliveryIdOf, normalizeAlertmanager } from '../../common/utils/alerts.util.js';
import { activeTraceJson } from '../../common/utils/outbox.util.js';
import { isNoDataFound } from '../../common/utils/pg-error.util.js';
import { IntegrationSecretsService } from '../integrations/integration-secrets.service.js';

/** The integration secret that authenticates its webhook (Authorization: Bearer <token>). */
export const ALERT_TOKEN_SECRET = 'token';

function sameToken(given: string, expected: string): boolean {
  // Hashing first makes the comparison constant-time whatever the lengths.
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Receives alert webhooks: checks the integration's token, validates the payload and records it
 * with its outbox event (alerts.received), answering at once; the worker does the rest.
 */
@Injectable()
export class AlertIntakeService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(IntegrationSecretsService) private readonly secrets: IntegrationSecretsService,
  ) {}

  async receive(
    endpoint: AlertIntegrationKind,
    integrationId: string,
    token: string | undefined,
    body: unknown,
  ): Promise<AlertIntakeOutcome> {
    if (!token) return { status: 'unauthorized' };
    // No tenant context yet: the organization follows from the integration.
    const found = await this.database.db.execute<{ organization_id: string | null }>(
      sql`select forgeflow_alert_integration_organization(${integrationId}::uuid) as organization_id`,
    );
    const organizationId = found.rows[0]?.organization_id;
    if (!organizationId) return { status: 'unauthorized' };
    const expected = await this.secrets.reveal(organizationId, integrationId, ALERT_TOKEN_SECRET);
    if (!expected || !sameToken(token, expected)) return { status: 'unauthorized' };

    const [integration] = await this.database.withTenant({ organizationId }, (tx) =>
      tx
        .select({ kind: integrations.kind })
        .from(integrations)
        .where(eq(integrations.id, integrationId)),
    );
    if (integration?.kind !== endpoint) return { status: 'wrong_endpoint' };

    let deliveryId: string;
    if (endpoint === 'alertmanager') {
      const parsed = alertmanagerPayloadSchema.safeParse(body);
      if (!parsed.success) return { status: 'invalid', issues: issuesOf(parsed.error) };
      // A notification sent again (a retry) carries the same alerts in the same states.
      deliveryId = deliveryIdOf(integrationId, normalizeAlertmanager(parsed.data));
    } else {
      const parsed = genericAlertPayloadSchema.safeParse(body);
      if (!parsed.success) return { status: 'invalid', issues: issuesOf(parsed.error) };
      // A plain sender repeats the same body for "still firing" and for a new firing alike,
      // so each request is its own delivery.
      deliveryId = randomUUID();
    }

    let recorded;
    try {
      recorded = await this.database.db.execute<{ delivery_id: string; created: boolean }>(
        sql`select * from forgeflow_record_alert_delivery(
          ${integrationId}::uuid, ${deliveryId}, ${JSON.stringify(body)}::jsonb,
          ${activeTraceJson()}::jsonb)`,
      );
    } catch (error) {
      // Disabled or deleted since the token was checked.
      if (isNoDataFound(error)) return { status: 'unauthorized' };
      throw error;
    }
    const row = recorded.rows[0];
    if (!row) throw new Error('Recording the alert delivery returned no row');
    return { status: 'recorded', id: row.delivery_id, duplicate: !row.created };
  }
}

function issuesOf(error: { issues: { path: PropertyKey[]; message: string }[] }) {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}
