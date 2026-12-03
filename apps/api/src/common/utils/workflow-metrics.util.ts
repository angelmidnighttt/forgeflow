import type { Counter, Histogram } from '@opentelemetry/api';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { MeterProvider } from '@opentelemetry/sdk-metrics';

/** Unfinished runs of a queue in one status, and how long its oldest due run has waited. */
export interface QueueStats {
  queue: string;
  status: string;
  runs: number;
  lagSeconds: number;
}

/** The workflow worker's instruments, served on /metrics for Prometheus. */
export interface WorkflowMetrics {
  stepDuration: Histogram;
  stepRetries: Counter;
  leaseLost: Counter;
  nondeterminism: Counter;
  finished: Counter;
  /** Settles once /metrics listens (or could not). */
  ready: Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Serves the workflow metrics on `port` (/metrics), apart from the traces' global provider. The
 * gauges are read with `stats` at each scrape. The exporter appends `_total` to counters but no
 * unit, so the names in seconds say so themselves: infra/production/prometheus/rules use these
 * names (wf_runs, wf_queue_lag_seconds, wf_step_duration_seconds_bucket, wf_step_retries_total,
 * wf_lease_lost_total, wf_nondeterminism_total, wf_runs_finished_total).
 */
export function serveWorkflowMetrics(
  port: number,
  stats: () => Promise<QueueStats[]>,
): WorkflowMetrics {
  let settle: (error: Error | void) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    settle = (error) => (error ? reject(error) : resolve());
  });
  // Nobody may wait for it: a failure to listen must not be an unhandled rejection.
  ready.catch(() => undefined);
  const exporter = new PrometheusExporter(
    { port, host: '0.0.0.0', withoutScopeInfo: true, withoutTargetInfo: true },
    (error) => settle(error),
  );
  const provider = new MeterProvider({ readers: [exporter] });
  const meter = provider.getMeter('forgeflow-workflow');

  const runs = meter.createObservableGauge('wf.runs', {
    description: 'Unfinished workflow runs by queue and status.',
  });
  const lag = meter.createObservableGauge('wf_queue_lag_seconds', {
    unit: 's',
    description: 'How long the oldest due run of the queue has waited for a worker.',
  });
  meter.addBatchObservableCallback(
    async (result) => {
      const lagByQueue = new Map<string, number>();
      for (const row of await stats()) {
        result.observe(runs, row.runs, { queue: row.queue, status: row.status });
        lagByQueue.set(row.queue, Math.max(lagByQueue.get(row.queue) ?? 0, row.lagSeconds));
      }
      // The default queue always has a lag, 0 when empty: an alert on it never lacks data.
      if (!lagByQueue.has('default')) lagByQueue.set('default', 0);
      for (const [queue, seconds] of lagByQueue) result.observe(lag, seconds, { queue });
    },
    [runs, lag],
  );

  return {
    stepDuration: meter.createHistogram('wf_step_duration_seconds', {
      unit: 's',
      description: 'Duration of workflow step attempts.',
      advice: { explicitBucketBoundaries: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60] },
    }),
    stepRetries: meter.createCounter('wf.step.retries', {
      description: 'Failed step attempts with another attempt scheduled.',
    }),
    leaseLost: meter.createCounter('wf.lease.lost', {
      description: 'Runs whose worker lost its lease (taken over from a dead or stalled worker).',
    }),
    nondeterminism: meter.createCounter('wf.nondeterminism', {
      description: 'Runs failed because their steps came in another order than before.',
    }),
    finished: meter.createCounter('wf.runs.finished', {
      description: 'Runs that ended, by status.',
    }),
    ready,
    shutdown: () => provider.shutdown(),
  };
}
