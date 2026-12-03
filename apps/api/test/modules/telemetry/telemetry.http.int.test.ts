import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type {
  Datasource,
  Incident,
  Investigation,
  LogData,
  MetricData,
  Project,
  QueryTemplate,
  TraceData,
} from '@forgeflow/contracts';
import {
  aiEvidence,
  createDatabase,
  incidents,
  investigations,
  type DatabaseHandle,
} from '@forgeflow/database';
import { WorkflowWorker } from '@forgeflow/workflow-engine';
import { eq } from 'drizzle-orm';
import type request from 'supertest';
import { createApp } from '../../../src/app.factory.js';
import { DATABASE } from '../../../src/common/constants/injection-tokens.js';
import { isPublicAddress } from '../../../src/common/utils/address-policy.util.js';
import { InvestigationWorkflowService } from '../../../src/modules/telemetry/investigation-workflow.service.js';
import { bearer, client, envFor, ROTATED_KEYRING, type SignedIn } from '../../support/http.js';
import { addMember, createOrganization, verifiedUser } from '../../support/organizations.js';
import { testOwnerDatabaseUrl } from '../../support/test-database.js';

let database: DatabaseHandle;
let app: INestApplication;
let worker: WorkflowWorker;
let backend: Server;
let backendUrl: string;
/** Queries the fake backends received, by path. */
const received: Array<{ path: string; params: URLSearchParams; authorization?: string }> = [];

const NOW_NANOS = BigInt(Date.now()) * 1_000_000n;

/** One server playing Prometheus (with basic auth), Loki and Tempo. */
function fakeBackends(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://x');
  received.push({
    path: url.pathname,
    params: url.searchParams,
    authorization: req.headers.authorization,
  });
  const json = (body: unknown, status = 200) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  };
  if (url.pathname.startsWith('/prom/')) {
    const expected = `Basic ${Buffer.from('forgeflow:prom-pass').toString('base64')}`;
    if (req.headers.authorization !== expected) return json({ error: 'unauthorized' }, 401);
  }
  switch (url.pathname) {
    case '/prom/api/v1/query':
      return json({ status: 'success', data: { resultType: 'vector', result: [] } });
    case '/prom/api/v1/query_range': {
      const start = Number(url.searchParams.get('start'));
      return json({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            {
              metric: { job: 'shop' },
              values: [
                [start, '0.5'],
                [start + 60, '7.25'],
              ],
            },
          ],
        },
      });
    }
    case '/loki/api/v1/labels':
      return json({ status: 'success', data: ['app', 'level'] });
    case '/loki/api/v1/query_range':
      return json({
        status: 'success',
        data: {
          resultType: 'streams',
          result: [
            {
              stream: { app: 'shop', level: 'error' },
              values: [
                [String(NOW_NANOS), 'checkout failed token=abc123secret'],
                [String(NOW_NANOS - 1_000_000_000n), 'retrying payment'],
              ],
            },
          ],
        },
      });
    case '/tempo/api/search/tags':
      return json({ tagNames: ['service.name'] });
    case '/tempo/api/search':
      return json({
        traces: [
          {
            traceID: 'aa11',
            rootServiceName: 'shop',
            rootTraceName: 'POST /checkout',
            startTimeUnixNano: String(NOW_NANOS),
            durationMs: 1200,
          },
        ],
      });
    case '/tempo/api/traces/aa11':
      return json({
        batches: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    spanId: 'r',
                    name: 'POST /checkout',
                    startTimeUnixNano: String(NOW_NANOS),
                    endTimeUnixNano: String(NOW_NANOS + 1_200_000_000n),
                    status: { code: 2 },
                  },
                ],
              },
            ],
          },
        ],
      });
    default:
      return json({ error: 'not found' }, 404);
  }
}

beforeAll(async () => {
  database = createDatabase(testOwnerDatabaseUrl(), { max: 3 });
  backend = createServer(fakeBackends);
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  backendUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
  // The fake backends listen on loopback: allow that address, and only it, besides public ones.
  app = await createApp(envFor({ SECRET_ENCRYPTION_KEYS: ROTATED_KEYRING }), {
    addressPolicy: (address) => address === '127.0.0.1' || isPublicAddress(address),
  });
  await app.init();
  // Investigations run as workflows (the incident-investigation workflow, Phase 5).
  worker = new WorkflowWorker({
    pool: app.get<DatabaseHandle>(DATABASE).pool,
    workflows: [app.get(InvestigationWorkflowService).workflow as never],
    pollIntervalMs: 100,
    retentionDays: null,
  });
});

