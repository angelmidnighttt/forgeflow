import type { LogData, MetricData, TraceData } from '@forgeflow/contracts';
import { z } from 'zod';
import {
  LOG_LINE_MAX_CHARS,
  LOG_MAX_LINES,
  METRIC_MAX_POINTS,
  METRIC_MAX_SERIES,
  METRIC_MIN_STEP_SECONDS,
  METRIC_TARGET_POINTS,
  TRACE_MAX_RESULTS,
  TRACE_MAX_SPANS,
} from '../constants/telemetry.constants.js';
import type { EvidenceResult, QueryWindow } from '../types/telemetry.types.js';
import { redactSecrets } from './telemetry-redaction.util.js';

/** Label sets are kept to this many labels, each value to this many characters. */
const MAX_LABELS = 20;
const MAX_LABEL_CHARS = 200;

/** Thrown when an answer is not shaped as the backend's API documents. */
export class UnexpectedAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnexpectedAnswerError';
  }
}

function parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const result = schema.safeParse(json);
  if (!result.success) throw new UnexpectedAnswerError(`It did not answer as ${what} does.`);
  return result.data;
}

/**
 * Structured metadata Loki adds to every OTLP log line that says nothing about the incident (it
 * returns it merged into the line's labels).
 */
const NOISE_LABELS: ReadonlySet<string> = new Set([
  'observed_timestamp',
  'flags',
  'severity_number',
  'scope_name',
  'scope_version',
]);

function boundedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels)
      .filter(([name]) => !NOISE_LABELS.has(name))
      .slice(0, MAX_LABELS)
      .map(([name, value]) => [name, redactSecrets(value).slice(0, MAX_LABEL_CHARS)]),
  );
}

/** Nanoseconds since the epoch (a decimal string) as an ISO date. */
function isoFromNanos(nanos: string): string {
  return new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString();
}

// ----------------------------------------------------------------------------------- Prometheus

/** The step of a range query over `window`: about METRIC_TARGET_POINTS points, ≥ 15 s. */
export function metricStepSeconds(window: QueryWindow): number {
  const seconds = (window.end.getTime() - window.start.getTime()) / 1000;
  return Math.max(METRIC_MIN_STEP_SECONDS, Math.ceil(seconds / METRIC_TARGET_POINTS));
}

const prometheusMatrix = z.object({
  status: z.literal('success'),
  data: z.object({
    resultType: z.literal('matrix'),
    result: z.array(
      z.object({
        metric: z.record(z.string(), z.string()),
        values: z.array(z.tuple([z.number(), z.string()])),
      }),
    ),
  }),
});

/**
 * A Prometheus range query's answer as evidence: the METRIC_MAX_SERIES series with the highest
 * peaks, at most METRIC_MAX_POINTS points each (thinned evenly beyond that).
 */
export function toMetricEvidence(json: unknown, stepSeconds: number): EvidenceResult {
  const { result } = parse(prometheusMatrix, json, 'a Prometheus range query').data;
  const series = result.map((s) => {
    const points = s.values.map(([at, raw]): [number, number | null] => {
      const value = Number(raw);
      return [at, Number.isFinite(value) ? value : null];
    });
    const peak = Math.max(-Infinity, ...points.map(([, v]) => v ?? -Infinity));
    return { labels: boundedLabels(s.metric), points, peak };
  });
  series.sort((a, b) => b.peak - a.peak);
  const kept = series.slice(0, METRIC_MAX_SERIES);
  const notes: string[] = [];
  if (series.length > kept.length) {
    notes.push(`The ${kept.length} series with the highest peaks, of ${series.length}.`);
  }
  let thinned = false;
  const data: MetricData = {
    stepSeconds,
    series: kept.map(({ labels, points }) => {
      if (points.length <= METRIC_MAX_POINTS) return { labels, points };
      thinned = true;
      const stride = Math.ceil(points.length / METRIC_MAX_POINTS);
      return { labels, points: points.filter((_, i) => i % stride === 0) };
    }),
  };
  if (thinned) notes.push(`Thinned to at most ${METRIC_MAX_POINTS} points per series.`);
  if (series.length === 0) {
    return { status: 'empty', data, note: 'No series matched in the window.' };
  }
  return {
    status: notes.length > 0 ? 'truncated' : 'ok',
    data,
    note: notes.length > 0 ? notes.join(' ') : null,
  };
}

