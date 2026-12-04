import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  FINAL_RECOMMENDATION_STATUSES,
  type ActionWebhook,
  type AutomationRun,
  type AutomationSettings,
  type CreatedActionWebhook,
  type IncidentDetail,
  type OrganizationRole,
  type Project,
  type RecommendationDetail,
  type RecommendationPage,
  type RecommendationPreview,
  type RemediationAction,
} from '@forgeflow/contracts';
import {
  approvalRequests,
  createDatabase,
  deployments,
  notificationDeliveries,
  platformFlags,
  repositories,
  simulatedExecutions,
  type DatabaseHandle,
} from '@forgeflow/database';
import { WorkflowWorker } from '@forgeflow/workflow-engine';
import { and, eq, sql } from 'drizzle-orm';
import type request from 'supertest';
import { createApp } from '../../../src/app.factory.js';
import { DATABASE } from '../../../src/common/constants/injection-tokens.js';
import { isPublicAddress } from '../../../src/common/utils/address-policy.util.js';
import {
  REMEDIATION_QUEUE,
  remediationRunId,
} from '../../../src/common/workflows/remediation.workflow.js';
import { IntegrationsService } from '../../../src/modules/integrations/integrations.service.js';
import { RemediationWorkflowService } from '../../../src/modules/remediation/remediation-workflow.service.js';
import { FakeGithubApp } from '../../support/fake-github-app.js';
import { githubAppEnv } from '../../support/github-app.js';
import { uniqueNumber } from '../../support/github-fixtures.js';
import {
  APP_ORIGIN,
  bearer,
  client,
  envFor,
  JWT_SECRET,
  ROTATED_KEYRING,
  ROTATED_KEYS,
  type SignedIn,
} from '../../support/http.js';
import { addMember, createOrganization, verifiedUser } from '../../support/organizations.js';
import { pgErrorCode, testDatabaseUrl, testOwnerDatabaseUrl } from '../../support/test-database.js';

// Phase 6: remediation. Required tests: #3 (concurrent approvals move the approval once) and #6
// (a failed rollback leaves the incident open), a workflow-worker killed while the run waits and
// while it executes, idempotent votes, the allowlist, permissions and the kill switch checked
// again before executing, and approvals that expire.

let database: DatabaseHandle;
let app: INestApplication;
let worker: WorkflowWorker;
let github: FakeGithubApp;
let receiver: Server;
let receiverUrl: string;
const children = new Set<ChildProcess>();

/** What the fake deploy receiver got at one webhook path, and how it answers. */
interface Hook {
  secret: string;
  /** Statuses for the next requests, in order; 202 once they are used up. */
  answers: number[];
  received: Array<{
    headers: IncomingHttpHeaders;
    body: Record<string, unknown>;
    /** The X-ForgeFlow-Signature is the HMAC of "<timestamp>.<body>" under the secret. */
    signed: boolean;
  }>;
}
const hooks = new Map<string, Hook>();
/** The status each /health/… path answers (200 unless set). */
const health = new Map<string, number>();

/** One server playing the deploy webhooks' receiver and the service's health endpoint. */
function startReceiver(): Server {
  return createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (path.startsWith('/health/')) {
        res.statusCode = health.get(path) ?? 200;
        res.end('ok');
        return;
      }
      const hook = hooks.get(path);
      if (!hook) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const timestamp = String(req.headers['x-forgeflow-timestamp'] ?? '');
      const expected = `sha256=${createHmac('sha256', hook.secret).update(`${timestamp}.${raw}`).digest('hex')}`;
      hook.received.push({
        headers: req.headers,
        body: JSON.parse(raw) as Record<string, unknown>,
        signed: req.headers['x-forgeflow-signature'] === expected,
      });
      res.statusCode = hook.answers.shift() ?? 202;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ accepted: res.statusCode < 300 }));
    });
  });
}

beforeAll(async () => {
  database = createDatabase(testOwnerDatabaseUrl(), { max: 3 });
  github = await new FakeGithubApp().start();
  receiver = startReceiver();
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  // The receiver listens on loopback: allow that address, and only it, besides public ones.
  app = await createApp(
    envFor({ ...githubAppEnv(github.url), SECRET_ENCRYPTION_KEYS: ROTATED_KEYRING }),
    { addressPolicy: (address) => address === '127.0.0.1' || isPublicAddress(address) },
  );
  await app.init();
  // Driven by the tests (runOnce), on the remediation queue only.
  worker = new WorkflowWorker({
    pool: app.get<DatabaseHandle>(DATABASE).pool,
    workflows: [app.get(RemediationWorkflowService).workflow as never],
    queues: [REMEDIATION_QUEUE],
    pollIntervalMs: 100,
    retentionDays: null,
  });
});

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL');
  await app.close();
  await github.stop();
  await new Promise((resolve) => receiver.close(resolve));
  await database.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const FINAL = new Set<string>(FINAL_RECOMMENDATION_STATUSES);
/** Health checked at once, one time: no waiting in tests. */
const QUICK_CHECK = { initialDelaySeconds: 0, intervalSeconds: 10, checks: 1 };

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
type EnvironmentName = 'development' | 'staging' | 'production';

interface Setup {
  owner: SignedIn;
  organizationId: string;
  project: Project;
  environmentId: (name: EnvironmentName) => string;
  api: (method: Method, path: string, user?: SignedIn) => request.Test;
  /** A new verified user, added to the organization with `role`. */
  member: (role: OrganizationRole) => Promise<SignedIn>;
}

/** An organization (its owner signed in) with one project and its default environments. */
async function setup(): Promise<Setup> {
  const owner = await verifiedUser(app, database);
  const organization = await createOrganization(app, owner);
  const api = (method: Method, path: string, user = owner) => {
    const http = client(app);
    return http[method](`/api/v1/organizations/${organization.id}${path}`).set(
      'Authorization',
      bearer(user),
    );
  };
  const project = (await api('post', '/projects').send({ name: 'Shop' }).expect(201)).body
    .data as Project;
  return {
    owner,
    organizationId: organization.id,
    project,
    environmentId: (name) => project.environments.find((e) => e.name === name)!.id,
    api,
    member: async (role) => {
      const user = await verifiedUser(app, database);
      await addMember(database, organization.id, user, role);
      return user;
    },
  };
}

/** A deployment of `version` to the environment, as the report API records one. */
async function deployed(
  s: Setup,
  environment: EnvironmentName,
  version: string,
  status: 'success' | 'failure' = 'success',
) {
  const [row] = await database.db
    .insert(deployments)
    .values({
      organizationId: s.organizationId,
      projectId: s.project.id,
      environmentId: s.environmentId(environment),
      source: 'api',
      kind: 'deployment',
      externalId: randomUUID(),
      environmentName: environment,
      ref: 'main',
      sha: randomUUID().replaceAll('-', '').padEnd(40, '0'),
      version,
      status,
      statusAt: new Date(),
    })
    .returning();
  return row!;
}

async function incident(s: Setup, environment: EnvironmentName = 'production') {
  const res = await s
    .api('post', '/incidents')
    .send({
      title: 'Checkout is failing',
      severity: 'high',
      projectId: s.project.id,
      environmentId: s.environmentId(environment),
    })
    .expect(201);
  return res.body.data as { id: string; status: string };
}

async function incidentDetail(s: Setup, incidentId: string): Promise<IncidentDetail> {
  return (await s.api('get', `/incidents/${incidentId}`).expect(200)).body.data as IncidentDetail;
}

