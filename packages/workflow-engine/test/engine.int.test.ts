import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { DatabaseHandle } from '@forgeflow/database';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  cancelWorkflow,
  currentWorkflowScope,
  defineWorkflow,
  implementWorkflow,
  NonRetryableError,
  retryWorkflow,
  signalWorkflow,
  startWorkflow,
  StepFailedError,
  WorkflowCancelledError,
  WorkflowStore,
  WorkflowWorker,
  type Workflow,
} from '../src/index.js';
import {
  createOrganization,
  databases,
  eventTypes,
  inTenant,
  runState,
  sleep,
  stepsOf,
  uniqueQueue,
  until,
} from './support.js';

let app: DatabaseHandle;
let owner: DatabaseHandle;
let org: string;

beforeAll(async () => {
  ({ app, owner } = databases());
  org = await createOrganization(owner);
});

afterAll(async () => {
  await app.close();
  await owner.close();
});

/** A worker of a fresh queue with `workflows` bound to it (fast leases and polling). */
function setup(make: (queue: string) => Workflow<never, unknown>[], leaseSeconds = 5) {
  const queue = uniqueQueue();
  const workflows = make(queue);
  const worker = new WorkflowWorker({
    pool: app.pool,
    workflows,
    queues: [queue],
    leaseSeconds,
    pollIntervalMs: 100,
    retentionDays: null,
  });
  return { queue, worker };
}

const start = (
  workflow: Workflow<never, unknown>,
  input: unknown,
  options: { id?: string; concurrencyKey?: string; delay?: number } = {},
) =>
  inTenant(app, org, (tx) =>
    startWorkflow(tx, workflow as never, input as never, {
      id: options.id ?? randomUUID(),
      ...options,
    }),
  );

describe('running a workflow', () => {
  it('tells the code it runs which run and step it is in (for log lines)', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      const ref = defineWorkflow<Record<string, never>, unknown>({
        name: 'scoped',
        version: 1,
        queue,
        input: z.object({}),
      });
      wf = implementWorkflow(ref, async (ctx) => {
        const inStep = await ctx.step('look', async () => {
          await sleep(1);
          return currentWorkflowScope() ?? null;
        });
        return { inStep, outside: currentWorkflowScope() ?? null };
      }) as never;
      return [wf];
    });
    const id = `scoped:${randomUUID()}`;
    await start(wf, {}, { id });
    const state = await until(owner, id, ['completed'], () => worker.runOnce());
    const scope = { runId: id, workflow: 'scoped', organizationId: org };
    expect(state.output).toEqual({
      inStep: { ...scope, stepKey: 'look', attempt: 1 },
      outside: scope,
    });
    expect(currentWorkflowScope()).toBeUndefined();
  });

  it('runs each step once, replays stored results, and gives back the same run when started twice', async () => {
    const calls: string[] = [];
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      const ref = defineWorkflow<{ n: number }, { total: number }>({
        name: 'add',
        version: 1,
        queue,
        input: z.object({ n: z.number() }),
      });
      wf = implementWorkflow(ref, async (ctx, input) => {
        const a = await ctx.step('a', () => (calls.push('a'), input.n + 1));
        await ctx.sleep('nap', 1);
        const b = await ctx.step(
          'b',
          ({ idempotencyKey }) => (calls.push(`b:${idempotencyKey}`), a * 2),
        );
        return { total: b };
      }) as never;
      return [wf];
    });
    const id = `add:${randomUUID()}`;
    expect(await start(wf, { n: 2 }, { id })).toEqual({ status: 'started', runId: id });
    expect(await start(wf, { n: 99 }, { id })).toEqual({ status: 'existing', runId: id });
    await expect(start(wf, { n: 'x' })).rejects.toThrow();

    const state = await until(owner, id, ['completed'], () => worker.runOnce());
    expect(state.output).toEqual({ total: 6 });
    // The sleep made a second execution: "a" came back from storage instead of running again.
    expect(calls).toEqual(['a', `b:${id}:b`]);
    expect((await stepsOf(owner, id)).map((s) => [s.step_key, s.seq, s.status])).toEqual([
      ['a', 1, 'completed'],
      ['nap', 2, 'completed'],
      ['b', 3, 'completed'],
    ]);
    expect(await eventTypes(owner, id)).toEqual(
      expect.arrayContaining(['started', 'claimed', 'step_completed', 'sleeping', 'completed']),
    );
  });

  it('does not exist when the transaction that started it rolls back', async () => {
    const { worker } = setup(() => []);
    void worker;
    const ref = defineWorkflow({
      name: 'never',
      version: 1,
      queue: uniqueQueue(),
      input: z.object({}),
    });
    const id = `rollback:${randomUUID()}`;
    await expect(
      app.withTenant({ organizationId: org }, async (tx) => {
        await startWorkflow(tx, ref, {}, { id });
        throw new Error('the domain change failed');
      }),
    ).rejects.toThrow('the domain change failed');
    const result = await owner.db.execute(sql`select 1 from wf.runs where id = ${id}`);
    expect(result.rows).toHaveLength(0);
  });

  it('runs steps started together (Promise.all) and keeps their order for replays', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'fan-out', version: 1, queue, input: z.object({}) }),
        async (ctx) => {
          const parts = await Promise.all(
            [1, 2, 3].map((n) =>
              ctx.step(`part-${n}`, async () => (await sleep(20 * (4 - n)), n * 10)),
            ),
          );
          await ctx.sleep('between', 1);
          const id = await ctx.uuid();
          const at = await ctx.now();
          return { parts, id, at: at.toISOString() };
        },
      ) as never;
      return [wf];
    });
    const { runId } = (await start(wf, {})) as { runId: string };
    const state = await until(owner, runId, ['completed'], () => worker.runOnce());
    expect((state.output as { parts: number[] }).parts).toEqual([10, 20, 30]);
    const steps = await stepsOf(owner, runId);
    expect(steps.map((s) => s.step_key)).toEqual([
      'part-1',
      'part-2',
      'part-3',
      'between',
      'uuid:0',
      'now:0',
    ]);
    expect((state.output as { id: string }).id).toBe(steps[4]!.output);
  });
});

