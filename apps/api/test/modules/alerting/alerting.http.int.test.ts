import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type {
  Alert,
  AlertIntegration,
  CreatedAlertIntegration,
  Environment,
  Incident,
  IncidentDetail,
  Project,
} from '@forgeflow/contracts';
import {
  createDatabase,
  deployments,
  incidents,
  notificationDeliveries,
  outboxEvents,
  webhookDeliveries,
  type DatabaseHandle,
} from '@forgeflow/database';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type request from 'supertest';
import { createApp } from '../../../src/app.factory.js';
import { DATABASE } from '../../../src/common/constants/injection-tokens.js';
import type { ClaimedOutboxEvent, OutboxHandler } from '../../../src/common/types/outbox.types.js';
import { AlertsService } from '../../../src/modules/alerting/alerts.service.js';
import { NotificationsService } from '../../../src/modules/notifications/notifications.service.js';
import { OutboxProcessor } from '../../../src/modules/outbox/outbox-worker.service.js';
import { OutboxService } from '../../../src/modules/outbox/outbox.service.js';
import {
  APP_ORIGIN,
  bearer,
  client,
  envFor,
  ROTATED_KEYRING,
  type SignedIn,
} from '../../support/http.js';
import { countEmailsTo, testSmtpUrl, waitForEmailTo } from '../../support/mailpit.js';
import { addMember, createOrganization, verifiedUser } from '../../support/organizations.js';
import { testOwnerDatabaseUrl } from '../../support/test-database.js';

let database: DatabaseHandle;
let app: INestApplication;
let worker: OutboxProcessor;

beforeAll(async () => {
  database = createDatabase(testOwnerDatabaseUrl(), { max: 3 });
  // Tokens are read back on every webhook, so the keyring must survive the integrations
  // test's rewrapping.
  app = await createApp(
    envFor({ SMTP_URL: testSmtpUrl(), SECRET_ENCRYPTION_KEYS: ROTATED_KEYRING }),
  );
  await app.init();
  const alerts = app.get(AlertsService);
  const notifications = app.get(NotificationsService);
  const handlers = new Map<string, OutboxHandler>([
    ['alerts.received', (event) => alerts.handle(event)],
    ['notification.email', (event) => notifications.handle(event)],
  ]);
  worker = new OutboxProcessor(
    app.get(OutboxService),
    handlers,
    { batchSize: 10, leaseSeconds: 30, maxAttempts: 5, maxHoldSeconds: 600 },
    { warn: () => undefined, error: () => undefined },
  );
});