async function action(s: Setup, body: Record<string, unknown>): Promise<RemediationAction> {
  const res = await s.api('post', `/projects/${s.project.id}/remediation-actions`).send(body);
  expect([res.status, res.body.error]).toEqual([201, undefined]);
  return res.body.data as RemediationAction;
}

/** A rollback that changes nothing anywhere (succeeds unless configured otherwise). */
function simulated(
  s: Setup,
  config: Record<string, unknown> = {},
  environment: EnvironmentName = 'production',
): Promise<RemediationAction> {
  return action(s, {
    environmentId: s.environmentId(environment),
    name: `Simulated rollback ${randomUUID().slice(0, 8)}`,
    type: 'rollback_deployment',
    adapter: 'simulated',
    config,
    verification: { kind: 'alerts_cleared', ...QUICK_CHECK },
  });
}

/** An action webhook pointing at the fake receiver, which learns its signing secret. */
async function webhook(s: Setup, answers: number[] = []) {
  const path = `/hooks/${randomUUID()}`;
  const res = await s
    .api('post', '/automation/webhooks')
    .send({ name: `Deployer ${path.slice(7, 15)}`, url: `${receiverUrl}${path}` })
    .expect(201);
  const created = res.body.data as CreatedActionWebhook;
  const hook: Hook = { secret: created.signingSecret, answers, received: [] };
  hooks.set(path, hook);
  return { webhook: created.webhook, hook };
}

/** A webhook rollback of production, checked by a GET of a /health path of the receiver. */
async function webhookRollback(s: Setup, deployer: ActionWebhook, healthStatus = 200) {
  const healthPath = `/health/${randomUUID()}`;
  health.set(healthPath, healthStatus);
  return action(s, {
    environmentId: s.environmentId('production'),
    name: 'Roll back',
    type: 'rollback_deployment',
    adapter: 'webhook',
    config: { webhookId: deployer.id, payload: { service: 'shop' }, timeoutSeconds: 5 },
    verification: { kind: 'http', url: `${receiverUrl}${healthPath}`, ...QUICK_CHECK },
  });
}

async function propose(
  s: Setup,
  incidentId: string,
  actionId: string,
  parameters: Record<string, unknown>,
  user = s.owner,
): Promise<RecommendationDetail> {
  const res = await s
    .api('post', `/incidents/${incidentId}/recommendations`, user)
    .send({ actionId, parameters, rationale: 'Errors started with the last deploy.' });
  expect([res.status, res.body.error]).toEqual([201, undefined]);
  return res.body.data as RecommendationDetail;
}

function vote(
  s: Setup,
  recommendationId: string,
  user: SignedIn,
  decision: 'approve' | 'reject' = 'approve',
  key: string = randomUUID(),
): request.Test {
  return s
    .api('post', `/recommendations/${recommendationId}/${decision}`, user)
    .set('Idempotency-Key', key);
}

async function approveBy(s: Setup, recommendationId: string, users: SignedIn[]): Promise<void> {
  for (const user of users) await vote(s, recommendationId, user).send({}).expect(200);
}

async function detail(s: Setup, recommendationId: string): Promise<RecommendationDetail> {
  return (await s.api('get', `/recommendations/${recommendationId}`).expect(200)).body
    .data as RecommendationDetail;
}

async function auditActions(s: Setup): Promise<string[]> {
  const res = await s.api('get', '/audit-logs?limit=100').expect(200);
  return (res.body.data.entries as Array<{ action: string }>).map((e) => e.action);
}

async function runStatus(runId: string): Promise<{ status: string; output: unknown }> {
  const result = await database.db.execute<{ status: string; output: unknown }>(
    sql`select status, output from wf.runs where id = ${runId}`,
  );
  return result.rows[0] ?? { status: 'missing', output: null };
}

/**
 * Makes a run that sleeps (a health check interval, a look at a GitHub run) or waits out a
 * retry's backoff due now: this run alone (wf.clock would move every test's runs).
 */
async function wake(runId: string): Promise<void> {
  await database.db.execute(sql`
    update wf.steps set wake_at = wf.now()
     where run_id = ${runId} and kind in ('sleep', 'step') and status = 'scheduled'
       and wake_at > wf.now()
       and exists (select 1 from wf.runs r
                    where r.id = ${runId} and r.status in ('sleeping', 'pending'))`);
  await database.db.execute(sql`
    update wf.runs set available_at = wf.now()
     where id = ${runId} and status in ('sleeping', 'pending') and available_at > wf.now()`);
}

/** The time a run waits for a signal runs out now. */
async function timeOut(runId: string): Promise<void> {
  await database.db.execute(sql`
    update wf.steps set wake_at = wf.now()
     where run_id = ${runId} and kind = 'signal' and status = 'scheduled'`);
  await database.db.execute(sql`
    update wf.runs set available_at = wf.now() where id = ${runId} and status = 'waiting'`);
}

/** Runs the worker, waking the run's sleeps at once, until `done` holds for what `look` sees. */
async function drive<T>(
  runId: string,
  look: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await worker.runOnce();
    await wake(runId);
    const value = await look();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`Timed out: ${JSON.stringify(value).slice(0, 1000)}`);
    }
    await sleep(50);
  }
}

/** Runs the worker until the recommendation's workflow has ended. */
async function finished(s: Setup, recommendationId: string) {
  const runId = remediationRunId(recommendationId);
  const run = await drive(
    runId,
    () => runStatus(runId),
    (r) => ['completed', 'failed', 'cancelled'].includes(r.status),
  );
  return { run, recommendation: await detail(s, recommendationId) };
}

async function executionsOf(s: Setup, key: string) {
  return database.db
    .select()
    .from(simulatedExecutions)
    .where(
      and(
        eq(simulatedExecutions.organizationId, s.organizationId),
        eq(simulatedExecutions.idempotencyKey, key),
      ),
    );
}

