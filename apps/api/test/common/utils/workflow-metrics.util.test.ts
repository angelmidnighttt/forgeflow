import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  serveWorkflowMetrics,
  type WorkflowMetrics,
} from '../../../src/common/utils/workflow-metrics.util.js';

const RULES = new URL('../../../../../infra/production/prometheus/rules/', import.meta.url);
const port = 20_000 + Math.floor(Math.random() * 20_000);
let metrics: WorkflowMetrics;

beforeAll(async () => {
  metrics = serveWorkflowMetrics(port, async () => [
    { queue: 'default', status: 'pending', runs: 3, lagSeconds: 12.5 },
    { queue: 'default', status: 'sleeping', runs: 2, lagSeconds: 0 },
  ]);
  await metrics.ready;
});

afterAll(() => metrics.shutdown());

/** The names of the samples on /metrics. */
async function scrape(): Promise<Set<string>> {
  const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
  return new Set(
    text
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => line.split(/[{ ]/, 1)[0]!),
  );
}

describe('serveWorkflowMetrics', () => {
  it('serves every metric the production alert rules use, under the same name', async () => {
    const labels = { workflow: 'w' };
    metrics.stepDuration.record(0.2, { ...labels, kind: 'step', outcome: 'completed' });
    metrics.stepRetries.add(1, labels);
    metrics.leaseLost.add(1, labels);
    metrics.nondeterminism.add(1, labels);
    metrics.finished.add(1, { ...labels, status: 'failed' });
    const served = await scrape();

    const used = new Set<string>();
    for (const file of readdirSync(RULES)) {
      for (const name of readFileSync(new URL(file, RULES), 'utf8').match(/\bwf_[a-z_]+\b/g) ??
        []) {
        used.add(name);
      }
    }
    expect(used.size).toBeGreaterThan(0);
    for (const name of used) expect(served).toContain(name);
    expect([...served].sort()).toEqual([
      'wf_lease_lost_total',
      'wf_nondeterminism_total',
      'wf_queue_lag_seconds',
      'wf_runs',
      'wf_runs_finished_total',
      'wf_step_duration_seconds_bucket',
      'wf_step_duration_seconds_count',
      'wf_step_duration_seconds_sum',
      'wf_step_retries_total',
    ]);
  });

  it('reads the gauges at each scrape', async () => {
    const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    expect(text).toContain('wf_runs{queue="default",status="pending"} 3');
    expect(text).toContain('wf_queue_lag_seconds{queue="default"} 12.5');
  });
});
