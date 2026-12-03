import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { WorkflowRun, WorkflowRunDetail, WorkflowRunPage } from '@forgeflow/contracts';
import { createDatabase, type DatabaseHandle } from '@forgeflow/database';
import {
  defineWorkflow,
  implementWorkflow,
  NonRetryableError,
  startWorkflow,
  WorkflowWorker,
} from '@forgeflow/workflow-engine';
import { z } from 'zod';
import { createApp } from '../../../src/app.factory.js';
import { DATABASE } from '../../../src/common/constants/injection-tokens.js';
import { bearer, client, envFor, type SignedIn } from '../../support/http.js';
import { addMember, createOrganization, verifiedUser } from '../../support/organizations.js';
import { testOwnerDatabaseUrl } from '../../support/test-database.js';

let database: DatabaseHandle;
let app: INestApplication;
let appDatabase: DatabaseHandle;
let worker: WorkflowWorker;

// A workflow of its own queue: prepares, waits for "go", then applies (failing when asked to).
const queue = `http-${randomUUID().slice(0, 8)}`;
const approvalRef = defineWorkflow({
  name: 'approval-test',
  version: 1,
  queue,
  input: z.object({ fail: z.boolean(), apiKey: z.string() }),
});
const approval = implementWorkflow(approvalRef, async (ctx, input) => {
  await ctx.step('prepare', () => ({ prepared: true, token: 'tk-123' }));
  const go = await ctx.waitForSignal<{ ok: boolean }>('go');
  await ctx.step('apply', () => {
    if (input.fail) throw new NonRetryableError('apply failed');
    return go.payload;
  });
  return { applied: true };
});

beforeAll(async () => {
  database = createDatabase(testOwnerDatabaseUrl(), { max: 3 });
  app = await createApp(envFor());
  await app.init();
  appDatabase = app.get<DatabaseHandle>(DATABASE);
  worker = new WorkflowWorker({
    pool: appDatabase.pool,
    workflows: [approval as never],
    queues: [queue],
    retentionDays: null,
  });
});

afterAll(async () => {
  await app.close();
  await database.close();
});

interface Setup {
  owner: SignedIn;
  organizationId: string;
  api: (method: 'get' | 'post', path: string, user?: SignedIn) => ReturnType<typeof call>;
}

function call(method: 'get' | 'post', url: string, user: SignedIn) {
  return client(app)[method](url).set('Authorization', bearer(user));
}

async function setup(): Promise<Setup> {
  const owner = await verifiedUser(app, database);
  const organization = await createOrganization(app, owner);
  return {
    owner,
    organizationId: organization.id,
    api: (method, path, user = owner) =>
      call(method, `/api/v1/organizations/${organization.id}/workflows/runs${path}`, user),
  };
}

async function start(s: Setup, input: { fail: boolean }): Promise<string> {
  const id = `approval:${randomUUID()}`;
  await appDatabase.withTenant({ organizationId: s.organizationId }, (tx) =>
    startWorkflow(tx, approvalRef, { ...input, apiKey: 'ak-secret' }, { id }),
  );
  return id;
}

/** Lets the worker take every due run of the queue, until none is left. */
async function work(): Promise<void> {
  while ((await worker.runOnce()).length > 0);
}

const detail = async (s: Setup, id: string) =>
  (await s.api('get', `/${encodeURIComponent(id)}`).expect(200)).body.data as WorkflowRunDetail;