describe('the allowlist of actions', () => {
  it('is configured per environment by managers, and checked against what it points to', async () => {
    const s = await setup();
    const member = await s.member('member');
    const deployer = await webhook(s);
    const base = {
      environmentId: s.environmentId('production'),
      name: 'Roll back',
      type: 'rollback_deployment',
      adapter: 'webhook',
      config: { webhookId: deployer.webhook.id, payload: { service: 'shop' } },
      verification: { kind: 'http', url: `${receiverUrl}/health/shop`, ...QUICK_CHECK },
    };
    const created = await action(s, base);
    expect(created).toMatchObject({
      projectId: s.project.id,
      environment: { id: s.environmentId('production'), name: 'production', protected: true },
      type: 'rollback_deployment',
      adapter: 'webhook',
      config: { webhookId: deployer.webhook.id, payload: { service: 'shop' }, timeoutSeconds: 30 },
      enabled: true,
      via: deployer.webhook.name,
    });
    const path = `/projects/${s.project.id}/remediation-actions`;
    const taken = await s.api('post', path).send(base).expect(409);
    expect(taken.body.error.code).toBe('NAME_TAKEN');

    const refused = async (body: Record<string, unknown>, field: string) => {
      const res = await s.api('post', path).send(body).expect(400);
      expect([field, res.body.error.details[0].path]).toEqual([field, field]);
    };
    // Off the allowlist: an action ForgeFlow does not have, an adapter that does not carry it out.
    await refused({ ...base, name: 'x', type: 'run_script' }, 'type');
    await refused(
      { ...base, name: 'x', type: 'call_webhook', adapter: 'github_actions' },
      'adapter',
    );
    // What it points to: another organization's webhook, a repository not mapped to the project,
    // a workflow that is not a workflow file, a health URL inside the network.
    const other = await setup();
    const foreign = await webhook(other);
    await refused(
      { ...base, name: 'x', config: { webhookId: foreign.webhook.id } },
      'config.webhookId',
    );
    const github = { repositoryId: randomUUID(), workflow: 'rollback.yml', ref: 'main' };
    await refused(
      { ...base, name: 'x', adapter: 'github_actions', config: github },
      'config.repositoryId',
    );
    await refused(
      { ...base, name: 'x', adapter: 'github_actions', config: { ...github, workflow: 'run.sh' } },
      'config.workflow',
    );
    await refused(
      {
        ...base,
        name: 'x',
        verification: { kind: 'http', url: 'http://10.0.0.5/health', ...QUICK_CHECK },
      },
      'verification.url',
    );
    await refused(
      {
        ...base,
        name: 'x',
        verification: {
          kind: 'prometheus',
          datasourceId: randomUUID(),
          query: 'up',
          ...QUICK_CHECK,
        },
      },
      'verification.datasourceId',
    );

    // Managers configure; everyone reads; other organizations see nothing.
    await s.api('get', path, member).expect(200);
    await s
      .api('post', path, member)
      .send({ ...base, name: 'y' })
      .expect(403);
    await other.api('get', path).expect(404);
    await other.api('patch', `${path}/${created.id}`).send({ enabled: false }).expect(404);

    // The webhook cannot go while an action sends to it.
    const busy = await s.api('delete', `/automation/webhooks/${deployer.webhook.id}`).expect(409);
    expect(busy.body.error).toMatchObject({ code: 'IN_USE', details: { actions: ['Roll back'] } });
    const off = await s.api('patch', `${path}/${created.id}`).send({ enabled: false }).expect(200);
    expect((off.body.data as RemediationAction).enabled).toBe(false);
    await s.api('delete', `${path}/${created.id}`).expect(204);
    await s.api('delete', `/automation/webhooks/${deployer.webhook.id}`).expect(204);
    expect(await s.api('get', path).expect(200)).toMatchObject({ body: { data: [] } });

    expect(await auditActions(s)).toEqual(
      expect.arrayContaining([
        'action_webhook.created',
        'remediation_action.created',
        'remediation_action.updated',
        'remediation_action.deleted',
        'action_webhook.deleted',
      ]),
    );
    // The signing secret is shown once, never stored in the clear or logged.
    expect(JSON.stringify(await s.api('get', '/audit-logs').expect(200))).not.toContain(
      deployer.hook.secret,
    );
    const listed = (await s.api('get', '/automation/webhooks').expect(200)).body.data;
    expect(JSON.stringify(listed)).not.toContain(deployer.hook.secret);
  });

  it('refuses a proposal of anything it does not allow, for this environment', async () => {
    const s = await setup();
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const broken = await deployed(s, 'production', 'v1.4.3', 'failure');
    const stagingBuild = await deployed(s, 'staging', 'v1.5.0');
    const rollback = await simulated(s);
    const stagingRollback = await simulated(s, {}, 'staging');
    const open = await incident(s);
    const refuse = async (body: Record<string, unknown>, field: string) => {
      const res = await s
        .api('post', `/incidents/${open.id}/recommendations`)
        .send(body)
        .expect(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: field }],
      });
      return res.body.error.details[0].message as string;
    };
    // A parameter the action does not take (a command, say) is refused, not passed along.
    expect(
      await refuse(
        { actionId: rollback.id, parameters: { deploymentId: v1.id, command: 'rm -rf /' } },
        'parameters',
      ),
    ).toContain('command');
    await refuse({ actionId: rollback.id, parameters: {} }, 'parameters.deploymentId');
    // Only a deployment of this environment that succeeded.
    for (const deploymentId of [randomUUID(), broken.id, stagingBuild.id]) {
      await refuse(
        { actionId: rollback.id, parameters: { deploymentId } },
        'parameters.deploymentId',
      );
    }
    // Only an action of the incident's environment, of this organization.
    await refuse({ actionId: stagingRollback.id, parameters: { deploymentId: v1.id } }, 'actionId');
    const other = await setup();
    const foreign = await simulated(other);
    await refuse({ actionId: foreign.id, parameters: { deploymentId: v1.id } }, 'actionId');
    // An action turned off.
    await s
      .api('patch', `/projects/${s.project.id}/remediation-actions/${rollback.id}`)
      .send({ enabled: false })
      .expect(200);
    const disabled = await s
      .api('post', `/incidents/${open.id}/recommendations`)
      .send({ actionId: rollback.id, parameters: { deploymentId: v1.id } })
      .expect(409);
    expect(disabled.body.error.code).toBe('ACTION_DISABLED');

    const page = (await s.api('get', '/recommendations').expect(200)).body
      .data as RecommendationPage;
    expect(page).toEqual({ recommendations: [], awaitingApproval: 0, nextCursor: null });
  });
});