// ----------------------------------------------------------------------------------------- Loki

const lokiAnswer = z.object({
  status: z.literal('success'),
  data: z.object({ resultType: z.string(), result: z.array(z.unknown()) }),
});
const lokiStreams = z.array(
  z.object({
    stream: z.record(z.string(), z.string()),
    values: z.array(z.tuple([z.string().regex(/^\d+$/), z.string()])),
  }),
);

/**
 * A Loki range query's answer (queried newest first, LOG_MAX_LINES at most) as evidence: lines
 * newest first, secrets redacted, each cut at LOG_LINE_MAX_CHARS.
 */
export function toLogEvidence(json: unknown): EvidenceResult {
  const { data } = parse(lokiAnswer, json, 'a Loki range query');
  if (data.resultType !== 'streams') {
    return {
      status: 'error',
      data: null,
      note: 'This is a metric query (it returns numbers): a log template needs a log query, a stream selector with filters.',
    };
  }
  const streams = parse(lokiStreams, data.result, 'a Loki log query');
  const lines = streams
    .flatMap((s) =>
      s.values.map(([nanos, line]) => ({ nanos: BigInt(nanos), line, stream: s.stream })),
    )
    .sort((a, b) => (a.nanos === b.nanos ? 0 : a.nanos > b.nanos ? -1 : 1));
  const kept = lines.slice(0, LOG_MAX_LINES);
  let cut = false;
  const out: LogData = {
    lines: kept.map(({ nanos, line, stream }) => {
      let text = redactSecrets(line);
      if (text.length > LOG_LINE_MAX_CHARS) {
        cut = true;
        text = `${text.slice(0, LOG_LINE_MAX_CHARS)}…`;
      }
      return { at: isoFromNanos(nanos.toString()), line: text, labels: boundedLabels(stream) };
    }),
  };
  if (kept.length === 0) return { status: 'empty', data: out, note: 'No log lines in the window.' };
  const notes: string[] = [];
  if (lines.length >= LOG_MAX_LINES) {
    notes.push(`The newest ${LOG_MAX_LINES} lines of the window; there may be more.`);
  }
  if (cut) notes.push(`Lines over ${LOG_LINE_MAX_CHARS} characters are cut.`);
  return {
    status: notes.length > 0 ? 'truncated' : 'ok',
    data: out,
    note: notes.length > 0 ? notes.join(' ') : null,
  };
}

// ---------------------------------------------------------------------------------------- Tempo

const tempoSearch = z.object({
  traces: z
    .array(
      z.object({
        traceID: z.string().regex(/^[0-9a-fA-F]{1,32}$/),
        rootServiceName: z.string().optional(),
        rootTraceName: z.string().optional(),
        startTimeUnixNano: z.string().regex(/^\d+$/),
        durationMs: z.number().optional(),
      }),
    )
    .default([]),
});

type TraceSummary = TraceData['traces'][number];

/** A Tempo search's answer: the traces found, newest first, TRACE_MAX_RESULTS at most. */
export function toTraceSummaries(
  json: unknown,
  traceUrlTemplate: string | null,
): { traces: TraceSummary[]; total: number } {
  const { traces } = parse(tempoSearch, json, 'a Tempo search');
  const sorted = [...traces].sort((a, b) =>
    BigInt(a.startTimeUnixNano) === BigInt(b.startTimeUnixNano)
      ? 0
      : BigInt(a.startTimeUnixNano) > BigInt(b.startTimeUnixNano)
        ? -1
        : 1,
  );
  return {
    total: traces.length,
    traces: sorted.slice(0, TRACE_MAX_RESULTS).map((t) => ({
      traceId: t.traceID.toLowerCase(),
      rootService: t.rootServiceName ?? '',
      rootName: t.rootTraceName ?? '',
      at: isoFromNanos(t.startTimeUnixNano),
      durationMs: t.durationMs ?? 0,
      spans: null,
      url: traceUrlTemplate
        ? traceUrlTemplate.replaceAll('{traceId}', encodeURIComponent(t.traceID.toLowerCase()))
        : null,
    })),
  };
}

