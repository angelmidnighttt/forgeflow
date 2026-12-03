// Throughput of the engine itself: runs of three no-op steps, started then executed by in-process
// workers, on the built engine (dist/). Prints the machine, PostgreSQL, and runs/s and steps/s.
//
//   DATABASE_URL=<as forgeflow_app> MIGRATION_DATABASE_URL=<as the owner> \
//     node packages/workflow-engine/bench/throughput.mjs [runs=2000] [workers=1] [concurrency=16]
//
// It creates a throwaway organization and deletes it (and its runs) at the end. Use a database
// migrated to the current schema (the integration tests leave forgeflow_test so).
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { createDatabase, organizations } from '@forgeflow/database';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { defineWorkflow, implementWorkflow, startWorkflow, WorkflowWorker } from '../dist/index.js';

const [runs = 2000, workers = 1, concurrency = 16] = process.argv.slice(2).map(Number);
const appUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!appUrl || !ownerUrl) {
  console.error('Set DATABASE_URL (forgeflow_app) and MIGRATION_DATABASE_URL (the owner).');
  process.exit(2);
}

const STEPS = 3;
const queue = `bench-${randomUUID().slice(0, 8)}`;
const ref = defineWorkflow({
  name: 'bench',
  version: 1,
  queue,
  input: z.object({ n: z.number() }),
});
const bench = implementWorkflow(ref, async (ctx, input) => {
  let total = input.n;
  for (let i = 0; i < STEPS; i += 1) total = await ctx.step(`s${i}`, () => total + 1);
  return total;
});

const owner = createDatabase(ownerUrl, { max: 2 });
const app = createDatabase(appUrl, { max: 4 });
const [org] = await owner.db
  .insert(organizations)
  .values({ name: `bench-${randomUUID().slice(0, 8)}` })
  .returning({ id: organizations.id });

const unfinished = async () => {
  const result = await owner.pool.query(
    `select count(*)::int as n from wf.runs where queue = $1 and status <> 'completed'`,
    [queue],
  );
  return result.rows[0].n;
};

const pools = [];
try {
  const { rows } = await owner.pool.query('select version() as v');

  // Starting: 500 runs per transaction, as a caller starting them in bulk would.
  let t0 = performance.now();
  for (let offset = 0; offset < runs; offset += 500) {
    await app.withTenant({ organizationId: org.id }, async (tx) => {
      for (let n = offset; n < Math.min(runs, offset + 500); n += 1) {
        await startWorkflow(tx, ref, { n }, { id: `bench:${randomUUID()}` });
      }
    });
  }
  const startSeconds = (performance.now() - t0) / 1000;

  // Executing: the workers drain the queue.
  const running = [];
  for (let w = 0; w < workers; w += 1) {
    const pool = createDatabase(appUrl, { max: concurrency + 4 }).pool;
    pools.push(pool);
    running.push(
      new WorkflowWorker({
        pool,
        workflows: [bench],
        queues: [queue],
        concurrency,
        pollIntervalMs: 50,
        retentionDays: null,
      }),
    );
  }
  t0 = performance.now();
  await Promise.all(running.map((worker) => worker.start()));
  while ((await unfinished()) > 0) await new Promise((resolve) => setTimeout(resolve, 50));
  const runSeconds = (performance.now() - t0) / 1000;
  await Promise.all(running.map((worker) => worker.stop(5_000)));

  const cpu = os.cpus();
  const result = {
    machine: `${cpu[0]?.model.trim()} × ${cpu.length}, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.type()} ${os.release()}`,
    node: process.version,
    postgres: rows[0].v.split(',')[0],
    runs,
    stepsPerRun: STEPS,
    workers,
    concurrency,
    startedPerSecond: Math.round(runs / startSeconds),
    runsPerSecond: Math.round(runs / runSeconds),
    stepsPerSecond: Math.round((runs * STEPS) / runSeconds),
    seconds: Number(runSeconds.toFixed(1)),
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  // Its runs go with it (foreign keys cascade).
  await owner.db.delete(organizations).where(eq(organizations.id, org.id));
  await Promise.all(pools.map((pool) => pool.end()));
  await app.close();
  await owner.close();
}