afterAll(async () => {
  await app.close();
  await database.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs the worker until `done` holds (another test file's worker may take events too). */
async function until(done: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await worker.runOnce();
    if (await done()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the worker');
    await sleep(50);
  }
}

const fixture = JSON.parse(
  readFileSync(new URL('../../fixtures/alertmanager/firing.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

interface AlertSpec {
  labels: Record<string, string>;
  status?: 'firing' | 'resolved';
  startsAt?: string;
  endsAt?: string;
  annotations?: Record<string, string>;
}

/** An Alertmanager notification (the fixture's shape) carrying `alerts`. */
function alertmanagerBody(alerts: AlertSpec[]): Record<string, unknown> {
  const status = alerts.some((a) => (a.status ?? 'firing') === 'firing') ? 'firing' : 'resolved';
  return {
    ...fixture,
    status,
    alerts: alerts.map((a) => ({
      status: a.status ?? 'firing',
      labels: a.labels,
      annotations: a.annotations ?? { summary: `${a.labels.alertname} on ${a.labels.service}` },
      startsAt: a.startsAt ?? STARTED,
      endsAt: a.endsAt ?? '0001-01-01T00:00:00Z',
      generatorURL: 'http://prometheus.example.test:9090/graph?g0.expr=up',
    })),
  };
}

/** A minute ago: recent enough for the deployments of the last hour to join the timeline. */
const STARTED = new Date(Date.now() - 60_000).toISOString();

interface Setup {
  owner: SignedIn;
  organizationId: string;
  project: Project;
  production: Environment;
  source: CreatedAlertIntegration;
  /** A label value no other test uses, so rules only catch this test's alerts. */
  service: string;
  api: (method: 'get' | 'post' | 'patch' | 'delete', path: string, user?: SignedIn) => request.Test;
}

async function setup(kind: 'alertmanager' | 'webhook' = 'alertmanager'): Promise<Setup> {
  const owner = await verifiedUser(app, database);
  const organization = await createOrganization(app, owner);
  const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, user = owner) => {
    const http = client(app);
    return http[method](`/api/v1/organizations/${organization.id}${path}`).set(
      'Authorization',
      bearer(user),
    );
  };
  const project = (await api('post', '/projects').send({ name: 'Demo' }).expect(201)).body
    .data as Project;
  const source = (
    await api('post', '/alerting/integrations').send({ name: 'Prometheus', kind }).expect(201)
  ).body.data as CreatedAlertIntegration;
  return {
    owner,
    organizationId: organization.id,
    project,
    production: project.environments.find((e) => e.name === 'production')!,
    source,
    service: `svc-${randomUUID().slice(0, 8)}`,
    api,
  };
}

/** Posts to the source's webhook as the alert source would. */
function send(source: CreatedAlertIntegration, body: unknown, token = source.token) {
  return client(app)
    .post(new URL(source.webhookUrl).pathname)
    .set('Authorization', `Bearer ${token}`)
    .send(body as object);
}

/** Sends `body` and waits until the worker handled the delivery. */
async function deliver(source: CreatedAlertIntegration, body: unknown): Promise<void> {
  const res = await send(source, body).expect(202);
  const [delivery] = await database.db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, res.body.data.id as string));
  await until(async () => {
    const [row] = await database.db
      .select({ status: outboxEvents.status })
      .from(outboxEvents)
      .where(eq(outboxEvents.id, delivery!.outboxEventId!));
    if (row?.status === 'dead') throw new Error('The alerts.received event went dead');
    return row?.status === 'done';
  });
}

/** The outbox event the worker would claim for a delivery of `body` (to handle it directly). */
function alertsEvent(s: Setup, body: unknown): ClaimedOutboxEvent {
  return {
    id: randomUUID(),
    organizationId: s.organizationId,
    topic: 'alerts.received',
    payload: {
      deliveryId: randomUUID(),
      integrationId: s.source.integrationId,
      kind: 'alertmanager',
      body,
    },
    attempts: 1,
    lockToken: randomUUID(),
  };
}

async function mapService(s: Setup, environmentId: string | null = null): Promise<void> {
  await s
    .api('post', '/alerting/rules')
    .send({
      name: `Rule ${s.service}`,
      matchers: { service: s.service },
      projectId: s.project.id,
      environmentId,
    })
    .expect(201);
}

async function incidentsOf(s: Setup): Promise<Incident[]> {
  return (await s.api('get', '/incidents').expect(200)).body.data.incidents as Incident[];
}

async function detail(s: Setup, id: string): Promise<IncidentDetail> {
  return (await s.api('get', `/incidents/${id}`).expect(200)).body.data as IncidentDetail;
}

describe('alert sources', () => {
  it('are connected by managers, with a token shown once', async () => {
    const s = await setup();
    expect(s.source.webhookUrl).toBe(
      `${APP_ORIGIN}/api/v1/webhooks/alertmanager/${s.source.integrationId}`,
    );
    expect(s.source.token.length).toBeGreaterThanOrEqual(40);

    const listed = (await s.api('get', '/alerting/integrations').expect(200)).body
      .data as AlertIntegration[];
    expect(listed).toEqual([
      expect.objectContaining({
        id: s.source.integrationId,
        kind: 'alertmanager',
        lastReceivedAt: null,
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(s.source.token);

    const member = await verifiedUser(app, database);
    await addMember(database, s.organizationId, member, 'member');
    const refused = await s
      .api('post', '/alerting/integrations', member)
      .send({ name: 'Other', kind: 'webhook' })
      .expect(403);
    expect(refused.body.error.code).toBe('ROLE_NOT_ALLOWED');
  });

  it('refuse a name another integration of the organization has, in any case', async () => {
    const s = await setup();
    const taken = await s
      .api('post', '/alerting/integrations')
      .send({ name: 'PROMETHEUS', kind: 'webhook' })
      .expect(409);
    expect(taken.body.error).toMatchObject({ code: 'NAME_TAKEN', details: { field: 'name' } });
    expect((await s.api('get', '/alerting/integrations').expect(200)).body.data).toHaveLength(1);
  });

  it('refuse a wrong or missing token, and an unknown integration, alike', async () => {
    const s = await setup();
    const body = alertmanagerBody([{ labels: { alertname: 'X', service: s.service } }]);
    const path = new URL(s.source.webhookUrl).pathname;
    const answers = await Promise.all([
      send(s.source, body, 'not-the-token'),
      client(app).post(path).send(body),
      client(app).post(path).set('Authorization', s.source.token).send(body),
      send(
        {
          ...s.source,
          webhookUrl: s.source.webhookUrl.replace(s.source.integrationId, randomUUID()),
        },
        body,
      ),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('refuse the other format and an invalid payload', async () => {
    const s = await setup();
    const wrong = await client(app)
      .post(`/api/v1/webhooks/alerts/${s.source.integrationId}`)
      .set('Authorization', `Bearer ${s.source.token}`)
      .send({ alerts: [{ name: 'X' }] })
      .expect(400);
    expect(wrong.body.error.code).toBe('BAD_REQUEST');

    const invalid = await send(s.source, { status: 'firing', alerts: [] }).expect(400);
    expect(invalid.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('keep the trace context of the request in the queued event (and the old call works)', async () => {
    const s = await setup();
    const trace = { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' };
    const body = JSON.stringify(alertmanagerBody([{ labels: { alertname: 'Traced' } }]));
    const eventOf = async (deliveryId: string) => {
      const [delivery] = await database.db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.id, deliveryId));
      const [event] = await database.db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, delivery!.outboxEventId!));
      return event!;
    };
    const traced = await database.db.execute<{ delivery_id: string }>(
      sql`select * from forgeflow_record_alert_delivery(${s.source.integrationId}::uuid,
        ${randomUUID()}, ${body}::jsonb, ${JSON.stringify(trace)}::jsonb)`,
    );
    expect((await eventOf(traced.rows[0]!.delivery_id)).payload._trace).toEqual(trace);
    // The api of the version before calls it without the trace (while a deploy runs).
    const plain = await database.db.execute<{ delivery_id: string }>(
      sql`select * from forgeflow_record_alert_delivery(${s.source.integrationId}::uuid,
        ${randomUUID()}, ${body}::jsonb)`,
    );
    expect((await eventOf(plain.rows[0]!.delivery_id)).payload).not.toHaveProperty('_trace');
  });
});

describe('alerts to incidents', () => {
  it('keeps an alert no rule maps as unmapped, opening nothing', async () => {
    const s = await setup();
    await deliver(s.source, fixture);
    const unmapped = (await s.api('get', '/alerts?mapped=false').expect(200)).body.data
      .alerts as Alert[];
    expect(unmapped).toEqual([
      expect.objectContaining({
        fingerprint: '8d0f2e1c3b4a5968',
        name: 'HighErrorRate',
        severity: 'critical',
        project: null,
        incidentId: null,
      }),
    ]);
    expect(await incidentsOf(s)).toEqual([]);
    const listed = (await s.api('get', '/alerting/integrations').expect(200)).body.data;
    expect(listed[0].lastReceivedAt).not.toBeNull();
  });

  it('counts a notification sent again once', async () => {
    const s = await setup();
    const first = await send(s.source, fixture).expect(202);
    const again = await send(s.source, fixture).expect(202);
    expect(first.body.data.duplicate).toBe(false);
    expect(again.body.data).toEqual({ id: first.body.data.id, duplicate: true });
  });

  it('opens one incident per project, environment and alert name, with recent deployments', async () => {
    const s = await setup();
    await mapService(s);
    await database.db.insert(deployments).values({
      organizationId: s.organizationId,
      projectId: s.project.id,
      environmentId: s.production.id,
      source: 'api',
      kind: 'deployment',
      externalId: randomUUID(),
      environmentName: 'production',
      version: 'v1.4.2',
      sha: 'e67eaca6465d084893a2d6536b237faace6ae138',
      status: 'success',
      statusAt: new Date(),
      createdAt: new Date(Date.now() - 10 * 60_000),
    });
    const labels = {
      alertname: 'HighErrorRate',
      service: s.service,
      environment: 'production',
      severity: 'critical',
    };
    await deliver(s.source, alertmanagerBody([{ labels }]));

    const [incident, ...others] = await incidentsOf(s);
    expect(others).toEqual([]);
    expect(incident).toMatchObject({
      title: `HighErrorRate on ${s.service}`,
      status: 'open',
      severity: 'critical',
      source: 'alert',
      project: { id: s.project.id, name: 'Demo' },
      environment: { id: s.production.id, name: 'production' },
      alerts: { firing: 1, resolved: 0 },
      version: 1,
    });
    const full = await detail(s, incident!.id);
    expect(full.timeline.map((e) => e.type)).toEqual(['opened', 'deployment']);
    expect(full.timeline[1]?.data).toMatchObject({
      version: 'v1.4.2',
      sha: 'e67eaca',
      environment: 'production',
    });
    expect(full.alertList).toEqual([expect.objectContaining({ incidentId: incident!.id })]);

    // The same alert name in another environment is another incident.
    await deliver(
      s.source,
      alertmanagerBody([{ labels: { ...labels, environment: 'staging', instance: 'b' } }]),
    );
    expect(await incidentsOf(s)).toHaveLength(2);
  });

  it('puts an alert storm into one incident and emails each recipient once', async () => {
    const s = await setup();
    await mapService(s, s.production.id);
    const member = await verifiedUser(app, database);
    await addMember(database, s.organizationId, member, 'member');
    await s
      .api('post', '/alerting/notification-rules')
      .send({
        name: 'On call',
        minSeverity: 'high',
        recipientUserIds: [s.owner.body.user.id, member.body.user.id],
      })
      .expect(201);

    const storm = Array.from({ length: 100 }, (_, i) => ({
      labels: {
        alertname: 'HighLatency',
        service: s.service,
        instance: `pod-${i}`,
        severity: 'critical',
      },
    }));
    await deliver(s.source, alertmanagerBody(storm));

    const [incident, ...others] = await incidentsOf(s);
    expect(others).toEqual([]);
    expect(incident?.alerts).toEqual({ firing: 100, resolved: 0 });
    const full = await detail(s, incident!.id);
    const joined = full.timeline.find((e) => e.type === 'alerts.firing');
    expect(joined?.data.count).toBe(99);
    expect(full.notifications.map((n) => n.recipient.id).sort()).toEqual(
      [s.owner.body.user.id, member.body.user.id].sort(),
    );

    await until(async () => {
      const rows = await database.db
        .select({ status: notificationDeliveries.status })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.incidentId, incident!.id));
      return rows.length === 2 && rows.every((r) => r.status === 'sent');
    });
    for (const user of [s.owner, member]) {
      const email = await waitForEmailTo(user.email, { subject: 'HighLatency' });
      expect(email.Subject).toBe(`[CRITICAL] HighLatency on ${s.service} (Demo / production)`);
      expect(email.Text).toContain(
        `${APP_ORIGIN}/orgs/${s.organizationId}/incidents/${incident!.id}`,
      );
      // The other email to this address is the sign-up's verification.
      expect(await countEmailsTo(user.email, 'HighLatency')).toBe(1);
    }
  });

  it('suppresses emails past the storm limit', async () => {
    const s = await setup();
    await mapService(s);
    await s
      .api('post', '/alerting/notification-rules')
      .send({ name: 'All', minSeverity: 'low', recipientUserIds: [s.owner.body.user.id] })
      .expect(201);
    // Twelve alert names: twelve incidents, more than ten emails to one person.
    const names = Array.from({ length: 12 }, (_, i) => ({
      labels: { alertname: `Check${i}`, service: s.service },
    }));
    await deliver(s.source, alertmanagerBody(names));
    const rows = await database.db
      .select({ status: notificationDeliveries.status })
      .from(notificationDeliveries)
      .innerJoin(incidents, eq(incidents.id, notificationDeliveries.incidentId))
      .where(eq(incidents.organizationId, s.organizationId));
    expect(rows.filter((r) => r.status === 'suppressed')).toHaveLength(2);
    expect(rows.filter((r) => r.status !== 'suppressed')).toHaveLength(10);
  });

  it('makes one incident of two deliveries handled at the same time', async () => {
    const s = await setup();
    await mapService(s);
    const event = (instance: string) =>
      alertsEvent(
        s,
        alertmanagerBody([{ labels: { alertname: 'Down', service: s.service, instance } }]),
      );
    const alerts = app.get(AlertsService);
    await Promise.all([alerts.handle(event('a')), alerts.handle(event('b'))]);
    const [incident, ...others] = await incidentsOf(s);
    expect(others).toEqual([]);
    expect(incident?.alerts).toEqual({ firing: 2, resolved: 0 });
  });

  it('notes alerts that end and only suggests resolving; a late firing changes nothing', async () => {
    const s = await setup();
    await mapService(s);
    const labels = { alertname: 'Errors', service: s.service };
    await deliver(s.source, alertmanagerBody([{ labels }]));
    const resolved = alertmanagerBody([
      { labels, status: 'resolved', endsAt: new Date().toISOString() },
    ]);
    await deliver(s.source, resolved);

    const [incident] = await incidentsOf(s);
    expect(incident).toMatchObject({ status: 'open', alerts: { firing: 0, resolved: 1 } });
    const types = (await detail(s, incident!.id)).timeline.map((e) => e.type);
    expect(types).toEqual(['opened', 'alerts.resolved', 'alerts.cleared']);

    // The earlier "firing" arriving after the "resolved" (a webhook would count it as the
    // first delivery again, so the worker is handed it directly).
    await app.get(AlertsService).handle(alertsEvent(s, alertmanagerBody([{ labels }])));
    const [after] = await incidentsOf(s);
    expect(after?.alerts).toEqual({ firing: 0, resolved: 1 });
  });

  it('reads the plain format: the same alert again continues it, resolved ends it', async () => {
    const s = await setup('webhook');
    await mapService(s);
    const alert = { name: 'QueueBacklog', severity: 'high', labels: { service: s.service } };
    await deliver(s.source, { alerts: [alert] });
    await deliver(s.source, { alerts: [alert] });
    let [incident] = await incidentsOf(s);
    expect(incident).toMatchObject({ severity: 'high', alerts: { firing: 1, resolved: 0 } });
    await deliver(s.source, { alerts: [{ ...alert, status: 'resolved' }] });
    [incident] = await incidentsOf(s);
    expect(incident?.alerts).toEqual({ firing: 0, resolved: 1 });
  });
});

describe('working an incident', () => {
  async function manual(s: Setup, user = s.owner) {
    const res = await s
      .api('post', '/incidents', user)
      .send({ title: 'Checkout is slow', severity: 'high', projectId: s.project.id })
      .expect(201);
    return res.body.data as Incident;
  }

  it('is opened by hand by members, not viewers, in a project of the organization', async () => {
    const s = await setup();
    const member = await verifiedUser(app, database);
    const viewer = await verifiedUser(app, database);
    await addMember(database, s.organizationId, member, 'member');
    await addMember(database, s.organizationId, viewer, 'viewer');
    expect(await manual(s, member)).toMatchObject({ source: 'manual', status: 'open', version: 1 });
    await s
      .api('post', '/incidents', viewer)
      .send({ title: 'x', severity: 'low', projectId: s.project.id })
      .expect(403);
    const other = await setup();
    const res = await s
      .api('post', '/incidents')
      .send({ title: 'x', severity: 'low', projectId: other.project.id })
      .expect(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ path: 'projectId', message: expect.any(String) }],
    });
  });

  it('moves through its statuses against the version read', async () => {
    const s = await setup();
    const incident = await manual(s);

    const stale = await s
      .api('patch', `/incidents/${incident.id}`)
      .send({ version: 7, status: 'investigating' })
      .expect(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');

    const taken = (
      await s
        .api('patch', `/incidents/${incident.id}`)
        .send({ version: 1, status: 'investigating' })
        .expect(200)
    ).body.data as Incident;
    expect(taken).toMatchObject({
      status: 'investigating',
      version: 2,
      acknowledgedBy: { id: s.owner.body.user.id },
    });

    const outsider = await verifiedUser(app, database);
    const notMember = await s
      .api('patch', `/incidents/${incident.id}`)
      .send({ version: 2, assigneeId: outsider.body.user.id })
      .expect(400);
    expect(notMember.body.error.details).toEqual([
      { path: 'assigneeId', message: expect.any(String) },
    ]);

    const resolved = (
      await s
        .api('patch', `/incidents/${incident.id}`)
        .send({ version: 2, status: 'resolved', assigneeId: s.owner.body.user.id })
        .expect(200)
    ).body.data as Incident;
    expect(resolved).toMatchObject({
      status: 'resolved',
      version: 3,
      assignee: { id: s.owner.body.user.id },
    });
    expect(resolved.resolvedAt).not.toBeNull();

    const back = await s
      .api('patch', `/incidents/${incident.id}`)
      .send({ version: 3, status: 'investigating' })
      .expect(409);
    expect(back.body.error.code).toBe('INVALID_TRANSITION');

    const audit = (await s.api('get', '/audit-logs').expect(200)).body.data.entries as {
      action: string;
    }[];
    expect(audit.map((e) => e.action)).toEqual(
      expect.arrayContaining(['incident.created', 'incident.status_changed', 'incident.assigned']),
    );
  });

  it('needs confirm to be resolved while its alerts still fire', async () => {
    const s = await setup();
    await mapService(s);
    await deliver(
      s.source,
      alertmanagerBody([{ labels: { alertname: 'Down', service: s.service } }]),
    );
    const [incident] = await incidentsOf(s);
    const refused = await s
      .api('patch', `/incidents/${incident!.id}`)
      .send({ version: incident!.version, status: 'resolved' })
      .expect(409);
    expect(refused.body.error.code).toBe('ALERTS_STILL_FIRING');
    await s
      .api('patch', `/incidents/${incident!.id}`)
      .send({ version: incident!.version, status: 'resolved', confirm: true })
      .expect(200);
    const status = (await detail(s, incident!.id)).timeline.find((e) => e.type === 'status');
    expect(status?.data).toMatchObject({ from: 'open', to: 'resolved', confirmed: true });
  });

  it('takes notes into its timeline, and stays within its organization', async () => {
    const s = await setup();
    const incident = await manual(s);
    const note = await s
      .api('post', `/incidents/${incident.id}/notes`)
      .send({ body: 'Rolled back to v1.4.1' })
      .expect(201);
    expect(note.body.data).toMatchObject({
      type: 'note',
      actor: { id: s.owner.body.user.id },
      data: { body: 'Rolled back to v1.4.1' },
    });
    expect((await detail(s, incident.id)).timeline.map((e) => e.type)).toEqual(['opened', 'note']);

    const other = await setup();
    await other.api('get', `/incidents/${incident.id}`).expect(404);
    await client(app)
      .get(`/api/v1/organizations/${s.organizationId}/incidents/${incident.id}`)
      .set('Authorization', bearer(other.owner))
      .expect(404);
  });
});

describe('email notifications', () => {
  it('are retried when sending fails, noting why on the delivery', async () => {
    const s = await setup();
    await s
      .api('post', '/alerting/notification-rules')
      .send({ name: 'All', minSeverity: 'low', recipientUserIds: [s.owner.body.user.id] })
      .expect(201);
    const incident = (
      await s
        .api('post', '/incidents')
        .send({ title: 'Broken', severity: 'critical', projectId: s.project.id })
        .expect(201)
    ).body.data as Incident;
    const [delivery] = await database.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.incidentId, incident.id));
    expect(delivery?.status).toBe('pending');

    // A worker whose SMTP is down: the event goes back to pending with a retry time.
    const failing = new NotificationsService(
      envFor(),
      app.get<DatabaseHandle>(DATABASE),
      app.get(OutboxService),
      { send: () => Promise.reject(new Error('connect ECONNREFUSED')) } as never,
    );
    // Only this test's email fails; others it claims are sent as usual.
    const notifications = app.get(NotificationsService);
    const failingWorker = new OutboxProcessor(
      app.get(OutboxService),
      new Map([
        [
          'notification.email',
          (event: ClaimedOutboxEvent) =>
            event.organizationId === s.organizationId
              ? failing.handle(event)
              : notifications.handle(event),
        ],
      ]),
      { batchSize: 10, leaseSeconds: 30, maxAttempts: 5, maxHoldSeconds: 600 },
      { warn: () => undefined, error: () => undefined },
    );
    const event = async () =>
      (
        await database.db
          .select()
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.topic, 'notification.email'),
              eq(outboxEvents.organizationId, s.organizationId),
            ),
          )
      )[0];
    for (let i = 0; i < 50 && (await event())?.attempts === 0; i++) {
      await failingWorker.runOnce();
    }
    const failed = await event();
    expect(failed).toMatchObject({ status: 'pending', attempts: 1 });
    expect(failed?.lastError).toContain('ECONNREFUSED');
    const [noted] = await database.db
      .select()
      .from(notificationDeliveries)
      .where(inArray(notificationDeliveries.id, [delivery!.id]));
    expect(noted).toMatchObject({ status: 'pending', attempts: 1 });
    expect(noted?.reason).toContain('ECONNREFUSED');
  });
});