const otlpValue = z.object({ stringValue: z.string().optional() }).loose();
const otlpSpan = z
  .object({
    spanId: z.string(),
    parentSpanId: z.string().optional(),
    name: z.string().default(''),
    startTimeUnixNano: z.union([z.string(), z.number()]),
    endTimeUnixNano: z.union([z.string(), z.number()]),
    status: z
      .object({ code: z.union([z.string(), z.number()]).optional() })
      .loose()
      .optional(),
  })
  .loose();
const otlpScope = z.object({ spans: z.array(otlpSpan).default([]) }).loose();
const otlpResourceSpans = z
  .object({
    resource: z
      .object({
        attributes: z.array(z.object({ key: z.string(), value: otlpValue })).default([]),
      })
      .loose()
      .optional(),
    scopeSpans: z.array(otlpScope).optional(),
    instrumentationLibrarySpans: z.array(otlpScope).optional(),
  })
  .loose();
/** /api/traces/<id> answers { batches }; /api/v2/traces/<id> { trace: { resourceSpans } }. */
const tempoTrace = z
  .object({
    batches: z.array(otlpResourceSpans).optional(),
    resourceSpans: z.array(otlpResourceSpans).optional(),
    trace: z
      .object({ resourceSpans: z.array(otlpResourceSpans).optional() })
      .loose()
      .optional(),
  })
  .loose();

/** A trace's spans (OTLP JSON from Tempo): the first TRACE_MAX_SPANS by start, with depth. */
export function toTraceSpans(json: unknown): NonNullable<TraceSummary['spans']> {
  const parsed = parse(tempoTrace, json, 'a Tempo trace');
  const resources = parsed.batches ?? parsed.trace?.resourceSpans ?? parsed.resourceSpans;
  if (!resources) throw new UnexpectedAnswerError('It did not answer as a Tempo trace does.');
  const spans = resources.flatMap((r) => {
    const service =
      r.resource?.attributes.find((a) => a.key === 'service.name')?.value.stringValue ?? '';
    return [...(r.scopeSpans ?? []), ...(r.instrumentationLibrarySpans ?? [])].flatMap((scope) =>
      scope.spans.map((s) => ({
        id: s.spanId,
        parent: s.parentSpanId ?? '',
        name: s.name,
        service,
        start: BigInt(s.startTimeUnixNano),
        end: BigInt(s.endTimeUnixNano),
        error: s.status?.code === 2 || s.status?.code === 'STATUS_CODE_ERROR',
      })),
    );
  });
  if (spans.length === 0) return [];
  spans.sort((a, b) => (a.start === b.start ? 0 : a.start < b.start ? -1 : 1));
  const traceStart = spans[0]!.start;
  const byId = new Map(spans.map((s) => [s.id, s]));
  const depthOf = (span: (typeof spans)[number]): number => {
    let depth = 0;
    for (let p = byId.get(span.parent); p && depth < 64; p = byId.get(p.parent)) depth += 1;
    return depth;
  };
  const ms = (nanos: bigint) => Math.round(Number(nanos) / 1_000) / 1_000;
  return spans.slice(0, TRACE_MAX_SPANS).map((s) => ({
    name: s.name.slice(0, MAX_LABEL_CHARS),
    service: s.service.slice(0, MAX_LABEL_CHARS),
    offsetMs: ms(s.start - traceStart),
    durationMs: ms(s.end > s.start ? s.end - s.start : 0n),
    error: s.error,
    depth: depthOf(s),
  }));
}