describe('proposing and approving', () => {
  it('previews exactly what would be sent, and saves nothing (dry-run)', async () => {
    const s = await setup();
    const viewer = await s.member('viewer');
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const deployer = await webhook(s);
    const rollback = await webhookRollback(s, deployer.webhook);
    const open = await incident(s);
    const body = { actionId: rollback.id, parameters: { deploymentId: v1.id } };

    const res = await s
      .api('post', `/incidents/${open.id}/recommendations/preview`)
      .send(body)
      .expect(200);
    const preview = res.body.data as RecommendationPreview;
    expect(preview.title).toBe('Roll production back to v1.4.2');
    expect(preview.plan).toMatchObject({
      actionType: 'rollback_deployment',
      adapter: 'webhook',
      idempotencyKey: '(assigned when proposed)',
      target: { deploymentId: v1.id, version: 'v1.4.2', ref: 'main', sha: v1.sha },
      request: {
        kind: 'webhook',
        method: 'POST',
        url: deployer.webhook.url,
        headers: {
          'Idempotency-Key': '(assigned when proposed)',
          'X-ForgeFlow-Event': 'remediation.execute',
        },
        body: {
          event: 'remediation.execute',
          action: { type: 'rollback_deployment', name: 'Roll back' },
          organizationId: s.organizationId,
          incident: { id: open.id, title: 'Checkout is failing', severity: 'high' },
          project: { id: s.project.id, name: 'Shop' },
          environment: { id: s.environmentId('production'), name: 'production' },
          target: { deploymentId: v1.id, version: 'v1.4.2' },
          payload: { service: 'shop' },
        },
        timeoutSeconds: 5,
      },
      verification: { kind: 'http', checks: 1 },
    });
    expect(preview.policy).toEqual({
      protected: true,
      requiredApprovals: 2,
      approverRoles: ['owner', 'admin'],
      allowSelfApproval: false,
      approvalTtlMinutes: 60,
      problems: [],
    });
    expect(JSON.stringify(preview)).not.toContain(deployer.hook.secret);

    await s
      .api('post', `/incidents/${open.id}/recommendations/preview`, viewer)
      .send(body)
      .expect(403);
    const page = (await s.api('get', '/recommendations').expect(200)).body
      .data as RecommendationPage;
    expect(page.recommendations).toEqual([]);
    expect(deployer.hook.received).toEqual([]);
  });

  it('moves the approval exactly once when approvers vote at the same moment (test #3)', async () => {
    const s = await setup();
    const admins = await Promise.all([0, 1, 2, 3, 4].map(() => s.member('admin')));
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    expect(proposed).toMatchObject({
      status: 'awaiting_approval',
      title: 'Roll production back to v1.4.2',
      environment: { name: 'production', protected: true },
      requestedBy: { id: s.owner.body.user.id },
      approval: {
        status: 'pending',
        requiredApprovals: 2,
        approvals: 0,
        approverRoles: ['owner', 'admin'],
        version: 1,
      },
      plan: { idempotencyKey: `remediation:${proposed.id}:execute` },
      viewer: { voteProblem: 'self_approval', canCancel: true },
    });
    const listed = (await s.api('get', '/recommendations?active=true').expect(200)).body
      .data as RecommendationPage;
    expect(listed.awaitingApproval).toBe(1);
    expect(listed.recommendations.map((r) => r.id)).toEqual([proposed.id]);

    // Five approvers at once: two votes count, the others find it decided.
    const results = await Promise.all(
      admins.map((admin) => vote(s, proposed.id, admin).send({ comment: 'Go' })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 409, 409, 409]);
    for (const refused of results.filter((r) => r.status === 409)) {
      expect(refused.body.error.code).toBe('APPROVAL_CLOSED');
    }
    const approved = await detail(s, proposed.id);
    expect(approved).toMatchObject({
      status: 'approved',
      approval: { status: 'approved', approvals: 2, version: 3 },
    });
    expect(approved.approval.votes).toHaveLength(2);

    // One transition: once on the timeline and in the audit trail, one signal to the workflow.
    const timeline = (await incidentDetail(s, open.id)).timeline.map((e) => e.type);
    expect(timeline.filter((type) => type === 'remediation.approved')).toHaveLength(1);
    expect(timeline.filter((type) => type === 'remediation.voted')).toHaveLength(1);
    const signals = await database.db.execute<{ n: number }>(
      sql`select count(*)::int as n from wf.signals where run_id = ${remediationRunId(proposed.id)}`,
    );
    expect(signals.rows[0]!.n).toBe(1);
    const audit = await auditActions(s);
    expect(audit.filter((a) => a === 'recommendation.approved')).toHaveLength(1);
    expect(audit.filter((a) => a === 'recommendation.voted')).toHaveLength(2);

    // …and it runs once.
    const { run, recommendation } = await finished(s, proposed.id);
    expect(run.output).toEqual({ status: 'succeeded' });
    expect(recommendation.automationRun).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(await executionsOf(s, `remediation:${proposed.id}:execute`)).toEqual([
      expect.objectContaining({ calls: 1 }),
    ]);
  }, 60_000);

  it('takes one vote per person, and the same request again gives the same answer', async () => {
    const s = await setup();
    const [first, second, member, viewer] = await Promise.all([
      s.member('admin'),
      s.member('admin'),
      s.member('member'),
      s.member('viewer'),
    ]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);
    const { id } = await propose(s, open.id, rollback.id, { deploymentId: v1.id });

    const key = randomUUID();
    const voted = await vote(s, id, first, 'approve', key).send({ comment: 'Looks right' });
    expect(voted.status).toBe(200);
    const replayed = await vote(s, id, first, 'approve', key)
      .send({ comment: 'Looks right' })
      .expect(200);
    expect(replayed.body.data.approval).toEqual(voted.body.data.approval);
    expect(replayed.body.data.approval).toMatchObject({ approvals: 1, version: 2 });
    // The same key for another vote; another key for a second vote.
    const reused = await vote(s, id, first, 'reject', key).send({}).expect(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const twice = await vote(s, id, first).send({}).expect(409);
    expect(twice.body.error.code).toBe('ALREADY_VOTED');
    // No key at all.
    const keyless = await s
      .api('post', `/recommendations/${id}/approve`, second)
      .send({})
      .expect(400);
    expect(keyless.body.error.message).toContain('Idempotency-Key');
    // The proposer, a member on a protected environment, a viewer.
    const own = await vote(s, id, s.owner).send({}).expect(403);
    expect(own.body.error.code).toBe('SELF_APPROVAL_NOT_ALLOWED');
    const notAdmin = await vote(s, id, member).send({}).expect(403);
    expect(notAdmin.body.error.code).toBe('APPROVER_ROLE_REQUIRED');
    expect((await detail(s, id)).approval.votes).toHaveLength(1);
    await vote(s, id, viewer).send({}).expect(403);
    const viewed = (await s.api('get', `/recommendations/${id}`, member).expect(200)).body
      .data as RecommendationDetail;
    expect(viewed.viewer).toEqual({ voteProblem: 'role_not_allowed', canCancel: false });

    const decided = await vote(s, id, second).send({}).expect(200);
    expect(decided.body.data).toMatchObject({
      status: 'approved',
      approval: { approvals: 2, decidedBy: { id: second.body.user.id } },
    });
    // Replayed after the decision: the answer as it is now, and still no second vote.
    const late = await vote(s, id, first, 'approve', key)
      .send({ comment: 'Looks right' })
      .expect(200);
    expect(late.body.data.approval).toMatchObject({ status: 'approved', approvals: 2 });
    const votes = await database.db.execute<{ n: number }>(
      sql`select count(*)::int as n from approval_votes v
            join approval_requests a on a.id = v.approval_request_id
           where a.recommendation_id = ${id}`,
    );
    expect(votes.rows[0]!.n).toBe(2);
    await finished(s, id);
  }, 60_000);

  it('refuses a vote once the approval expired, and nothing runs', async () => {
    const s = await setup();
    const admin = await s.member('admin');
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);

    // Expired before anyone voted: the vote is refused and closes it.
    const early = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await database.db
      .update(approvalRequests)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(approvalRequests.recommendationId, early.id));
    const late = await vote(s, early.id, admin).send({}).expect(409);
    expect(late.body.error.code).toBe('APPROVAL_EXPIRED');
    const first = await finished(s, early.id);
    expect(first.run.output).toEqual({ status: 'expired' });
    expect(first.recommendation).toMatchObject({
      status: 'expired',
      approval: { status: 'expired', approvals: 0, votes: [] },
      automationRun: null,
    });

    // Expired while its workflow waited: the wait runs out and closes it.
    const waiting = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    const runId = remediationRunId(waiting.id);
    await drive(
      runId,
      () => runStatus(runId),
      (r) => r.status === 'waiting',
    );
    await database.db
      .update(approvalRequests)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(approvalRequests.recommendationId, waiting.id));
    // Shown expired at once, before the workflow gets to it.
    expect((await detail(s, waiting.id)).status).toBe('expired');
    await timeOut(runId);
    const second = await finished(s, waiting.id);
    expect(second.run.output).toEqual({ status: 'expired' });
    expect(second.recommendation).toMatchObject({ status: 'expired', automationRun: null });
    const timeline = (await incidentDetail(s, open.id)).timeline.map((e) => e.type);
    expect(timeline.filter((type) => type === 'remediation.expired')).toHaveLength(2);
    expect(await executionsOf(s, `${runId}:execute`)).toEqual([]);
    expect(await auditActions(s)).toContain('recommendation.expired');
  }, 60_000);

  it('is rejected by one rejection, or cancelled, and then nothing runs', async () => {
    const s = await setup();
    const [admin, member] = await Promise.all([s.member('admin'), s.member('member')]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);

    const rejected = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await drive(
      remediationRunId(rejected.id),
      () => runStatus(remediationRunId(rejected.id)),
      (r) => r.status === 'waiting',
    );
    const no = await vote(s, rejected.id, admin, 'reject')
      .send({ comment: 'Not during the sale' })
      .expect(200);
    expect(no.body.data).toMatchObject({
      status: 'rejected',
      statusReason: 'Not during the sale',
      approval: { status: 'rejected', decidedBy: { id: admin.body.user.id } },
    });
    const ended = await finished(s, rejected.id);
    expect(ended.run.output).toEqual({ status: 'rejected' });
    expect(ended.recommendation.automationRun).toBeNull();

    // One at a time per environment: a second proposal waits for the first to end.
    const cancelled = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    const busy = await s
      .api('post', `/incidents/${open.id}/recommendations`)
      .send({ actionId: rollback.id, parameters: { deploymentId: v1.id } })
      .expect(409);
    expect(busy.body.error).toMatchObject({
      code: 'REMEDIATION_IN_PROGRESS',
      details: { recommendationId: cancelled.id },
    });
    // Cancelled by the person who proposed it (not by another member).
    await s.api('post', `/recommendations/${cancelled.id}/cancel`, member).send({}).expect(403);
    const stop = await s
      .api('post', `/recommendations/${cancelled.id}/cancel`)
      .send({ reason: 'Wrong version' })
      .expect(200);
    expect(stop.body.data).toMatchObject({
      status: 'cancelled',
      statusReason: 'Wrong version',
      approval: { status: 'cancelled' },
      viewer: { canCancel: false },
    });
    await s.api('post', `/recommendations/${cancelled.id}/cancel`).send({}).expect(409);
    const voteOnCancelled = await vote(s, cancelled.id, admin).send({}).expect(409);
    expect(voteOnCancelled.body.error.code).toBe('APPROVAL_CLOSED');
    expect((await finished(s, cancelled.id)).run.output).toEqual({ status: 'cancelled' });
    // Its workflow over, the environment is free again.
    const next = await propose(s, open.id, rollback.id, { deploymentId: v1.id }, member);
    expect(next.viewer).toMatchObject({ canCancel: true });
    await s.api('post', `/recommendations/${next.id}/cancel`, member).send({}).expect(200);
    await finished(s, next.id);

    const timeline = (await incidentDetail(s, open.id)).timeline.map((e) => e.type);
    expect(timeline).toEqual(
      expect.arrayContaining(['remediation.rejected', 'remediation.cancelled']),
    );
    const audit = await auditActions(s);
    expect(audit).toEqual(
      expect.arrayContaining(['recommendation.rejected', 'recommendation.cancelled']),
    );
  }, 60_000);

  it('follows the organization’s policy: approvals, self-approval, approvers', async () => {
    const s = await setup();
    const member = await s.member('member');
    const settings = (await s.api('get', '/automation/settings').expect(200)).body
      .data as AutomationSettings;
    expect(settings).toMatchObject({
      killSwitch: { on: false, reason: null, changedBy: null, changedAt: null },
      globalKillSwitch: { on: false, reason: null },
      approvals: 1,
      protectedApprovals: 2,
      approvalTtlMinutes: 60,
      allowSelfApproval: false,
    });
    await s.api('patch', '/automation/settings', member).send({ approvals: 2 }).expect(403);
    await s.api('patch', '/automation/settings').send({ approvals: 0 }).expect(400);
    const changed = await s
      .api('patch', '/automation/settings')
      .send({ protectedApprovals: 3, allowSelfApproval: true, approvalTtlMinutes: 30 })
      .expect(200);
    expect(changed.body.data).toMatchObject({
      approvals: 1,
      protectedApprovals: 3,
      allowSelfApproval: true,
      approvalTtlMinutes: 30,
    });

    // Staging is not protected: one approval, from any member; the proposer's own counts now.
    const v1 = await deployed(s, 'staging', 'v1.4.2');
    const rollback = await simulated(s, {}, 'staging');
    const open = await incident(s, 'staging');
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id }, member);
    expect(proposed.approval).toMatchObject({
      requiredApprovals: 1,
      approverRoles: ['owner', 'admin', 'member'],
      allowSelfApproval: true,
    });
    const ttl = Date.parse(proposed.approval.expiresAt) - Date.parse(proposed.createdAt);
    expect(Math.round(ttl / 60_000)).toBe(30);
    await vote(s, proposed.id, member).send({}).expect(200);
    const { recommendation } = await finished(s, proposed.id);
    expect(recommendation.status).toBe('succeeded');

    // Production asks three approvals of owners and admins now.
    const production = await simulated(s);
    const prodBuild = await deployed(s, 'production', 'v1.4.1');
    const prodIncident = await incident(s);
    const preview = await s
      .api('post', `/incidents/${prodIncident.id}/recommendations/preview`)
      .send({ actionId: production.id, parameters: { deploymentId: prodBuild.id } })
      .expect(200);
    expect((preview.body.data as RecommendationPreview).policy).toMatchObject({
      requiredApprovals: 3,
      approverRoles: ['owner', 'admin'],
      allowSelfApproval: true,
    });
    expect(await auditActions(s)).toContain('automation.settings_updated');
  }, 60_000);
});