describe('retries', () => {
  it('retries a failing step with backoff, then succeeds', async () => {
    let attempts = 0;
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'flaky', version: 1, queue, input: z.object({}) }),
        async (ctx) =>
          ctx.step(
            'call',
            ({ attempt }) => {
              attempts += 1;
              if (attempt < 3) throw new Error(`boom ${attempt}`);
              return 'ok';
            },
            { retry: { maxAttempts: 3, initialDelay: 50 } },
          ),
      ) as never;
      return [wf];
    });
    const { runId } = (await start(wf, {})) as { runId: string };
    const state = await until(owner, runId, ['completed'], () => worker.runOnce());
    expect(state.output).toBe('ok');
    expect(attempts).toBe(3);
    const events = await eventTypes(owner, runId);
    expect(events.filter((e) => e === 'step_retry')).toHaveLength(2);
  });

  it('throws StepFailedError into the workflow when attempts run out; a failed run can be retried', async () => {
    let healthy = false;
    let cleanups = 0;
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({
          name: 'give-up',
          version: 1,
          queue,
          input: z.object({ catch: z.boolean() }),
        }),
        async (ctx, input) => {
          await ctx.step('first', () => 1);
          try {
            return await ctx.step(
              'call',
              () => {
                if (!healthy) throw new NonRetryableError('refused');
                return 'done';
              },
              { retry: { maxAttempts: 2, initialDelay: 10 } },
            );
          } catch (error) {
            if (!input.catch || !(error instanceof StepFailedError)) throw error;
            await ctx.step('cleanup', () => (cleanups += 1));
            return 'cleaned up';
          }
        },
      ) as never;
      return [wf];
    });
    const caught = (await start(wf, { catch: true })) as { runId: string };
    expect((await until(owner, caught.runId, ['completed'], () => worker.runOnce())).output).toBe(
      'cleaned up',
    );
    expect(cleanups).toBe(1);

    const failing = (await start(wf, { catch: false })) as { runId: string };
    const failed = await until(owner, failing.runId, ['failed'], () => worker.runOnce());
    expect(failed.error).toMatchObject({ type: 'step_failed', step: 'call' });
    expect(await inTenant(app, org, (tx) => retryWorkflow(tx, caught.runId))).toBe('not_failed');

    healthy = true;
    expect(await inTenant(app, org, (tx) => retryWorkflow(tx, failing.runId))).toBe('retried');
    const retried = await until(owner, failing.runId, ['completed'], () => worker.runOnce());
    expect(retried.output).toBe('done');
    // "first" kept its result: it ran once.
    expect(
      (await stepsOf(owner, failing.runId)).find((s) => s.step_key === 'first')?.attempts,
    ).toBe(1);
  });
});

