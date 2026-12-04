import { Inject, Injectable } from '@nestjs/common';
import type { Verification } from '@forgeflow/contracts';
import { alerts, incidentAlerts, type DatabaseHandle } from '@forgeflow/database';
import { and, eq, sql } from 'drizzle-orm';
import { DATABASE } from '../../common/constants/injection-tokens.js';
import { HEALTH_CHECK_TIMEOUT_MS } from '../../common/constants/remediation.constants.js';
import type { HealthCheck } from '../../common/types/remediation.types.js';
import { prometheusHealthy } from '../../common/utils/remediation-plan.util.js';
import { DatasourceClientService } from '../telemetry/datasource-client.service.js';
import { DatasourcesService } from '../telemetry/datasources.service.js';
import { RemediationHttpService } from './remediation-http.service.js';

/**
 * One look at whether the environment recovered after a remediation, as its action says:
 * no alert of the incident fires any more, a URL answers as expected, or a Prometheus query
 * says healthy. A check that cannot be made counts as not healthy (the next one may be).
 */
@Injectable()
export class HealthChecksService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(RemediationHttpService) private readonly http: RemediationHttpService,
    @Inject(DatasourcesService) private readonly datasources: DatasourcesService,
    @Inject(DatasourceClientService) private readonly client: DatasourceClientService,
  ) {}

  async check(
    organizationId: string,
    incidentId: string,
    verification: Verification,
    signal?: AbortSignal,
  ): Promise<HealthCheck> {
    switch (verification.kind) {
      case 'alerts_cleared': {
        const [row] = await this.database.withTenant({ organizationId }, (tx) =>
          tx
            .select({ n: sql<number>`count(*)::int` })
            .from(incidentAlerts)
            .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
            .where(and(eq(incidentAlerts.incidentId, incidentId), eq(alerts.status, 'firing'))),
        );
        const firing = row?.n ?? 0;
        return firing === 0
          ? { healthy: true, detail: 'No alert of the incident fires.' }
          : {
              healthy: false,
              detail: `${firing} alert${firing === 1 ? '' : 's'} of the incident still fire${firing === 1 ? 's' : ''}.`,
            };
      }
      case 'http': {
        const answer = await this.http.send('GET', verification.url, {
          timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
          signal,
        });
        if (!answer.ok) return { healthy: false, detail: answer.message };
        const healthy =
          verification.expectStatus === null
            ? answer.status >= 200 && answer.status < 300
            : answer.status === verification.expectStatus;
        const expected =
          verification.expectStatus === null ? 'a 2xx' : String(verification.expectStatus);
        return {
          healthy,
          detail: healthy
            ? `It answered ${answer.status}.`
            : `It answered ${answer.status}, not ${expected}.`,
        };
      }
      case 'prometheus': {
        const datasource = await this.datasources.connection(
          organizationId,
          verification.datasourceId,
        );
        if (!datasource) return { healthy: false, detail: 'The Prometheus datasource is gone.' };
        const answer = await this.client.instantValues(datasource, verification.query);
        if (!answer.ok) return { healthy: false, detail: answer.note };
        const healthy = prometheusHealthy(
          answer.values,
          verification.healthyWhen,
          verification.threshold,
        );
        const shown = answer.values.slice(0, 5).map((v) => Number(v.toPrecision(6)));
        const values =
          answer.values.length === 0
            ? 'no series'
            : `${answer.values.length} series (${shown.join(', ')}${answer.values.length > 5 ? ', …' : ''})`;
        const rule =
          verification.healthyWhen === 'empty'
            ? 'no series'
            : `every value ${verification.healthyWhen} ${verification.threshold}`;
        return {
          healthy,
          detail: `The query returned ${values}; healthy means ${rule}.`,
        };
      }
    }
  }
}
