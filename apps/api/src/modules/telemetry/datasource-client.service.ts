import { performance } from 'node:perf_hooks';
import { Inject, Injectable } from '@nestjs/common';
import {
  DATASOURCE_FOR_TEMPLATE,
  type DatasourceTestResult,
  type TemplateKind,
  type TraceData,
} from '@forgeflow/contracts';
import { z } from 'zod';
import {
  LOG_MAX_LINES,
  TRACE_DETAILED,
  TRACE_MAX_RESULTS,
} from '../../common/constants/telemetry.constants.js';
import type {
  DatasourceConnection,
  EvidenceResult,
  QueryWindow,
} from '../../common/types/telemetry.types.js';
import {
  metricStepSeconds,
  toLogEvidence,
  toMetricEvidence,
  toTraceSpans,
  toTraceSummaries,
  UnexpectedAnswerError,
} from '../../common/utils/telemetry-results.util.js';
import { TelemetryHttpService, TelemetryRequestError } from './telemetry-http.service.js';

const success = z.object({ status: z.literal('success') }).loose();
const lokiLabels = z.object({
  status: z.literal('success'),
  data: z.array(z.string()).default([]),
});
const tempoTags = z.object({ tagNames: z.array(z.string()).default([]) }).loose();
const instantAnswer = z
  .object({
    status: z.literal('success'),
    data: z.object({
      resultType: z.string(),
      result: z.union([
        z.array(z.object({ value: z.tuple([z.number(), z.string()]) }).loose()),
        z.tuple([z.number(), z.string()]),
        z.array(z.unknown()),
      ]),
    }),
  })
  .loose();

const seconds = (date: Date) => (date.getTime() / 1000).toFixed(3);
const nanos = (date: Date) => (BigInt(date.getTime()) * 1_000_000n).toString();

/** Whether another attempt may get an answer: no answer at all, a timeout, a server error. */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof TelemetryRequestError)) return false;
  return (
    error.reason === 'unreachable' ||
    error.reason === 'timeout' ||
    (error.reason === 'http_status' && (error.status ?? 0) >= 500)
  );
}

/** What went wrong with a query, in words to store and show (no credential in them). */
function failureNote(error: unknown): string {
  if (error instanceof TelemetryRequestError || error instanceof UnexpectedAnswerError) {
    return error.message;
  }
  return 'The query failed unexpectedly.';
}

/**
 * Talks to Prometheus, Loki and Tempo through their HTTP APIs: a connection test, and the bounded
 * queries of an investigation. A failing query never throws: it becomes evidence with status
 * "error" and the reason, so one broken backend does not stop the others.
 */
@Injectable()
export class DatasourceClientService {
  constructor(@Inject(TelemetryHttpService) private readonly http: TelemetryHttpService) {}

  /** Asks the datasource something cheap that needs a working API and valid credentials. */
  async test(datasource: DatasourceConnection): Promise<DatasourceTestResult> {
    const started = performance.now();
    try {
      const message = await this.probe(datasource);
      return {
        ok: true,
        message,
        reason: null,
        latencyMs: Math.round(performance.now() - started),
      };
    } catch (error) {
      const reason = error instanceof TelemetryRequestError ? error.reason : 'bad_response';
      return { ok: false, message: failureNote(error), reason, latencyMs: null };
    }
  }

  private async probe(datasource: DatasourceConnection): Promise<string> {
    const once = { useBreaker: false };
    switch (datasource.kind) {
      case 'prometheus': {
        const json = await this.http.getJson(
          datasource,
          '/api/v1/query',
          { query: 'vector(1)' },
          once,
        );
        if (!success.safeParse(json).success) {
          throw new UnexpectedAnswerError('It did not answer as the Prometheus API does.');
        }
        return 'Prometheus answered a test query.';
      }
      case 'loki': {
        const parsed = lokiLabels.safeParse(
          await this.http.getJson(datasource, '/loki/api/v1/labels', {}, once),
        );
        if (!parsed.success)
          throw new UnexpectedAnswerError('It did not answer as the Loki API does.');
        return `Loki answered, with ${parsed.data.data.length} labels.`;
      }
      case 'tempo': {
        const parsed = tempoTags.safeParse(
          await this.http.getJson(datasource, '/api/search/tags', {}, once),
        );
        if (!parsed.success)
          throw new UnexpectedAnswerError('It did not answer as the Tempo API does.');
        return `Tempo answered, with ${parsed.data.tagNames.length} tags.`;
      }
    }
  }