describe('timers and signals', () => {
  it('sleeps durably: the run waits without a worker, and wakes up on time', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'nap', version: 1, queue, input: z.object({}) }),
        async (ctx) => {
          await ctx.sleep('one-second', '1s');
          return 'awake';
        },
      ) as never;
      return [wf];
    });
    const { runId } = (await start(wf, {})) as { runId: string };
    await worker.runOnce();
    const asleep = await runState(owner, runId);
    expect(asleep.status).toBe('sleeping');
    expect(await worker.runOnce()).toEqual([]);
    expect((await until(owner, runId, ['completed'], () => worker.runOnce())).output).toBe('awake');
  });

  it('sleeps for hours: the run waits until its wake-up time, by the database clock', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'long-nap', version: 1, queue, input: z.object({}) }),
        async (ctx) => {
          await ctx.sleep('two-hours', '2h');
          return 'later';
        },
      ) as never;
      return [wf];
    });
    const { runId } = (await start(wf, {})) as { runId: string };
    await worker.runOnce();
    const asleep = await runState(owner, runId);
    expect(asleep.status).toBe('sleeping');
    const now = (await owner.db.execute<{ t: Date }>(sql`select wf.now() as t`)).rows[0]!.t;
    const hours = (new Date(asleep.available_at).getTime() - new Date(now).getTime()) / 3_600_000;
    expect(hours).toBeGreaterThan(1.99);
    expect(hours).toBeLessThan(2.01);
    expect(await worker.runOnce()).toEqual([]);
    // Two hours later, for this run alone (wf.clock would move every test's runs).
    await owner.db.execute(sql`
      update wf.steps set wake_at = wake_at - interval '2 hours' where run_id = ${runId}`);
    await owner.db.execute(sql`
      update wf.runs set available_at = available_at - interval '2 hours' where id = ${runId}`);
    expect((await until(owner, runId, ['completed'], () => worker.runOnce())).output).toBe('later');
  });

  it('waits for a signal, takes one sent earlier, ignores duplicates, and times out', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({
          name: 'approval',
          version: 1,
          queue,
          input: z.object({ timeout: z.number() }),
        }),
        async (ctx, input) => {
          const first = await ctx.waitForSignal<{ ok: boolean }>('decision', {
            timeout: input.timeout,
          });
          const second = await ctx.waitForSignal<{ ok: boolean }>('decision', { timeout: '1s' });
          return [first, second];
        },
      ) as never;
      return [wf];
    });
    const signal = (runId: string, dedupKey: string, ok: boolean) =>
      inTenant(app, org, (tx) => signalWorkflow(tx, runId, 'decision', { ok }, { dedupKey }));

    const { runId } = (await start(wf, { timeout: 60_000 })) as { runId: string };
    await worker.runOnce();
    const waiting = await runState(owner, runId);
    expect([waiting.status, waiting.waiting_for]).toEqual(['waiting', 'decision']);
    expect(await signal(runId, 'vote-1', true)).toBe('sent');
    expect(await signal(runId, 'vote-1', false)).toBe('duplicate');
    const done = await until(owner, runId, ['completed'], () => worker.runOnce());
    expect(done.output).toEqual([
      { timedOut: false, payload: { ok: true } },
      { timedOut: true, payload: null },
    ]);

    // Sent before the run even started waiting: it is kept and taken.
    const early = (await start(wf, { timeout: 60_000 })) as { runId: string };
    expect(await signal(early.runId, 'a', true)).toBe('sent');
    expect(await signal(early.runId, 'b', false)).toBe('sent');
    const both = await until(owner, early.runId, ['completed'], () => worker.runOnce());
    expect(both.output).toEqual([
      { timedOut: false, payload: { ok: true } },
      { timedOut: false, payload: { ok: false } },
    ]);
    expect(await signal(early.runId, 'c', true)).toBe('finished');
  });

  it('lets a signal win over a timeout that came due at the same time, and keeps one sent after the timeout untaken', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'race', version: 1, queue, input: z.object({}) }),
        async (ctx) => {
          const decision = await ctx.waitForSignal<{ ok: boolean }>('go', { timeout: '1h' });
          // Still running after the wait, so a late signal reaches a live run.
          await ctx.sleep('after', '1h');
          return decision;
        },
      ) as never;
      return [wf];
    });
    const signal = (runId: string, dedupKey: string) =>
      inTenant(app, org, (tx) => signalWorkflow(tx, runId, 'go', { ok: true }, { dedupKey }));
    /** Two hours pass for this run alone. */
    const later = async (runId: string) => {
      await owner.db.execute(sql`
        update wf.steps set wake_at = wake_at - interval '2 hours' where run_id = ${runId}`);
      await owner.db.execute(sql`
        update wf.runs set available_at = available_at - interval '2 hours' where id = ${runId}`);
    };
    const consumers = async (runId: string) =>
      (
        await owner.db.execute<{ consumed_by: string | null }>(
          sql`select consumed_by from wf.signals where run_id = ${runId}`,
        )
      ).rows.map((r) => r.consumed_by);

    // The timeout is due and a signal arrives before any worker looks: the signal is taken.
    const both = (await start(wf, {})) as { runId: string };
    await worker.runOnce();
    expect((await runState(owner, both.runId)).status).toBe('waiting');
    await later(both.runId);
    expect(await signal(both.runId, 'on-time')).toBe('sent');
    await worker.runOnce();
    await later(both.runId);
    const won = await until(owner, both.runId, ['completed'], () => worker.runOnce());
    expect(won.output).toEqual({ timedOut: false, payload: { ok: true } });
    expect(await consumers(both.runId)).toEqual(['signal:go:0']);

    // The timeout was recorded first: a signal sent afterwards stays untaken (and visible).
    const late = (await start(wf, {})) as { runId: string };
    await worker.runOnce();
    await later(late.runId);
    await worker.runOnce();
    expect((await runState(owner, late.runId)).status).toBe('sleeping');
    expect(await signal(late.runId, 'too-late')).toBe('sent');
    await later(late.runId);
    const lost = await until(owner, late.runId, ['completed'], () => worker.runOnce());
    expect(lost.output).toEqual({ timedOut: true, payload: null });
    expect(await consumers(late.runId)).toEqual([null]);
  });
});