describe('executing', () => {
  it('rolls back through a signed webhook, once per key, verifies health and resolves the incident', async () => {
    const s = await setup();
    const admins = await Promise.all([s.member('admin'), s.member('admin')]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    await deployed(s, 'production', 'v1.5.0');
    const deployer = await webhook(s);
    const rollback = await webhookRollback(s, deployer.webhook);
    const open = await incident(s);
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await approveBy(s, proposed.id, admins);

    const { run, recommendation } = await finished(s, proposed.id);
    const key = `remediation:${proposed.id}:execute`;
    expect(run.output).toEqual({ status: 'succeeded' });
    expect(recommendation).toMatchObject({
      status: 'succeeded',
      statusReason: null,
      incident: { id: open.id, status: 'resolved' },
      automationRun: {
        recommendationId: proposed.id,
        incidentId: open.id,
        status: 'succeeded',
        adapter: 'webhook',
        idempotencyKey: key,
        attempts: 1,
        external: { status: '202' },
        result: { status: 202 },
        error: null,
        checks: [{ index: 0, healthy: true, detail: 'It answered 200.' }],
      },
    });
    // The receiver got the plan's body once, signed, with the key to deduplicate on.
    expect(deployer.hook.received).toHaveLength(1);
    const [sent] = deployer.hook.received;
    expect(sent!.signed).toBe(true);
    expect(sent!.headers['idempotency-key']).toBe(key);
    expect(sent!.headers['x-forgeflow-event']).toBe('remediation.execute');
    expect(sent!.body).toEqual((recommendation.plan.request as { body: unknown }).body);
    expect(sent!.body).toMatchObject({
      idempotencyKey: key,
      recommendationId: proposed.id,
      target: { deploymentId: v1.id, version: 'v1.4.2' },
      payload: { service: 'shop' },
    });

    const automationRun = (
      await s.api('get', `/automation-runs/${recommendation.automationRun!.id}`).expect(200)
    ).body.data as AutomationRun;
    expect(automationRun).toEqual(recommendation.automationRun);

    // Resolved by ForgeFlow, with every step on the incident's timeline and in the audit trail.
    const resolved = await incidentDetail(s, open.id);
    expect(resolved.status).toBe('resolved');
    expect(resolved.timeline.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        'remediation.proposed',
        'remediation.voted',
        'remediation.approved',
        'remediation.executing',
        'remediation.verifying',
        'remediation.succeeded',
      ]),
    );
    expect(resolved.timeline.find((e) => e.type === 'status')).toMatchObject({
      actor: null,
      data: { to: 'resolved', remediation: { recommendationId: proposed.id } },
    });
    expect(await auditActions(s)).toEqual(
      expect.arrayContaining([
        'recommendation.created',
        'recommendation.approved',
        'remediation.started',
        'remediation.executed',
        'remediation.succeeded',
        'incident.status_changed',
      ]),
    );

    const other = await setup();
    await other.api('get', `/recommendations/${proposed.id}`).expect(404);
    await other.api('get', `/automation-runs/${automationRun.id}`).expect(404);
  }, 60_000);

  it('keeps the incident open and escalates when the rollback fails (test #6)', async () => {
    const s = await setup();
    const admins = await Promise.all([s.member('admin'), s.member('admin')]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s, { outcome: 'failure' });
    const open = await incident(s);
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await approveBy(s, proposed.id, admins);

    const { run, recommendation } = await finished(s, proposed.id);
    expect(run.output).toEqual({ status: 'failed' });
    expect(recommendation).toMatchObject({
      status: 'failed',
      statusReason: 'The simulated action failed, as it is configured to.',
      incident: { status: open.status },
      automationRun: {
        status: 'failed',
        error: 'The simulated action failed, as it is configured to.',
      },
    });
    const still = await incidentDetail(s, open.id);
    expect(still.status).toBe(open.status);
    expect(still.status).not.toBe('resolved');
    expect(still.timeline.map((e) => e.type)).toContain('remediation.failed');
    expect(still.timeline.some((e) => e.type === 'status')).toBe(false);
    // Escalated: who proposed it and who approved it are told.
    const told = await database.db
      .select({ to: notificationDeliveries.recipientUserId })
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.incidentId, open.id),
          eq(notificationDeliveries.event, 'remediation.failed'),
        ),
      );
    expect(told.map((d) => d.to).sort()).toEqual(
      [s.owner, ...admins].map((u) => u.body.user.id).sort(),
    );
    expect(await auditActions(s)).toContain('remediation.failed');
  }, 60_000);

  it('fails, the incident open, when health does not come back after the rollback', async () => {
    const s = await setup();
    const admins = await Promise.all([s.member('admin'), s.member('admin')]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const deployer = await webhook(s);
    const rollback = await webhookRollback(s, deployer.webhook, 503);
    const open = await incident(s);
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await approveBy(s, proposed.id, admins);

    const { recommendation } = await finished(s, proposed.id);
    expect(deployer.hook.received).toHaveLength(1);
    expect(recommendation).toMatchObject({
      status: 'failed',
      statusReason: 'Still not healthy after 1 check: It answered 503, not a 2xx.',
      incident: { status: open.status },
      automationRun: {
        status: 'failed',
        checks: [{ index: 0, healthy: false, detail: 'It answered 503, not a 2xx.' }],
      },
    });
  }, 60_000);

  it('sends a webhook again with the same key after it failed, and stops at a refusal', async () => {
    const s = await setup();
    const admins = await Promise.all([s.member('admin'), s.member('admin')]);
    const v1 = await deployed(s, 'production', 'v1.4.2');

    // A 500, then a 200: sent again (the same key), succeeded.
    const flaky = await webhook(s, [500, 200]);
    const rollback = await webhookRollback(s, flaky.webhook);
    const open = await incident(s);
    const retried = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await approveBy(s, retried.id, admins);
    const first = await finished(s, retried.id);
    expect(first.recommendation).toMatchObject({
      status: 'succeeded',
      automationRun: { attempts: 2, result: { status: 200 } },
    });
    expect(flaky.hook.received.map((r) => [r.signed, r.headers['idempotency-key']])).toEqual([
      [true, `remediation:${retried.id}:execute`],
      [true, `remediation:${retried.id}:execute`],
    ]);

    // A 400: the receiver refused, not sent again.
    const refusing = await webhook(s, [400]);
    await s
      .api('patch', `/projects/${s.project.id}/remediation-actions/${rollback.id}`)
      .send({ config: { webhookId: refusing.webhook.id, payload: { service: 'shop' } } })
      .expect(200);
    const open2 = await incident(s);
    const refused = await propose(s, open2.id, rollback.id, { deploymentId: v1.id });
    await approveBy(s, refused.id, admins);
    const second = await finished(s, refused.id);
    expect(second.recommendation).toMatchObject({
      status: 'failed',
      statusReason: 'The webhook answered 400: {"accepted":false}',
      automationRun: { attempts: 1 },
    });
    expect(refusing.hook.received).toHaveLength(1);
  }, 60_000);

  it('runs the preset GitHub Actions workflow, follows its run and finds a run by its key', async () => {
    const s = await setup();
    const admins = await Promise.all([s.member('admin'), s.member('admin')]);
    // The organization's GitHub App installation, with a repository mapped to the project.
    const installationId = uniqueNumber();
    const { integration } = await app
      .get(IntegrationsService)
      .create(
        s.organizationId,
        { kind: 'github', name: `GitHub ${installationId}`, externalId: String(installationId) },
        'system',
      );
    const repositoryNumber = uniqueNumber();
    const fullName = `acme-${repositoryNumber}/shop`;
    const [repository] = await database.db
      .insert(repositories)
      .values({
        organizationId: s.organizationId,
        integrationId: integration.id,
        projectId: s.project.id,
        externalId: String(repositoryNumber),
        fullName,
        htmlUrl: `https://github.com/${fullName}`,
      })
      .returning();
    github.addInstallation(installationId, `acme-${repositoryNumber}`, [
      { id: repositoryNumber, full_name: fullName, private: true },
    ]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const redeploy = await action(s, {
      environmentId: s.environmentId('production'),
      name: 'Redeploy',
      type: 'rollback_deployment',
      adapter: 'github_actions',
      config: {
        repositoryId: repository!.id,
        workflow: 'rollback.yml',
        ref: 'main',
        inputs: { version: '{{version}}', key: '{{idempotency_key}}' },
      },
      verification: { kind: 'alerts_cleared', ...QUICK_CHECK },
    });
    expect(redeploy.via).toBe(fullName);
    // An input with a placeholder ForgeFlow does not know is refused.
    const typo = await s
      .api('post', `/projects/${s.project.id}/remediation-actions`)
      .send({
        environmentId: s.environmentId('production'),
        name: 'Typo',
        type: 'rollback_deployment',
        adapter: 'github_actions',
        config: {
          repositoryId: repository!.id,
          workflow: 'rollback.yml',
          ref: 'main',
          inputs: { v: '{{versoin}}' },
        },
        verification: { kind: 'alerts_cleared', ...QUICK_CHECK },
      })
      .expect(400);
    expect(typo.body.error.details).toEqual([
      { path: 'config.inputs.v', message: 'Unknown placeholder {{versoin}}.' },
    ]);

    const open = await incident(s);
    const preview = await s
      .api('post', `/incidents/${open.id}/recommendations/preview`)
      .send({ actionId: redeploy.id, parameters: { deploymentId: v1.id } })
      .expect(200);
    expect((preview.body.data as RecommendationPreview).plan.request).toEqual({
      kind: 'github_dispatch',
      method: 'POST',
      url: `${github.url}/repos/${fullName}/actions/workflows/rollback.yml/dispatches`,
      repository: fullName,
      workflow: 'rollback.yml',
      ref: 'main',
      inputs: { version: 'v1.4.2', key: '(assigned when proposed)' },
      body: {
        ref: 'main',
        inputs: { version: 'v1.4.2', key: '(assigned when proposed)' },
        return_run_details: true,
      },
      deduplicated: true,
      timeoutMinutes: 30,
    });

    // Dispatched once with the plan's inputs, then followed until the run ends.
    const proposed = await propose(s, open.id, redeploy.id, { deploymentId: v1.id });
    await approveBy(s, proposed.id, admins);
    const runId = remediationRunId(proposed.id);
    const started = await drive(
      runId,
      () => detail(s, proposed.id),
      (r) => typeof r.automationRun?.external?.id === 'string',
    );
    expect(github.dispatches).toEqual([
      {
        repository: fullName,
        workflow: 'rollback.yml',
        ref: 'main',
        inputs: { version: 'v1.4.2', key: `${runId}:execute` },
      },
    ]);
    const githubRun = Number(started.automationRun!.external!.id);
    // Still running at the next look; then it succeeds.
    github.finishRun(githubRun, null);
    await drive(
      runId,
      () => detail(s, proposed.id),
      (r) => r.automationRun?.external?.status === 'in_progress',
    );
    github.finishRun(githubRun, 'success');
    const done = await finished(s, proposed.id);
    expect(done.recommendation).toMatchObject({
      status: 'succeeded',
      incident: { status: 'resolved' },
      automationRun: {
        status: 'succeeded',
        attempts: 1,
        external: {
          id: String(githubRun),
          url: `https://github.com/${fullName}/actions/runs/${githubRun}`,
          status: 'success',
        },
      },
    });
    expect(github.dispatches).toHaveLength(1);

    try {
      // A GitHub that does not say which run it made: found by the key in its run-name.
      github.dispatchAnswer = 'no_content';
      const open2 = await incident(s);
      const again = await propose(s, open2.id, redeploy.id, { deploymentId: v1.id });
      await approveBy(s, again.id, admins);
      const found = await drive(
        remediationRunId(again.id),
        () => detail(s, again.id),
        (r) => typeof r.automationRun?.external?.id === 'string',
      );
      expect(found.automationRun!.result).toMatchObject({ foundByKey: true });
      github.finishRun(Number(found.automationRun!.external!.id), 'failure');
      const failed = await finished(s, again.id);
      expect(failed.recommendation).toMatchObject({
        status: 'failed',
        statusReason: 'The GitHub Actions run ended: failure.',
        incident: { status: open2.status },
      });

      // GitHub refuses (the App lacks actions: write): failed at once, not tried again.
      github.dispatchAnswer = 403;
      const third = await propose(s, open2.id, redeploy.id, { deploymentId: v1.id });
      await approveBy(s, third.id, admins);
      const refused = await finished(s, third.id);
      expect(refused.recommendation).toMatchObject({
        status: 'failed',
        automationRun: { attempts: 1 },
      });
      expect(refused.recommendation.statusReason).toContain('Actions: read and write');
    } finally {
      github.dispatchAnswer = 'run';
    }
  }, 90_000);
});