afterAll(async () => {
  await app.close();
  await database.close();
  await new Promise((resolve) => backend.close(resolve));
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Setup {
  owner: SignedIn;
  organizationId: string;
  project: Project;
  api: (method: 'get' | 'post' | 'patch' | 'delete', path: string, user?: SignedIn) => request.Test;
}

async function setup(): Promise<Setup> {
  const owner = await verifiedUser(app, database);
  const organization = await createOrganization(app, owner);
  const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, user = owner) => {
    const http = client(app);
    return http[method](`/api/v1/organizations/${organization.id}${path}`).set(
      'Authorization',
      bearer(user),
    );
  };
  const project = (await api('post', '/projects').send({ name: 'Shop' }).expect(201)).body
    .data as Project;
  return { owner, organizationId: organization.id, project, api };
}

async function datasource(s: Setup, body: Record<string, unknown>): Promise<Datasource> {
  return (await s.api('post', '/telemetry/datasources').send(body).expect(201)).body
    .data as Datasource;
}

/** Prometheus, Loki and Tempo datasources on the fake backends. */
async function datasources(s: Setup) {
  return {
    prometheus: await datasource(s, {
      kind: 'prometheus',
      name: 'Prometheus',
      url: `${backendUrl}/prom`,
      auth: 'basic',
      username: 'forgeflow',
      password: 'prom-pass',
    }),
    loki: await datasource(s, { kind: 'loki', name: 'Loki', url: backendUrl }),
    tempo: await datasource(s, {
      kind: 'tempo',
      name: 'Tempo',
      url: `${backendUrl}/tempo`,
      traceUrlTemplate: 'https://grafana.example.com/explore?trace={traceId}',
    }),
  };
}

async function template(s: Setup, body: Record<string, unknown>): Promise<QueryTemplate> {
  return (await s.api('post', `/projects/${s.project.id}/query-templates`).send(body).expect(201))
    .body.data as QueryTemplate;
}

async function openIncident(s: Setup): Promise<Incident> {
  const res = await s
    .api('post', '/incidents')
    .send({ title: 'Checkout is failing', severity: 'high', projectId: s.project.id })
    .expect(201);
  return res.body.data as Incident;
}

/** Runs the worker until the incident's latest investigation is finished. */
async function finished(s: Setup, incidentId: string): Promise<Investigation> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    await worker.runOnce();
    const res = await s.api('get', `/incidents/${incidentId}/investigations/latest`).expect(200);
    const investigation = res.body.data as Investigation | null;
    if (investigation && (investigation.status === 'done' || investigation.status === 'failed')) {
      return investigation;
    }
    if (Date.now() > deadline) throw new Error('timed out waiting for the investigation');
    await sleep(50);
  }
}