describe('control', () => {
  it('cancels at the next step boundary and lets the workflow clean up', async () => {
    let cleaned = false;
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'cancellable', version: 1, queue, input: z.object({}) }),
        async (ctx) => {
          await ctx.step('before', () => 1);
          try {
            await ctx.sleep('long', '1h');
            await ctx.step('after', () => 2);
            return 'finished';
          } catch (error) {
            if (!(error instanceof WorkflowCancelledError)) throw error;
            await ctx.step('cleanup', () => (cleaned = true));
            throw error;
          }
        },
      ) as never;
      return [wf];
    });
    const { runId } = (await start(wf, {})) as { runId: string };
    await worker.runOnce();
    expect((await runState(owner, runId)).status).toBe('sleeping');
    expect(await inTenant(app, org, (tx) => cancelWorkflow(tx, runId, 'not needed'))).toBe(
      'requested',
    );
    expect(await inTenant(app, org, (tx) => cancelWorkflow(tx, runId, 'again'))).toBe(
      'already_requested',
    );
    const cancelled = await until(owner, runId, ['cancelled'], () => worker.runOnce());
    expect(cancelled.error).toMatchObject({ type: 'cancelled' });
    expect(cleaned).toBe(true);
    expect((await stepsOf(owner, runId)).map((s) => s.step_key)).not.toContain('after');
  });

  it('fails a run whose steps come in another order than before (non-determinism)', async () => {
    const queue = uniqueQueue();
    const ref = defineWorkflow({ name: 'changing', version: 1, queue, input: z.object({}) });
    const v1 = implementWorkflow(ref, async (ctx) => {
      await ctx.step('a', () => 'a');
      await ctx.sleep('pause', 1);
      await ctx.step('b', () => 'b');
      return 'v1';
    });
    // The same name and version, but the code changed: "b" now comes before "a".
    const changed = implementWorkflow(ref, async (ctx) => {
      await ctx.step('b', () => 'b');
      await ctx.step('a', () => 'a');
      return 'changed';
    });
    const worker1 = new WorkflowWorker({
      pool: app.pool,
      workflows: [v1 as never],
      queues: [queue],
      retentionDays: null,
    });
    const worker2 = new WorkflowWorker({
      pool: app.pool,
      workflows: [changed as never],
      queues: [queue],
      retentionDays: null,
    });
    const { runId } = (await inTenant(app, org, (tx) =>
      startWorkflow(tx, ref, {}, { id: randomUUID() }),
    )) as { runId: string };
    await worker1.runOnce();
    expect((await runState(owner, runId)).status).toBe('sleeping');
    const failed = await until(owner, runId, ['failed'], () => worker2.runOnce());
    expect(failed.error).toMatchObject({ type: 'non_determinism' });
  });

  it('allows one unfinished run per concurrency key in an organization', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'exclusive', version: 1, queue, input: z.object({}) }),
        async (ctx) => {
          await ctx.sleep('hold', 300);
          return 'ok';
        },
      ) as never;
      return [wf];
    });
    const key = `target:${randomUUID()}`;
    const first = (await start(wf, {}, { concurrencyKey: key })) as { runId: string };
    expect(await start(wf, {}, { concurrencyKey: key })).toEqual({
      status: 'busy',
      activeRunId: first.runId,
    });
    const other = await createOrganization(owner);
    const elsewhere = await inTenant(app, other, (tx) =>
      startWorkflow(tx, wf as never, {} as never, { id: randomUUID(), concurrencyKey: key }),
    );
    expect(elsewhere.status).toBe('started');
    await until(owner, first.runId, ['completed'], () => worker.runOnce());
    expect((await start(wf, {}, { concurrencyKey: key })).status).toBe('started');
  });

  it("keeps organizations apart: another organization's runs cannot be read or steered", async () => {
    const ref = defineWorkflow({
      name: 'private',
      version: 1,
      queue: uniqueQueue(),
      input: z.object({}),
    });
    const id = `private:${randomUUID()}`;
    await inTenant(app, org, (tx) => startWorkflow(tx, ref, {}, { id }));
    const other = await createOrganization(owner);
    await inTenant(app, other, async (tx) => {
      expect((await tx.execute(sql`select 1 from wf.runs where id = ${id}`)).rows).toHaveLength(0);
      expect(await signalWorkflow(tx, id, 'x', null, { dedupKey: 'x' })).toBe('not_found');
      expect(await cancelWorkflow(tx, id, null)).toBe('not_found');
      expect(await retryWorkflow(tx, id)).toBe('not_found');
      // Inside a savepoint: the failed statement must not abort the rest of this transaction.
      await expect(
        tx.transaction((sp) => startWorkflow(sp, ref, {}, { id })),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({ code: '23505' }),
      });
    });
    // Without a tenant context the api's role sees no run at all, and cannot start one.
    expect((await app.db.execute(sql`select 1 from wf.runs where id = ${id}`)).rows).toHaveLength(
      0,
    );
    await expect(
      app.db.transaction((tx) => startWorkflow(tx, ref, {}, { id: randomUUID() })),
    ).rejects.toThrow();
  });

  it('fails a run past its deadline', async () => {
    let wf!: Workflow<never, unknown>;
    const { worker } = setup((queue) => {
      wf = implementWorkflow(
        defineWorkflow({ name: 'deadline', version: 1, queue, input: z.object({}), deadline: 500 }),
        async (ctx) => {
          await ctx.sleep('too-long', 700);
          await ctx.step('late', () => 'late');
          return 'never';
        },
      ) as never;
      return [wf];
    });
    const { runId } = (await start(wf, {})) as { runId: string };
    const failed = await until(owner, runId, ['failed'], () => worker.runOnce());
    expect(failed.error).toMatchObject({ type: 'deadline_exceeded' });
  });
});