  /**
   * The values of a Prometheus instant query (a remediation's health check): one per series of a
   * vector, or the scalar's. Never throws: a failure says why, and whether trying again may help.
   */
  async instantValues(
    datasource: DatasourceConnection,
    query: string,
  ): Promise<{ ok: true; values: number[] } | { ok: false; note: string; retryable: boolean }> {
    if (datasource.kind !== 'prometheus') {
      return {
        ok: false,
        note: 'A health check query needs a Prometheus datasource.',
        retryable: false,
      };
    }
    try {
      const parsed = instantAnswer.safeParse(
        await this.http.getJson(datasource, '/api/v1/query', { query }),
      );
      if (!parsed.success) {
        throw new UnexpectedAnswerError('It did not answer as the Prometheus API does.');
      }
      const { resultType, result } = parsed.data.data;
      const raw =
        resultType === 'vector'
          ? (result as Array<{ value: [number, string] }>).map((s) => s.value[1])
          : resultType === 'scalar'
            ? [(result as [number, string])[1]]
            : null;
      if (raw === null) {
        throw new UnexpectedAnswerError(
          `The query returned a ${resultType}, not a vector or scalar.`,
        );
      }
      return { ok: true, values: raw.map(Number).filter((v) => !Number.isNaN(v)) };
    } catch (error) {
      return { ok: false, note: failureNote(error), retryable: isRetryable(error) };
    }
  }

  /** Runs one query of a template over `window`, as evidence (errors included). */
  async run(
    datasource: DatasourceConnection,
    kind: TemplateKind,
    query: string,
    window: QueryWindow,
  ): Promise<EvidenceResult> {
    if (DATASOURCE_FOR_TEMPLATE[kind] !== datasource.kind) {
      return {
        status: 'error',
        data: null,
        note: `A ${kind} query needs a ${DATASOURCE_FOR_TEMPLATE[kind]} datasource.`,
      };
    }
    try {
      switch (kind) {
        case 'metric':
          return await this.metric(datasource, query, window);
        case 'log':
          return await this.logs(datasource, query, window);
        case 'trace':
          return await this.traces(datasource, query, window);
      }
    } catch (error) {
      return {
        status: 'error',
        data: null,
        note: failureNote(error),
        retryable: isRetryable(error),
      };
    }
  }

  private async metric(
    datasource: DatasourceConnection,
    query: string,
    window: QueryWindow,
  ): Promise<EvidenceResult> {
    const step = metricStepSeconds(window);
    const json = await this.http.getJson(datasource, '/api/v1/query_range', {
      query,
      start: seconds(window.start),
      end: seconds(window.end),
      step: String(step),
    });
    return toMetricEvidence(json, step);
  }

  private async logs(
    datasource: DatasourceConnection,
    query: string,
    window: QueryWindow,
  ): Promise<EvidenceResult> {
    const json = await this.http.getJson(datasource, '/loki/api/v1/query_range', {
      query,
      start: nanos(window.start),
      end: nanos(window.end),
      limit: String(LOG_MAX_LINES),
      direction: 'backward',
    });
    return toLogEvidence(json);
  }

  /** The traces the TraceQL query finds, the first TRACE_DETAILED with their spans. */
  private async traces(
    datasource: DatasourceConnection,
    query: string,
    window: QueryWindow,
  ): Promise<EvidenceResult> {
    const json = await this.http.getJson(datasource, '/api/search', {
      q: query,
      start: String(Math.floor(window.start.getTime() / 1000)),
      end: String(Math.ceil(window.end.getTime() / 1000)),
      limit: String(TRACE_MAX_RESULTS),
    });
    const { traces, total } = toTraceSummaries(json, datasource.traceUrlTemplate);
    if (traces.length === 0) {
      return { status: 'empty', data: { traces: [] }, note: 'No trace matched in the window.' };
    }
    const notes: string[] = [];
    for (const trace of traces.slice(0, TRACE_DETAILED)) {
      try {
        const detail = await this.http.getJson(
          datasource,
          `/api/traces/${encodeURIComponent(trace.traceId)}`,
        );
        trace.spans = toTraceSpans(detail);
      } catch (error) {
        notes.push(`Trace ${trace.traceId.slice(0, 8)}: ${failureNote(error)}`);
      }
    }
    if (total >= TRACE_MAX_RESULTS) {
      notes.push(`The first ${TRACE_MAX_RESULTS} traces found; there may be more.`);
    }
    const data: TraceData = { traces };
    return {
      status: total >= TRACE_MAX_RESULTS ? 'truncated' : 'ok',
      data,
      note: notes.length > 0 ? notes.join(' ') : null,
    };
  }
}
