import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import type pg from 'pg';
import type { Workflow } from './define.js';
import { RunExecution, type RunOutcome, type WorkflowObserver } from './executor.js';
import { WorkflowStore } from './store.js';

/** The NOTIFY channel engine functions wake workers on (payload: the queue). */
export const WORKFLOW_CHANNEL = 'forgeflow_wf';

export interface WorkflowWorkerOptions {
  /** A pool of the api's role (the engine's functions do the rest). */
  pool: pg.Pool;
  workflows: Workflow<never, unknown>[];
  queues?: string[];
  /** Runs executed at once (default 4). */
  concurrency?: number;
  /** A claim lasts this long; renewed every third of it (default 30). */
  leaseSeconds?: number;
  /** Polling between notifications, ±25 % jitter (default 2000). */
  pollIntervalMs?: number;
  /** A run claimed more often than this fails (default 20). */
  maxClaims?: number;
  /** Largest step or run output, as JSON (default 256 KiB). */
  maxOutputBytes?: number;
  /** Finished runs older than this are deleted (default 30; null: never). */
  retentionDays?: number | null;
  /** Shows in the runs' lease_owner. */
  owner?: string;
  observer?: WorkflowObserver;
}

/**
 * Runs workflows: claims due runs of its queues, executes them (replaying finished steps), and
 * lets them go when they sleep or wait. Woken by NOTIFY on WORKFLOW_CHANNEL, with polling in case
 * a notification is missed. Several workers (processes) can share the queues: claims use
 * FOR UPDATE SKIP LOCKED, and a run whose worker dies is claimed again once its lease ends.
 */
export class WorkflowWorker {
  readonly store: WorkflowStore;
  private readonly registry = new Map<string, Workflow<never, unknown>>();
  private readonly queues: string[];
  private readonly concurrency: number;
  private readonly leaseSeconds: number;
  private readonly pollIntervalMs: number;
  private readonly maxClaims: number;
  private readonly maxOutputBytes: number;
  private readonly retentionDays: number | null;
  private readonly owner: string;
  private readonly observer: WorkflowObserver;
  private readonly active = new Map<RunExecution, Promise<RunOutcome>>();
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private listener: pg.PoolClient | undefined;
  private retention: NodeJS.Timeout | undefined;

