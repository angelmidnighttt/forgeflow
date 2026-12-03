// A workflow worker for the crash tests (crash-harness.int.test.ts), run as its own process so it
// can be killed for real. It uses the built engine (dist/).
//
//   node harness-worker.mjs <queue> <crash rate 0-1> [<step ms>]
//
// The harness workflow makes three side effects, each a row of wf_harness_effects keyed by the
// step's idempotency key (counting how often it ran), with a durable sleep between. At each crash
// point (before a side effect, after it but before its checkpoint, before the run ends) the
// process kills itself with the given probability, as a crash at that exact point would.
import pg from 'pg';
import { z } from 'zod';
import { defineWorkflow, implementWorkflow, WorkflowWorker } from '../../dist/index.js';

const [queue, rate = '0', stepMs = '0'] = process.argv.slice(2);
const crashRate = Number(rate);
const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10 });
pool.on('error', () => {});

function maybeCrash() {
  if (Math.random() < crashRate) process.kill(process.pid, 'SIGKILL');
}

const ref = defineWorkflow({
  name: 'harness',
  version: 1,
  queue,
  input: z.object({ n: z.number() }),
});

const harness = implementWorkflow(ref, async (ctx, input) => {
  let total = 0;
  for (let i = 0; i < 3; i += 1) {
    total += await ctx.step(`effect-${i}`, async ({ idempotencyKey }) => {
      maybeCrash();
      if (Number(stepMs) > 0) await new Promise((resolve) => setTimeout(resolve, Number(stepMs)));
      await pool.query(
        `insert into wf_harness_effects (key, run_id) values ($1, $2)
         on conflict (key) do update set executions = wf_harness_effects.executions + 1`,
        [idempotencyKey, ctx.runId],
      );
      maybeCrash();
      return input.n + i;
    });
    if (i === 1) await ctx.sleep('pause', 20);
  }
  maybeCrash();
  return total;
});

const worker = new WorkflowWorker({
  pool,
  workflows: [harness],
  queues: [queue],
  concurrency: 8,
  leaseSeconds: 1,
  pollIntervalMs: 100,
  retentionDays: null,
  observer: { workerError: () => {} },
});
await worker.start();
process.stdout.write('ready\n');
process.on('SIGTERM', () => void worker.stop(2_000).then(() => process.exit(0)));