describe('checked again before executing', () => {
  it('blocks an approved remediation whose approver or proposer lost the right since', async () => {
    const s = await setup();
    const [first, second, member] = await Promise.all([
      s.member('admin'),
      s.member('admin'),
      s.member('member'),
    ]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);

    // Approved by two admins; one of them is a member by the time it would run.
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await approveBy(s, proposed.id, [first, second]);
    await s.api('patch', `/members/${second.body.user.id}`).send({ role: 'member' }).expect(200);
    const { run, recommendation } = await finished(s, proposed.id);
    expect(run.output).toEqual({ status: 'blocked' });
    expect(recommendation).toMatchObject({
      status: 'blocked',
      statusReason:
        '1 of the 2 approvals it needs now still count (approvers who left or lost the right to approve, or a stricter policy).',
      automationRun: null,
    });
    expect(await executionsOf(s, `remediation:${proposed.id}:execute`)).toEqual([]);

    // Proposed by a member who is only a viewer by then.
    const stagingBuild = await deployed(s, 'staging', 'v1.4.2');
    const stagingRollback = await simulated(s, {}, 'staging');
    const stagingIncident = await incident(s, 'staging');
    const theirs = await propose(
      s,
      stagingIncident.id,
      stagingRollback.id,
      { deploymentId: stagingBuild.id },
      member,
    );
    await approveBy(s, theirs.id, [first]);
    await s.api('patch', `/members/${member.body.user.id}`).send({ role: 'viewer' }).expect(200);
    const blocked = await finished(s, theirs.id);
    expect(blocked.recommendation).toMatchObject({
      status: 'blocked',
      statusReason: 'The person who proposed it is no longer allowed to propose remediations.',
      automationRun: null,
    });

    // The action changed after approval: it would not do what was approved. Its page says so
    // before anyone approves (what the check before running would find).
    const changed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    expect((await detail(s, changed.id)).policy.problems).toEqual([]);
    await approveBy(s, changed.id, [first]);
    await s
      .api('patch', `/projects/${s.project.id}/remediation-actions/${rollback.id}`)
      .send({ config: { outcome: 'success', durationSeconds: 1 } })
      .expect(200);
    expect((await detail(s, changed.id)).policy.problems).toEqual([
      { code: 'action_changed', message: expect.stringContaining('changed after it was proposed') },
    ]);
    await approveBy(s, changed.id, [await s.member('admin')]);
    const stale = await finished(s, changed.id);
    expect(stale.recommendation.status).toBe('blocked');
    expect(stale.recommendation.statusReason).toContain('changed after it was proposed');
    expect(await auditActions(s)).toContain('remediation.blocked');

    // The incident resolved by hand while it awaits approval: its page says it will not run.
    const late = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    const { version } = await incidentDetail(s, open.id);
    await s.api('patch', `/incidents/${open.id}`).send({ version, status: 'resolved' }).expect(200);
    expect((await detail(s, late.id)).policy.problems).toEqual([
      { code: 'incident_resolved', message: 'The incident was resolved meanwhile.' },
    ]);
  }, 90_000);

  it('stops everything with the kill switch: proposals, approvals, and approved remediations', async () => {
    const s = await setup();
    const [first, second, member] = await Promise.all([
      s.member('admin'),
      s.member('admin'),
      s.member('member'),
    ]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    const runId = remediationRunId(proposed.id);
    await drive(
      runId,
      () => runStatus(runId),
      (r) => r.status === 'waiting',
    );
    await approveBy(s, proposed.id, [first, second]);

    // Turned on while the approved remediation waits for a worker: it never executes.
    await s.api('put', '/automation/kill-switch', member).send({ on: true }).expect(403);
    const on = await s
      .api('put', '/automation/kill-switch')
      .send({ on: true, reason: 'Black Friday freeze' })
      .expect(200);
    expect((on.body.data as AutomationSettings).killSwitch).toMatchObject({
      on: true,
      reason: 'Black Friday freeze',
      changedBy: { id: s.owner.body.user.id },
    });
    const { run, recommendation } = await finished(s, proposed.id);
    expect(run.output).toEqual({ status: 'blocked' });
    expect(recommendation.status).toBe('blocked');
    expect(recommendation.statusReason).toContain('Black Friday freeze');
    expect(recommendation.automationRun).toBeNull();
    expect(await executionsOf(s, `${runId}:execute`)).toEqual([]);

    // While it is on: no proposal; the dry-run says why.
    const open2 = await incident(s);
    const body = { actionId: rollback.id, parameters: { deploymentId: v1.id } };
    const refused = await s
      .api('post', `/incidents/${open2.id}/recommendations`)
      .send(body)
      .expect(409);
    expect(refused.body.error.code).toBe('KILL_SWITCH_ON');
    const preview = await s
      .api('post', `/incidents/${open2.id}/recommendations/preview`)
      .send(body)
      .expect(200);
    expect((preview.body.data as RecommendationPreview).policy.problems).toEqual([
      { code: 'kill_switch', message: expect.stringContaining('Black Friday freeze') },
    ]);

    // Off: proposed again. On again: approving is refused, rejecting is not.
    await s.api('put', '/automation/kill-switch').send({ on: false }).expect(200);
    const later = await propose(s, open2.id, rollback.id, { deploymentId: v1.id });
    await s.api('put', '/automation/kill-switch').send({ on: true }).expect(200);
    const approve = await vote(s, later.id, first).send({}).expect(409);
    expect(approve.body.error.code).toBe('KILL_SWITCH_ON');
    const seen = (await s.api('get', `/recommendations/${later.id}`, first).expect(200)).body
      .data as RecommendationDetail;
    expect(seen.viewer.voteProblem).toBe('kill_switch');
    await vote(s, later.id, first, 'reject').send({}).expect(200);
    await finished(s, later.id);
    await s.api('put', '/automation/kill-switch').send({ on: false }).expect(200);

    expect(await auditActions(s)).toEqual(
      expect.arrayContaining([
        'automation.kill_switch_on',
        'automation.kill_switch_off',
        'remediation.blocked',
      ]),
    );
  }, 60_000);

  it('stops every organization with the operators’ kill switch, which the api cannot change', async () => {
    const s = await setup();
    const v1 = await deployed(s, 'production', 'v1.4.2');
    const rollback = await simulated(s);
    const open = await incident(s);
    // The api's database role reads the switch and cannot write it (npm run kill-switch can).
    const denied = await app
      .get<DatabaseHandle>(DATABASE)
      .db.execute(
        sql`update platform_flags set enabled = true where name = 'automation_kill_switch'`,
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(pgErrorCode(denied)).toBe('42501');

    try {
      await database.db
        .update(platformFlags)
        .set({ enabled: true, reason: 'ForgeFlow maintenance', changedAt: new Date() })
        .where(eq(platformFlags.name, 'automation_kill_switch'));
      const settings = (await s.api('get', '/automation/settings').expect(200)).body
        .data as AutomationSettings;
      expect(settings.globalKillSwitch).toMatchObject({
        on: true,
        reason: 'ForgeFlow maintenance',
      });
      expect(settings.killSwitch.on).toBe(false);
      const refused = await s
        .api('post', `/incidents/${open.id}/recommendations`)
        .send({ actionId: rollback.id, parameters: { deploymentId: v1.id } })
        .expect(409);
      expect(refused.body.error).toMatchObject({
        code: 'KILL_SWITCH_ON',
        message: "ForgeFlow's operators turned automation off for everyone: ForgeFlow maintenance",
      });
    } finally {
      await database.db
        .update(platformFlags)
        .set({ enabled: false, reason: null, changedAt: new Date() })
        .where(eq(platformFlags.name, 'automation_kill_switch'));
    }
    // Off again: proposals go through.
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    await s.api('post', `/recommendations/${proposed.id}/cancel`).send({}).expect(200);
    await finished(s, proposed.id);
  });
});

// ------------------------------------------------------------------- a worker that dies

const WORKER_SCRIPT = fileURLToPath(new URL('../../../dist/workflow-worker.js', import.meta.url));

/** The built workflow-worker, on the remediation queue only, with 5-second leases. */
function spawnWorker(): ChildProcess {
  if (!existsSync(WORKER_SCRIPT)) {
    throw new Error(`${WORKER_SCRIPT} is missing: npm test builds it (tsc -b) first.`);
  }
  const child = spawn(process.execPath, [WORKER_SCRIPT], {
    // Away from the repository's .env (it would fill in what is not set here).
    cwd: tmpdir(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: testDatabaseUrl(),
      APP_ORIGIN,
      JWT_SECRET,
      SECRET_ENCRYPTION_KEYS: ROTATED_KEYS,
      SMTP_URL: 'smtp://127.0.0.1:1',
      MAIL_FROM: 'ForgeFlow <no-reply@forgeflow.test>',
      OPS_ALERT_EMAILS: '',
      // Never the other tests' queues: their runs are theirs to execute.
      WORKFLOW_QUEUES: REMEDIATION_QUEUE,
      WORKFLOW_LEASE_SECONDS: '5',
      WORKFLOW_METRICS_PORT: '0',
      ALLOW_PRIVATE_ADDRESSES: 'false',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

async function until<T>(
  look: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await look();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 500)}`);
    }
    await sleep(200);
  }
}

describe('a workflow-worker that is killed', () => {
  it('while the run waits for approval, then while it executes: the run goes on, the action executes once per key', async () => {
    const s = await setup();
    const admins = await Promise.all([s.member('admin'), s.member('admin')]);
    const v1 = await deployed(s, 'production', 'v1.4.2');
    // The first call takes 20 seconds: time to kill the worker in the middle of it.
    const rollback = await simulated(s, { durationSeconds: 20 });
    const open = await incident(s);
    const proposed = await propose(s, open.id, rollback.id, { deploymentId: v1.id });
    const runId = remediationRunId(proposed.id);
    const key = `${runId}:execute`;

    // A worker takes the run, which waits for the approval; it is killed while it waits.
    const first = spawnWorker();
    await until(
      () => runStatus(runId),
      (r) => r.status === 'waiting',
      'the run to wait',
    );
    await kill(first);

    // Approved while no worker runs.
    await approveBy(s, proposed.id, admins);

    // Another worker goes on: it executes, and is killed in the middle of the action.
    const second = spawnWorker();
    await until(
      () => executionsOf(s, key),
      (rows) => rows.length === 1,
      'the action to start',
    );
    await kill(second);
    expect((await detail(s, proposed.id)).status).toBe('executing');

    // A third takes the run over once the dead one's lease ran out, and calls the adapter
    // again with the same key: the action is not carried out twice.
    const third = spawnWorker();
    const done = await until(
      () => detail(s, proposed.id),
      (r) => FINAL.has(r.status),
      'the remediation to end',
      90_000,
    );
    await kill(third);
    expect(done).toMatchObject({
      status: 'succeeded',
      incident: { status: 'resolved' },
      automationRun: { status: 'succeeded', idempotencyKey: key, attempts: 2 },
    });
    expect(await executionsOf(s, key)).toEqual([
      expect.objectContaining({ calls: 2, outcome: 'success' }),
    ]);
    const claims = await database.db.execute<{ claim_count: number }>(
      sql`select claim_count from wf.runs where id = ${runId}`,
    );
    expect(claims.rows[0]!.claim_count).toBeGreaterThanOrEqual(3);
  }, 180_000);
});