describe('workflow runs', () => {
  it('lists the organization’s runs newest first, by page, with counts by status', async () => {
    const s = await setup();
    const ids = [
      await start(s, { fail: false }),
      await start(s, { fail: false }),
      await start(s, { fail: false }),
    ];
    const first = (await s.api('get', '?limit=2').expect(200)).body.data as WorkflowRunPage;
    expect(first.runs.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    expect(first.counts).toEqual({ pending: 3 });
    expect(first.runs[0]).toMatchObject({
      workflow: 'approval-test',
      version: 1,
      queue,
      status: 'pending',
      cancelRequested: false,
      claimCount: 0,
      error: null,
      finishedAt: null,
    });
    const second = (
      await s.api('get', `?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`).expect(200)
    ).body.data as WorkflowRunPage;
    expect(second.runs.map((r) => r.id)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();

    await work();
    const waiting = (await s.api('get', '?status=waiting').expect(200)).body
      .data as WorkflowRunPage;
    expect(waiting.runs).toHaveLength(3);
    expect(waiting.runs.map((r: WorkflowRun) => r.waitingFor)).toEqual(['go', 'go', 'go']);
    expect((await s.api('get', '?status=completed').expect(200)).body.data.runs).toEqual([]);

    await s.api('get', '?cursor=bm9wZQ').expect(400);
    await s.api('get', '?status=bogus').expect(400);
  });

  it('shows a run with its steps, signals and events, secrets masked', async () => {
    const s = await setup();
    const id = await start(s, { fail: false });
    await work();
    const run = await detail(s, id);
    expect(run).toMatchObject({ id, status: 'waiting', waitingFor: 'go', availableAt: null });
    expect(run.input).toEqual({ fail: false, apiKey: '[REDACTED]' });
    expect(run.steps.map((step) => [step.key, step.kind, step.status])).toEqual([
      ['prepare', 'step', 'completed'],
      ['signal:go:0', 'signal', 'scheduled'],
    ]);
    expect(run.steps[0]!.output).toEqual({ prepared: true, token: '[REDACTED]' });
    // One event when the wait starts (with its deadline), one each time the run parks on it.
    expect(run.events.map((e) => e.type)).toEqual([
      'started',
      'claimed',
      'step_completed',
      'wait_started',
      'waiting',
    ]);
    await s.api('get', `/${encodeURIComponent('approval:missing')}`).expect(404);
  });

  it('is for owners and admins of the organization only', async () => {
    const s = await setup();
    const id = await start(s, { fail: false });
    const path = `/${encodeURIComponent(id)}`;
    const admin = await verifiedUser(app, database);
    const member = await verifiedUser(app, database);
    await addMember(database, s.organizationId, admin, 'admin');
    await addMember(database, s.organizationId, member, 'member');
    await s.api('get', path, admin).expect(200);
    await s.api('get', '', member).expect(403);
    await s.api('get', path, member).expect(403);
    await s.api('post', `${path}/cancel`, member).send({}).expect(403);
    await s.api('post', `${path}/signals`, member).send({ name: 'go' }).expect(403);

    // Another organization sees none of it, not even through its own URL.
    const other = await setup();
    expect((await other.api('get', '').expect(200)).body.data.runs).toEqual([]);
    await other.api('get', path).expect(404);
    await other.api('post', `${path}/cancel`).send({}).expect(404);
    await other.api('post', `${path}/signals`).send({ name: 'go' }).expect(404);
    await other.api('post', `${path}/retry`).expect(404);
  });

  it('sends a signal, retries a failed run, cancels a waiting one, and audits each', async () => {
    const s = await setup();
    const ok = await start(s, { fail: false });
    const failing = await start(s, { fail: true });
    const stopped = await start(s, { fail: false });
    await work();
    const path = (id: string) => `/${encodeURIComponent(id)}`;

    // A signal by hand: the waiting run takes it and finishes.
    await s
      .api('post', `${path(ok)}/signals`)
      .send({ name: 'Go!' })
      .expect(400);
    await s
      .api('post', `${path(ok)}/signals`)
      .send({ name: 'go', payload: { ok: true } })
      .expect(204);
    await work();
    const done = await detail(s, ok);
    expect(done).toMatchObject({ status: 'completed', output: { applied: true } });
    expect(done.signals).toEqual([
      expect.objectContaining({ name: 'go', payload: { ok: true }, consumedBy: 'signal:go:0' }),
    ]);
    await s
      .api('post', `${path(ok)}/signals`)
      .send({ name: 'go' })
      .expect(409);
    await s.api('post', `${path(ok)}/retry`).expect(409);
    await s
      .api('post', `${path(ok)}/cancel`)
      .send({})
      .expect(409);

    // A failed run runs again from the step that failed.
    await s
      .api('post', `${path(failing)}/signals`)
      .send({ name: 'go' })
      .expect(204);
    await work();
    const failed = await detail(s, failing);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ type: 'step_failed' });
    await s.api('post', `${path(failing)}/retry`).expect(204);
    const retried = await detail(s, failing);
    expect(retried.status).toBe('pending');
    expect(retried.steps.find((step) => step.key === 'apply')?.status).toBe('scheduled');

    // Cancel: asked once (twice is fine), delivered at the next step boundary.
    await s
      .api('post', `${path(stopped)}/cancel`)
      .send({ reason: 'not needed' })
      .expect(204);
    await s
      .api('post', `${path(stopped)}/cancel`)
      .send({})
      .expect(204);
    expect((await detail(s, stopped)).cancelRequested).toBe(true);
    await work();
    const cancelled = await detail(s, stopped);
    expect(cancelled.status).toBe('cancelled');
    // Why, as asked the first time (the second ask had no reason and changed nothing).
    expect(cancelled.error).toEqual({ type: 'cancelled', reason: 'not needed' });
    await s
      .api('post', `${path(stopped)}/cancel`)
      .send({})
      .expect(409);

    const audit = (
      await call(
        'get',
        `/api/v1/organizations/${s.organizationId}/audit-logs?limit=100`,
        s.owner,
      ).expect(200)
    ).body.data.entries as Array<{
      action: string;
      target: { type: string; id: string };
      metadata: Record<string, unknown>;
    }>;
    const workflowEntries = audit
      .filter((e) => e.action.startsWith('workflow.'))
      .map((e) => [e.action, e.target.type, e.metadata]);
    expect(workflowEntries).toEqual(
      expect.arrayContaining([
        ['workflow.signal_sent', 'workflow_run', { run: ok, signal: 'go' }],
        ['workflow.signal_sent', 'workflow_run', { run: failing, signal: 'go' }],
        ['workflow.retried', 'workflow_run', { run: failing }],
        ['workflow.cancel_requested', 'workflow_run', { run: stopped, reason: 'not needed' }],
      ]),
    );
    // Only what changed something is recorded: the second cancel and the refusals are not.
    expect(workflowEntries).toHaveLength(4);
  });
});
