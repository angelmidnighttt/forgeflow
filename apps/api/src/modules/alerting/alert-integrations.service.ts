import { Inject, Injectable } from '@nestjs/common';
import type {
  AlertIntegration,
  CreateAlertIntegrationRequest,
  CreatedAlertIntegration,
} from '@forgeflow/contracts';
import { integrations, webhookDeliveries, type DatabaseHandle } from '@forgeflow/database';
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import { API_PREFIX } from '../../common/constants/http.constants.js';
import { API_ENV, DATABASE } from '../../common/constants/injection-tokens.js';
import type { AlertIntegrationKind } from '../../common/types/alerting.types.js';
import type { AuditActor } from '../../common/types/audit.types.js';
import { isUniqueViolation } from '../../common/utils/pg-error.util.js';
import type { ApiEnv } from '../../config/env.js';
import { IntegrationsService } from '../integrations/integrations.service.js';
import { ALERT_TOKEN_SECRET } from './alert-intake.service.js';

const KINDS: AlertIntegrationKind[] = ['alertmanager', 'webhook'];

/** Where an alert integration posts: Alertmanager's format, or the plain one. */
export function alertWebhookUrl(appOrigin: string, kind: AlertIntegrationKind, id: string): string {
  const path = kind === 'alertmanager' ? 'alertmanager' : 'alerts';
  return new URL(`/${API_PREFIX}/webhooks/${path}/${id}`, appOrigin).toString();
}

/** Alert sources: integrations of kind alertmanager or webhook, each with a bearer token. */
@Injectable()
export class AlertIntegrationsService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(IntegrationsService) private readonly integrations: IntegrationsService,
  ) {}

  /**
   * Creates one; its token is in the answer this once. 'name_taken' when another integration of
   * the organization (of any kind) already has the name, in any case.
   */
  async create(
    actor: AuditActor,
    organizationId: string,
    body: CreateAlertIntegrationRequest,
  ): Promise<CreatedAlertIntegration | 'name_taken'> {
    let created: Awaited<ReturnType<IntegrationsService['create']>>;
    try {
      created = await this.integrations.create(
        organizationId,
        {
          kind: body.kind,
          name: body.name,
          secrets: [{ name: ALERT_TOKEN_SECRET, source: 'generated' }],
        },
        actor,
      );
    } catch (error) {
      if (isUniqueViolation(error, 'integrations_organization_name_key')) return 'name_taken';
      throw error;
    }
    const { integration, generated } = created;
    const token = generated[ALERT_TOKEN_SECRET];
    if (!token) throw new Error('The alert integration was created without its token');
    return {
      integrationId: integration.id,
      kind: body.kind,
      name: integration.name,
      webhookUrl: alertWebhookUrl(this.env.APP_ORIGIN, body.kind, integration.id),
      token,
    };
  }

  async list(organizationId: string): Promise<AlertIntegration[]> {
    return this.database.withTenant({ organizationId }, async (tx) => {
      const rows = await tx
        .select()
        .from(integrations)
        .where(
          and(eq(integrations.organizationId, organizationId), inArray(integrations.kind, KINDS)),
        )
        .orderBy(asc(sql`lower(${integrations.name})`), asc(integrations.id));
      const last =
        rows.length === 0
          ? []
          : await tx
              .select({
                integrationId: webhookDeliveries.integrationId,
                at: max(webhookDeliveries.receivedAt),
              })
              .from(webhookDeliveries)
              .where(
                inArray(
                  webhookDeliveries.integrationId,
                  rows.map((r) => r.id),
                ),
              )
              .groupBy(webhookDeliveries.integrationId);
      const lastAt = new Map(last.map((l) => [l.integrationId, l.at]));
      return rows.map((row) => {
        const kind = row.kind as AlertIntegrationKind;
        return {
          id: row.id,
          kind,
          name: row.name,
          status: row.status,
          webhookUrl: alertWebhookUrl(this.env.APP_ORIGIN, kind, row.id),
          lastReceivedAt: lastAt.get(row.id)?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        };
      });
    });
  }
}