  constructor(private readonly options: WorkflowWorkerOptions) {
    this.store = new WorkflowStore(options.pool);
    for (const workflow of options.workflows) {
      const id = `${workflow.name}@${workflow.version}`;
      if (this.registry.has(id)) throw new Error(`Workflow ${id} is registered twice`);
      this.registry.set(id, workflow);
    }
    this.queues = options.queues ?? [...new Set(options.workflows.map((w) => w.queue))];
    this.concurrency = options.concurrency ?? 4;
    this.leaseSeconds = options.leaseSeconds ?? 30;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxClaims = options.maxClaims ?? 20;
    this.maxOutputBytes = options.maxOutputBytes ?? 256 * 1024;
    this.retentionDays = options.retentionDays === undefined ? 30 : options.retentionDays;
    this.owner = options.owner ?? `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
    this.observer = options.observer ?? {};
  }

  /** Runs being executed now. */
  get busy(): number {
    return this.active.size;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.listen();
    this.loop = this.run();
    if (this.retentionDays !== null) {
      const purge = () => void this.purge();
      setTimeout(purge, 60_000).unref();
      this.retention = setInterval(purge, 3_600_000);
      this.retention.unref();
    }
  }

  /**
   * Stops claiming, gives the runs in hand `graceMs` to finish, then asks them to let go at their
   * next step boundary and waits a little more. A run still busy after that keeps its lease until
   * it ends, and another worker takes it over.
   */
  async stop(graceMs = 20_000): Promise<void> {
    if (!this.running) return;
    this.running = false;
    clearInterval(this.retention);
    this.wake?.();
    await this.loop;
    const all = () => Promise.allSettled([...this.active.values()]);
    if (!(await settledWithin(all(), graceMs))) {
      for (const execution of this.active.keys()) execution.release();
      if (!(await settledWithin(all(), 5_000))) {
        for (const execution of this.active.keys()) execution.stop();
      }
    }
    this.listener?.release();
    this.listener = undefined;
  }

  /** Claims what is due now (up to the free slots) and executes it; for tests and the loop. */
  async runOnce(): Promise<RunOutcome[]> {
    const started = await this.claimAndStart();
    return Promise.all(started);
  }

  /** runOnce until nothing is due; for tests. */
  async drain(maxRounds = 1_000): Promise<number> {
    let total = 0;
    for (let round = 0; round < maxRounds; round += 1) {
      const outcomes = await this.runOnce();
      if (outcomes.length === 0) return total;
      total += outcomes.length;
    }
    throw new Error(`Still runs to execute after ${maxRounds} rounds`);
  }

  private async claimAndStart(): Promise<Promise<RunOutcome>[]> {
    const free = this.concurrency - this.active.size;
    if (free <= 0) return [];
    const runs = await this.store.claim(this.queues, free, this.leaseSeconds, this.owner);
    return runs.map((run) => {
      this.observer.runClaimed?.(run);
      const execution = new RunExecution(
        run,
        this.registry.get(`${run.workflowName}@${run.workflowVersion}`),
        this.store,
        {
          leaseSeconds: this.leaseSeconds,
          maxClaims: this.maxClaims,
          maxOutputBytes: this.maxOutputBytes,
          observer: this.observer,
        },
      );
      const outcome = execution.execute().catch((error: unknown) => {
        // A database error while writing: the lease runs out and the run is claimed again.
        this.observer.workerError?.(`Execution of run ${run.id} failed`, error);
        return 'lease_lost' as const;
      });
      this.active.set(execution, outcome);
      void outcome.finally(() => {
        this.active.delete(execution);
        this.wake?.();
      });
      return outcome;
    });
  }

  private async run(): Promise<void> {
    while (this.running) {
      let claimed = 0;
      try {
        claimed = (await this.claimAndStart()).length;
      } catch (error) {
        this.observer.workerError?.('Claiming workflow runs failed', error);
      }
      if (!this.running) break;
      // Full: wait for a slot. Got a full batch: look again at once. Otherwise sleep until woken.
      if (claimed > 0 && this.active.size < this.concurrency) continue;
      const jitter = 0.75 + Math.random() * 0.5;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.pollIntervalMs * jitter);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
      if (!this.listener && this.running) await this.listen();
    }
  }

  private async listen(): Promise<void> {
    try {
      const client = await this.options.pool.connect();
      client.on('notification', (message) => {
        if (
          message.channel === WORKFLOW_CHANNEL &&
          (!message.payload || this.queues.includes(message.payload))
        ) {
          this.wake?.();
        }
      });
      client.on('error', (error) => {
        this.observer.workerError?.(
          'The LISTEN connection failed; polling until it is back',
          error,
        );
        client.release(error);
        if (this.listener === client) this.listener = undefined;
      });
      await client.query(`LISTEN ${WORKFLOW_CHANNEL}`);
      this.listener = client;
    } catch (error) {
      this.observer.workerError?.('LISTEN failed; polling until it works', error);
    }
  }

  private async purge(): Promise<void> {
    if (this.retentionDays === null) return;
    try {
      const now = await this.store.now();
      const before = new Date(now.getTime() - this.retentionDays * 86_400_000);
      while ((await this.store.purgeFinished(before, 500)) === 500 && this.running) {
        // Batches, so one purge never holds many locks at once.
      }
    } catch (error) {
      this.observer.workerError?.('Deleting old workflow runs failed', error);
    }
  }
}

async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const result = await Promise.race([work.then(() => true as const), timeout]);
  clearTimeout(timer);
  return result;
}
