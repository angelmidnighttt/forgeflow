import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { DatabaseHandle } from '@forgeflow/database';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { defineWorkflow, startWorkflow } from '../src/index.js';
import { createOrganization, databases, inTenant, sleep, uniqueQueue } from './support.js';

// Required tests #7 (crash harness) and #2 (a worker killed mid-workflow), docs/phases/phase-05.
// Workers are real processes (test/fixtures/harness-worker.mjs, on the built engine) killed with
// SIGKILL: by the test at random moments, and by themselves at random crash points.

const SCRIPT = fileURLToPath(new URL('./fixtures/harness-worker.mjs', import.meta.url));

let app: DatabaseHandle;
let owner: DatabaseHandle;
let org: string;
const children = new Set<ChildProcess>();

beforeAll(async () => {
  ({ app, owner } = databases());
  org = await createOrganization(owner);
  await owner.db.execute(sql`
    create table if not exists wf_harness_effects (
      key text primary key,
      run_id text not null,
      executions integer not null default 1
    )`);
});

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL');
  await app.close();
  await owner.close();
});

/** Starts a worker process and resolves once it listens. */
function spawnWorker(queue: string, crashRate: number, stepMs = 0): Promise<ChildProcess> {
  const child = spawn(process.execPath, [SCRIPT, queue, String(crashRate), String(stepMs)], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return new Promise((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('ready')) resolve(child);
    });
    child.on('exit', (code, signal) =>
      reject(new Error(`worker exited early (${code ?? signal})`)),
    );
  });
}

async function startRuns(queue: string, count: number): Promise<string[]> {
  const ref = defineWorkflow({
    name: 'harness',
    version: 1,
    queue,
    input: z.object({ n: z.number() }),
  });
  const ids: string[] = [];
  for (let offset = 0; offset < count; offset += 200) {
    await inTenant(app, org, async (tx) => {
      for (let i = offset; i < Math.min(count, offset + 200); i += 1) {
        const id = `harness:${randomUUID()}`;
        await startWorkflow(tx, ref, { n: i }, { id });
        ids.push(id);
      }
    });
  }
  return ids;
}

async function unfinished(queue: string): Promise<number> {
  const result = await owner.db.execute<{ n: number }>(
    sql`select count(*)::int as n from wf.runs where queue = ${queue} and status <> 'completed'`,
  );
  return result.rows[0]!.n;
}

describe('crashes', () => {
  it('finishes 1,000 runs while workers are killed at random points, each step completed once (test #7)', async () => {
    const queue = uniqueQueue();
    const ids = await startRuns(queue, 1_000);
    const workers = await Promise.all([0, 1, 2, 3].map(() => spawnWorker(queue, 0.004)));
    const alive = new Set(workers);
    let killedByTest = 0;
    const deadline = Date.now() + 170_000;

    while ((await unfinished(queue)) > 0) {
      if (Date.now() > deadline) throw new Error(`${await unfinished(queue)} runs did not finish`);
      // Replace the workers that crashed themselves, and now and then kill one at a random moment.
      // The first round always kills one: on a fast machine the runs can all finish before a
      // random kill comes up, and the test would not have killed anything.
      for (const child of [...alive]) {
        if (child.exitCode !== null || child.signalCode !== null) {
          alive.delete(child);
          alive.add(await spawnWorker(queue, 0.004));
        }
      }
      if (killedByTest === 0 || Math.random() < 0.3) {
        const victims = [...alive];
        const victim = victims[Math.floor(Math.random() * victims.length)]!;
        victim.kill('SIGKILL');
        killedByTest += 1;
      }
      await sleep(400);
    }
    for (const child of alive) child.kill('SIGKILL');

    // Every run completed with the right output.
    const outputs = await owner.db.execute<{ id: string; output: number }>(
      sql`select id, output from wf.runs where queue = ${queue}`,
    );
    expect(outputs.rows).toHaveLength(1_000);
    const byId = new Map(outputs.rows.map((r) => [r.id, r.output]));
    ids.forEach((id, n) => expect(byId.get(id)).toBe(3 * n + 3));

    // Each step was recorded completed exactly once, whatever the crashes.
    const twice = await owner.db.execute(sql`
      select e.run_id, e.data->>'step' as step, count(*) from wf.events e
       join wf.runs r on r.id = e.run_id
      where r.queue = ${queue} and e.type = 'step_completed'
      group by 1, 2 having count(*) <> 1`);
    expect(twice.rows).toEqual([]);
    const completedSteps = await owner.db.execute<{ n: number }>(sql`
      select count(*)::int as n from wf.steps s join wf.runs r on r.id = s.run_id
       where r.queue = ${queue} and s.kind = 'step' and s.status = 'completed'`);
    expect(completedSteps.rows[0]!.n).toBe(3_000);

    // Every side effect happened, deduplicated by its idempotency key; some ran more than once.
    const effects = await owner.db.execute<{ keys: number; reruns: number }>(sql`
      select count(*)::int as keys, count(*) filter (where executions > 1)::int as reruns
        from wf_harness_effects where run_id like 'harness:%'
         and run_id in (select id from wf.runs where queue = ${queue})`);
    expect(effects.rows[0]!.keys).toBe(3_000);

    // The crashes did happen, and other workers took the runs over.
    const lost = await owner.db.execute<{ n: number }>(sql`
      select count(*)::int as n from wf.events e join wf.runs r on r.id = e.run_id
       where r.queue = ${queue} and e.type = 'lease_lost'`);
    expect(lost.rows[0]!.n).toBeGreaterThan(0);
    expect(killedByTest).toBeGreaterThan(0);
  }, 200_000);

  it('a run whose worker is killed mid-workflow is finished by another worker (test #2)', async () => {
    const queue = uniqueQueue();
    const [id] = await startRuns(queue, 1);
    // Slow steps, so the kill lands while a step is running.
    const first = await spawnWorker(queue, 0, 1_500);
    const deadline = Date.now() + 30_000;
    for (;;) {
      const steps = await owner.db.execute<{ n: number }>(
        sql`select count(*)::int as n from wf.steps where run_id = ${id} and status = 'completed'`,
      );
      if (steps.rows[0]!.n >= 1) break;
      if (Date.now() > deadline) throw new Error('the first step never completed');
      await sleep(100);
    }
    first.kill('SIGKILL');
    await spawnWorker(queue, 0, 10);
    while ((await unfinished(queue)) > 0) {
      if (Date.now() > deadline) throw new Error('the run was not finished by the second worker');
      await sleep(200);
    }
    const events = await owner.db.execute<{ type: string }>(
      sql`select type from wf.events where run_id = ${id} order by id`,
    );
    expect(events.rows.map((e) => e.type)).toContain('lease_lost');
    const owners = await owner.db.execute<{ n: number }>(sql`
      select count(distinct data->>'owner')::int as n from wf.events
       where run_id = ${id} and type in ('claimed', 'lease_lost')`);
    expect(owners.rows[0]!.n).toBe(2);
  }, 60_000);
});