describe('leases', () => {
  it('refuses every write of a worker that lost its lease (zombie)', async () => {
    const ref = defineWorkflow({
      name: 'zombie',
      version: 1,
      queue: uniqueQueue(),
      input: z.object({}),
    });
    const { runId } = (await inTenant(app, org, (tx) =>
      startWorkflow(tx, ref, {}, { id: randomUUID() }),
    )) as { runId: string };
    const store = new WorkflowStore(app.pool);
    const [a] = await store.claim([ref.queue], 1, 1, 'worker-a');
    expect(a?.id).toBe(runId);
    // Worker A stalls past its lease; worker B takes the run over.
    await sleep(1_200);
    const [b] = await store.claim([ref.queue], 1, 30, 'worker-b');
    expect(b?.leaseToken).toBe(a!.leaseToken + 1);
    const step = {
      key: 'x',
      seq: 1,
      kind: 'step' as const,
      status: 'completed' as const,
      attempts: 1,
      output: 'stale',
    };
    expect((await store.saveStep(runId, a!.leaseToken, step)).ok).toBe(false);
    expect((await store.heartbeat(runId, a!.leaseToken, 30)).ok).toBe(false);
    expect(await store.finish(runId, a!.leaseToken, 'completed', 'stale', null)).toBe(false);
    expect(await store.suspend(runId, a!.leaseToken, 'pending', new Date(), null, null)).toBe(
      false,
    );
    // B's writes go through.
    expect((await store.saveStep(runId, b!.leaseToken, { ...step, output: 'fresh' })).ok).toBe(
      true,
    );
    expect(await store.finish(runId, b!.leaseToken, 'completed', 'fresh', null)).toBe(true);
    expect(await eventTypes(owner, runId)).toEqual([
      'started',
      'claimed',
      'lease_lost',
      'completed',
    ]);
  });

  it('never lets two workers run the same run at once', async () => {
    const queue = uniqueQueue();
    const ref = defineWorkflow({ name: 'contended', version: 1, queue, input: z.object({}) });
    const executions = new Map<string, number>();
    const wf = implementWorkflow(ref, async (ctx) => {
      await ctx.step('work', async () => {
        executions.set(ctx.runId, (executions.get(ctx.runId) ?? 0) + 1);
        await sleep(5);
      });
      return 'ok';
    });
    const workers = [1, 2, 3].map(
      () =>
        new WorkflowWorker({
          pool: app.pool,
          workflows: [wf as never],
          queues: [queue],
          concurrency: 5,
          retentionDays: null,
        }),
    );
    const ids = await inTenant(app, org, async (tx) => {
      const out: string[] = [];
      for (let i = 0; i < 60; i += 1)
        out.push(
          ((await startWorkflow(tx, ref, {}, { id: randomUUID() })) as { runId: string }).runId,
        );
      return out;
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await Promise.all(workers.map((w) => w.runOnce()));
      const left = await owner.db.execute<{ n: number }>(
        sql`select count(*)::int as n from wf.runs where queue = ${queue} and status <> 'completed'`,
      );
      if (left.rows[0]!.n === 0) break;
    }
    expect(ids.every((id) => executions.get(id) === 1)).toBe(true);
  });
});