describe('datasources', () => {
  it('are created with a write-only credential, tested, changed and deleted', async () => {
    const s = await setup();
    const { prometheus } = await datasources(s);
    expect(prometheus).toMatchObject({
      kind: 'prometheus',
      auth: 'basic',
      username: 'forgeflow',
      hasSecret: true,
      status: 'active',
    });
    expect(JSON.stringify(prometheus)).not.toContain('prom-pass');

    const ok = await s.api('post', `/telemetry/datasources/${prometheus.id}/test`).expect(200);
    expect(ok.body.data).toMatchObject({ ok: true, message: 'Prometheus answered a test query.' });

    // A wrong password: the test says so, without the password.
    await s
      .api('patch', `/telemetry/datasources/${prometheus.id}`)
      .send({ password: 'wrong-pass' })
      .expect(200);
    const denied = await s.api('post', `/telemetry/datasources/${prometheus.id}/test`).expect(200);
    expect(denied.body.data).toEqual({
      ok: false,
      message: 'It refused the credentials (401).',
      reason: 'http_status',
      latencyMs: null,
    });

    // Switching to no authentication revokes the stored password.
    const none = await s
      .api('patch', `/telemetry/datasources/${prometheus.id}`)
      .send({ auth: 'none', name: 'Prom (open)' })
      .expect(200);
    expect(none.body.data).toMatchObject({ auth: 'none', username: null, hasSecret: false });
    // …and basic again needs a password.
    const missing = await s
      .api('patch', `/telemetry/datasources/${prometheus.id}`)
      .send({ auth: 'basic', username: 'forgeflow' })
      .expect(400);
    expect(missing.body.error.details).toEqual([
      { path: 'password', message: 'basic authentication needs a password' },
    ]);

    const list = (await s.api('get', '/telemetry/datasources').expect(200)).body
      .data as Datasource[];
    // By kind, then name.
    expect(list.map((d) => d.name)).toEqual(['Loki', 'Prom (open)', 'Tempo']);

    await s.api('delete', `/telemetry/datasources/${prometheus.id}`).expect(204);
    await s.api('get', `/telemetry/datasources/${prometheus.id}`).expect(404);

    const audit = (await s.api('get', '/audit-logs').expect(200)).body.data.entries as Array<{
      action: string;
      metadata: Record<string, unknown>;
    }>;
    expect(audit.map((e) => e.action)).toEqual(
      expect.arrayContaining(['datasource.created', 'datasource.updated', 'datasource.deleted']),
    );
    expect(JSON.stringify(audit)).not.toMatch(/prom-pass|wrong-pass/);
  });

  it('refuse URLs inside the network (SSRF), and credentials in the URL', async () => {
    const s = await setup();
    for (const url of [
      'http://10.0.0.5:9090',
      'http://169.254.169.254/latest',
      'http://[::1]:9090',
      'http://localhost:9090',
      'http://prometheus:9090',
      'http://grafana.internal',
    ]) {
      const res = await s
        .api('post', '/telemetry/datasources')
        .send({ kind: 'prometheus', name: 'x', url })
        .expect(400);
      expect([url, res.body.error.details[0].path]).toEqual([url, 'url']);
    }
    const res = await s
      .api('post', '/telemetry/datasources')
      .send({ kind: 'loki', name: 'x', url: 'https://user:pass@logs.example.com' })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('refuse a name another integration of the organization has, in any case', async () => {
    const s = await setup();
    const prom = await datasource(s, { kind: 'prometheus', name: 'Metrics', url: backendUrl });
    const logs = await datasource(s, { kind: 'loki', name: 'Logs', url: backendUrl });
    const taken = await s
      .api('post', '/telemetry/datasources')
      .send({ kind: 'tempo', name: 'METRICS', url: backendUrl })
      .expect(409);
    expect(taken.body.error).toMatchObject({ code: 'NAME_TAKEN', details: { field: 'name' } });
    // Renaming onto another's name too; the rename changed nothing.
    await s.api('patch', `/telemetry/datasources/${logs.id}`).send({ name: 'metrics' }).expect(409);
    const names = (await s.api('get', '/telemetry/datasources').expect(200)).body.data.map(
      (d: Datasource) => d.name,
    );
    expect(names.sort()).toEqual(['Logs', 'Metrics']);
    // Alert sources share the namespace: they are integrations too.
    await s
      .api('post', '/alerting/integrations')
      .send({ name: prom.name, kind: 'webhook' })
      .expect(409);
  });

  it('are managed by managers only, and stay in their organization', async () => {
    const s = await setup();
    const member = await verifiedUser(app, database);
    await addMember(database, s.organizationId, member, 'member');
    const { loki } = await datasources(s);
    await s.api('get', '/telemetry/datasources', member).expect(200);
    await s
      .api('post', '/telemetry/datasources', member)
      .send({ kind: 'loki', name: 'x', url: 'https://logs.example.com' })
      .expect(403);
    await s.api('post', `/telemetry/datasources/${loki.id}/test`, member).expect(403);

    const other = await setup();
    await other.api('get', `/telemetry/datasources/${loki.id}`).expect(404);
    await other.api('post', `/telemetry/datasources/${loki.id}/test`).expect(404);
    await other.api('delete', `/telemetry/datasources/${loki.id}`).expect(404);
  });
});

describe('query templates', () => {
  it('need a datasource of their kind in the organization, and known placeholders', async () => {
    const s = await setup();
    const { prometheus, loki } = await datasources(s);
    const metric = await template(s, {
      kind: 'metric',
      name: 'Error rate',
      query: 'sum(rate(errors_total{job="{{label.job}}"}[5m]))',
      datasourceId: prometheus.id,
    });
    expect(metric).toMatchObject({
      position: 0,
      datasource: { id: prometheus.id, name: 'Prometheus', kind: 'prometheus' },
    });

    const wrongKind = await s
      .api('post', `/projects/${s.project.id}/query-templates`)
      .send({ kind: 'log', name: 'x', query: '{app="x"}', datasourceId: prometheus.id })
      .expect(400);
    expect(wrongKind.body.error.details).toEqual([
      { path: 'datasourceId', message: 'A log template needs a loki datasource.' },
    ]);
    const typo = await s
      .api('post', `/projects/${s.project.id}/query-templates`)
      .send({ kind: 'log', name: 'x', query: '{app="{{labels.app}}"}', datasourceId: loki.id })
      .expect(400);
    expect(typo.body.error.details[0].path).toBe('query');

    const other = await setup();
    const { loki: foreign } = await datasources(other);
    await s
      .api('post', `/projects/${s.project.id}/query-templates`)
      .send({ kind: 'log', name: 'x', query: '{app="x"}', datasourceId: foreign.id })
      .expect(400);
    await other.api('get', `/projects/${s.project.id}/query-templates`).expect(404);

    const renamed = await s
      .api('patch', `/projects/${s.project.id}/query-templates/${metric.id}`)
      .send({ name: 'Errors', position: 3 })
      .expect(200);
    expect(renamed.body.data).toMatchObject({ name: 'Errors', position: 3 });
    await s.api('delete', `/projects/${s.project.id}/query-templates/${metric.id}`).expect(204);
    expect((await s.api('get', `/projects/${s.project.id}/query-templates`)).body.data).toEqual([]);
  });
});

describe('investigations', () => {
  it('gather bounded, redacted evidence when an incident opens', async () => {
    const s = await setup();
    const { prometheus, loki, tempo } = await datasources(s);
    await template(s, {
      kind: 'metric',
      name: 'Errors',
      query: 'sum(rate(errors_total{project="{{project}}"}[5m]))',
      datasourceId: prometheus.id,
    });
    await template(s, {
      kind: 'log',
      name: 'Error logs',
      query: '{app="shop"} |= "error"',
      datasourceId: loki.id,
    });
    await template(s, {
      kind: 'trace',
      name: 'Slow checkouts',
      query: '{ resource.service.name = "shop" && duration > 1s }',
      datasourceId: tempo.id,
    });
    // A manual incident has no alert: this one cannot run.
    await template(s, {
      kind: 'log',
      name: 'Alert logs',
      query: '{alertname="{{alertname}}"}',
      datasourceId: loki.id,
    });

    const incident = await openIncident(s);
    const investigation = await finished(s, incident.id);
    expect(investigation).toMatchObject({
      incidentId: incident.id,
      status: 'done',
      trigger: 'incident_opened',
      error: null,
    });
    expect(investigation.evidence.map((e) => [e.kind, e.status])).toEqual([
      ['deployment', 'empty'],
      ['metric', 'ok'],
      ['log', 'ok'],
      ['trace', 'ok'],
      ['log', 'error'],
    ]);
    const [, metric, logs, traces, notRun] = investigation.evidence;
    expect(metric!.query).toBe('sum(rate(errors_total{project="Shop"}[5m]))');
    expect(metric!.datasource).toEqual({ id: prometheus.id, name: 'Prometheus' });
    expect((metric!.data as MetricData).series[0]!.points.map((p) => p[1])).toEqual([0.5, 7.25]);
    expect((logs!.data as LogData).lines.map((l) => l.line)).toEqual([
      'checkout failed token=[REDACTED]',
      'retrying payment',
    ]);
    expect((traces!.data as TraceData).traces[0]).toMatchObject({
      traceId: 'aa11',
      rootService: 'shop',
      url: 'https://grafana.example.com/explore?trace=aa11',
      spans: [{ name: 'POST /checkout', error: true, depth: 0, durationMs: 1200 }],
    });
    expect(notRun!.note).toBe('Not run: this incident has no value for {{alertname}}.');

    // The window: from 30 minutes before the incident started.
    const started = new Date(incident.startedAt).getTime();
    expect(new Date(investigation.windowStart).getTime()).toBe(started - 30 * 60_000);
    const range = received.find((r) => r.path === '/prom/api/v1/query_range');
    expect(Number(range!.params.get('start'))).toBeCloseTo((started - 30 * 60_000) / 1000, 0);
  });

  it('do not depend on the datasources being up, and are refused while one runs', async () => {
    const s = await setup();
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const down = await datasource(s, {
      kind: 'prometheus',
      name: 'Down',
      url: `http://127.0.0.1:${port}`,
    });
    await template(s, { kind: 'metric', name: 'Up', query: 'up', datasourceId: down.id });

    const incident = await openIncident(s);
    // Right after opening, the first investigation is pending: asking again is refused.
    const busy = await s.api('post', `/incidents/${incident.id}/investigations`).expect(409);
    expect(busy.body.error.code).toBe('CONFLICT');

    const first = await finished(s, incident.id);
    expect(first.status).toBe('done');
    expect(first.evidence[1]).toMatchObject({
      kind: 'metric',
      status: 'error',
      data: null,
      note: 'The connection was refused.',
    });
    const [row] = await database.db.select().from(incidents).where(eq(incidents.id, incident.id));
    expect(row!.status).toBe('open');

    // Asked again by a member: a new investigation, audited.
    const member = await verifiedUser(app, database);
    const viewer = await verifiedUser(app, database);
    await addMember(database, s.organizationId, member, 'member');
    await addMember(database, s.organizationId, viewer, 'viewer');
    await s.api('post', `/incidents/${incident.id}/investigations`, viewer).expect(403);
    const again = await s
      .api('post', `/incidents/${incident.id}/investigations`, member)
      .expect(202);
    expect(again.body.data).toMatchObject({ status: 'pending', trigger: 'manual' });
    expect(again.body.data.requestedBy.id).toBe(member.body.user.id);
    const second = await finished(s, incident.id);
    expect(second.id).toBe(again.body.data.id);

    const audit = (await s.api('get', '/audit-logs').expect(200)).body.data.entries as Array<{
      action: string;
    }>;
    expect(audit.map((e) => e.action)).toContain('investigation.requested');

    // Evidence is never rewritten.
    const [evidence] = await database.db
      .select()
      .from(aiEvidence)
      .where(eq(aiEvidence.investigationId, second.id));
    expect(evidence).toBeDefined();
  }, 90_000);

  it('fail, and can be gathered again, when cancelled before they begin', async () => {
    const s = await setup();
    const incident = await openIncident(s);
    const latest = (
      await s.api('get', `/incidents/${incident.id}/investigations/latest`).expect(200)
    ).body.data as Investigation;
    // Cancelled from the Workflow page before any worker took the run: no step has run yet.
    await s
      .api('post', `/workflows/runs/${encodeURIComponent(`investigation:${latest.id}`)}/cancel`)
      .send({ reason: 'not needed' })
      .expect(204);
    const failed = await finished(s, incident.id);
    expect(failed).toMatchObject({
      id: latest.id,
      status: 'failed',
      error: 'Gathering the evidence was cancelled.',
    });
    // Not stuck as "in progress": a new gathering is accepted.
    await s.api('post', `/incidents/${incident.id}/investigations`).expect(202);
  });

  it('stay in their organization', async () => {
    const s = await setup();
    const incident = await openIncident(s);
    const other = await setup();
    await other.api('get', `/incidents/${incident.id}/investigations/latest`).expect(404);
    await other.api('post', `/incidents/${incident.id}/investigations`).expect(404);
    const outsider = await verifiedUser(app, database);
    await s.api('get', `/incidents/${incident.id}/investigations/latest`, outsider).expect(404);
    const rows = await database.db
      .select()
      .from(investigations)
      .where(eq(investigations.incidentId, incident.id));
    expect(rows).toHaveLength(1);
  });
});
