import type { DbExecutor } from '@forgeflow/database';
import { sql } from 'drizzle-orm';

/** The PostgreSQL channel incident changes are announced on (the api's stream listens). */
export const INCIDENT_CHANNEL = 'forgeflow_incidents';

/**
 * Announces that an incident was opened or changed, from inside the transaction that did it:
 * PostgreSQL delivers the notification at commit, so a listener never sees a change that was
 * rolled back. The worker's changes reach the api process's live streams this way too.
 */
export async function announceIncident(
  tx: DbExecutor,
  organizationId: string,
  incidentId: string,
  change: 'created' | 'updated',
): Promise<void> {
  const payload = JSON.stringify({ organizationId, incidentId, change });
  await tx.execute(sql`select pg_notify(${INCIDENT_CHANNEL}, ${payload})`);
}
