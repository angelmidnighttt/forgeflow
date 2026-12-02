import { describe, expect, it } from '@jest/globals';
import type { LogData, MetricData, TraceData } from '@forgeflow/contracts';
import {
  metricStepSeconds,
  toLogEvidence,
  toMetricEvidence,
  toTraceSpans,
  toTraceSummaries,
  UnexpectedAnswerError,
} from '../../../src/common/utils/telemetry-results.util.js';

const matrix = (result: unknown[]) => ({
  status: 'success',
  data: { resultType: 'matrix', result },
});

describe('metricStepSeconds', () => {
  it('splits the window in about 200 steps, never under 15 seconds', () => {
    const start = new Date('2026-12-01T10:00:00Z');
    expect(metricStepSeconds({ start, end: new Date('2026-12-01T11:00:00Z') })).toBe(18);
    expect(metricStepSeconds({ start, end: new Date('2026-12-01T10:10:00Z') })).toBe(15);
  });
});

describe('toMetricEvidence', () => {
  it('keeps the series with the highest peaks and says how many there were', () => {
    const result = Array.from({ length: 8 }, (_, i) => ({
      metric: { pod: `p${i}` },
      values: [
        [1000, String(i)],
        [1015, 'NaN'],
      ],
    }));
    const evidence = toMetricEvidence(matrix(result), 15);
    const data = evidence.data as MetricData;
    expect(evidence.status).toBe('truncated');
    expect(evidence.note).toContain('5 series with the highest peaks, of 8');
    expect(data.series.map((s) => s.labels.pod)).toEqual(['p7', 'p6', 'p5', 'p4', 'p3']);
    expect(data.series[0]!.points).toEqual([
      [1000, 7],
      [1015, null],
    ]);
  });

  it('thins long series to the point limit', () => {
    const values = Array.from({ length: 1000 }, (_, i) => [i * 15, '1']);
    const evidence = toMetricEvidence(matrix([{ metric: {}, values }]), 15);
    const data = evidence.data as MetricData;
    expect(evidence.status).toBe('truncated');
    expect(data.series[0]!.points.length).toBeLessThanOrEqual(240);
  });

  it('says when nothing matched, and refuses what is not a Prometheus answer', () => {
    expect(toMetricEvidence(matrix([]), 15)).toMatchObject({ status: 'empty' });
    expect(() => toMetricEvidence({ status: 'error' }, 15)).toThrow(UnexpectedAnswerError);
  });
});

describe('toLogEvidence', () => {
  const streams = (result: unknown[]) => ({
    status: 'success',
    data: { resultType: 'streams', result },
  });

  it('merges streams newest first, redacting secrets and cutting long lines', () => {
    const evidence = toLogEvidence(
      streams([
        {
          stream: { app: 'shop' },
          values: [
            ['1764583200000000000', 'old line'],
            ['1764583202000000000', `password=hunter2 ${'x'.repeat(2000)}`],
          ],
        },
        {
          stream: { app: 'pay', flags: '1', observed_timestamp: '1', trace_id: 'ab12' },
          values: [['1764583201000000000', 'middle line']],
        },
      ]),
    );
    const data = evidence.data as LogData;
    expect(data.lines.map((l) => l.labels.app)).toEqual(['shop', 'pay', 'shop']);
    // Loki's per-line OTLP metadata that says nothing is dropped; the trace id stays.
    expect(data.lines[1]!.labels).toEqual({ app: 'pay', trace_id: 'ab12' });
    expect(data.lines[0]!.line.startsWith('password=[REDACTED] ')).toBe(true);
    expect(data.lines[0]!.line.length).toBeLessThanOrEqual(1001);
    expect(data.lines[2]!.at).toBe('2025-12-01T10:00:00.000Z');
    expect(evidence.status).toBe('truncated');
    expect(evidence.note).toContain('cut');
  });

  it('says when the window has no lines, and refuses a metric query', () => {
    expect(toLogEvidence(streams([]))).toMatchObject({ status: 'empty' });
    expect(
      toLogEvidence({ status: 'success', data: { resultType: 'matrix', result: [] } }),
    ).toMatchObject({ status: 'error' });
  });
});

describe('toTraceSummaries', () => {
  it('lists traces newest first, with their link when the datasource has a template', () => {
    const { traces, total } = toTraceSummaries(
      {
        traces: [
          {
            traceID: 'AB12',
            rootServiceName: 'shop',
            rootTraceName: 'GET /',
            startTimeUnixNano: '1764583200000000000',
            durationMs: 12,
          },
          { traceID: 'cd34', startTimeUnixNano: '1764583260000000000' },
        ],
      },
      'https://grafana.example.com/explore?trace={traceId}',
    );
    expect(total).toBe(2);
    expect(traces.map((t) => t.traceId)).toEqual(['cd34', 'ab12']);
    expect(traces[1]).toMatchObject({
      rootService: 'shop',
      durationMs: 12,
      url: 'https://grafana.example.com/explore?trace=ab12',
    });
    expect(traces[0]).toMatchObject({ rootService: '', durationMs: 0 });
  });

  it('accepts an answer without traces', () => {
    expect(toTraceSummaries({ metrics: {} }, null)).toEqual({ traces: [], total: 0 });
  });
});

describe('toTraceSpans', () => {
  it('orders spans by start, with their depth, service and error flag', () => {
    const spans: TraceData['traces'][number]['spans'] = toTraceSpans({
      batches: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  spanId: 'b',
                  parentSpanId: 'a',
                  name: 'SELECT',
                  startTimeUnixNano: '1000002000000',
                  endTimeUnixNano: '1000005000000',
                  status: { code: 'STATUS_CODE_ERROR' },
                },
                {
                  spanId: 'a',
                  name: 'GET /checkout',
                  startTimeUnixNano: '1000000000000',
                  endTimeUnixNano: '1000010000000',
                },
              ],
            },
          ],
        },
      ],
    });
    expect(spans).toEqual([
      {
        name: 'GET /checkout',
        service: 'shop',
        offsetMs: 0,
        durationMs: 10,
        error: false,
        depth: 0,
      },
      { name: 'SELECT', service: 'shop', offsetMs: 2, durationMs: 3, error: true, depth: 1 },
    ]);
  });

  it('reads the v2 shape too, and refuses something else', () => {
    expect(toTraceSpans({ trace: { resourceSpans: [] } })).toEqual([]);
    expect(() => toTraceSpans({ hello: 'world' })).toThrow(UnexpectedAnswerError);
  });
});
