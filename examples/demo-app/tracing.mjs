// Traces and logs of the demo app, sent over OTLP/HTTP: traces to Tempo, logs to Loki (its native
// OTLP endpoint). They are what ForgeFlow's trace and log queries find when the app has an
// incident. Each answered request becomes a trace built after the fact (the server span and, on
// /, the injected delay and the work), and a log line carrying that trace's id. Requests that went
// wrong (5xx, slower than SLOW_SECONDS) are always kept; ordinary ones are sampled, so a busy demo
// does not fill the server's disk.
import { ROOT_CONTEXT, SeverityNumber, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

/** A request this slow is kept, like an error. */
export const SLOW_SECONDS = 0.5;
/** The share of ordinary requests kept. */
export const SAMPLE_RATE = 0.1;

/** Whether a request is worth a trace and a log line. */
export function keep({ route, status, seconds }, random = Math.random) {
  if (route === '/health') return false;
  if (status >= 500 || seconds >= SLOW_SECONDS || route === '/admin/fault') return true;
  return random() < SAMPLE_RATE;
}

/**
 * Starts sending traces to `tracesUrl` and logs to `logsUrl` (either may be null: that signal is
 * off). Returns `record`, to call once per answered request, and `shutdown`, which flushes.
 */
export function startTracing({ version, environment, tracesUrl, logsUrl, random = Math.random }) {
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'demo-app',
    [ATTR_SERVICE_VERSION]: version,
    'deployment.environment.name': environment,
  });
  const tracerProvider = tracesUrl
    ? new TracerProvider({
        resource,
        spanProcessors: [
          new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: tracesUrl }) }),
        ],
      })
    : null;
  const loggerProvider = logsUrl
    ? new LoggerProvider({
        resource,
        processors: [
          new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: logsUrl }) }),
        ],
      })
    : null;
  const tracer = tracerProvider?.getTracer('forgeflow-demo-app');
  const logger = loggerProvider?.getLogger('forgeflow-demo-app');

  return {
    record(request) {
      if (!keep(request, random)) return;
      const end = Date.now();
      const start = end - request.seconds * 1000;
      let ctx = ROOT_CONTEXT;
      if (tracer) {
        const span = tracer.startSpan(`${request.method} ${request.route}`, {
          kind: SpanKind.SERVER,
          startTime: start,
          attributes: {
            'http.request.method': request.method,
            'http.route': request.route,
            'http.response.status_code': request.status,
          },
        });
        ctx = trace.setSpan(ROOT_CONTEXT, span);
        if (request.route === '/') {
          const delay = Math.min(request.delayMs ?? 0, end - start);
          if (delay > 0) {
            tracer
              .startSpan(
                'fault.delay',
                { startTime: start, attributes: { 'demo.fault.latency_ms': delay } },
                ctx,
              )
              .end(start + delay);
          }
          const work = tracer.startSpan('greeting.render', { startTime: start + delay }, ctx);
          if (request.fault)
            work.setStatus({ code: SpanStatusCode.ERROR, message: 'injected fault' });
          work.end(end);
        }
        if (request.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end(end);
      }
      if (logger) {
        const error = request.status >= 500;
        const slow = request.seconds >= SLOW_SECONDS;
        const ms = Math.round(request.seconds * 1000);
        logger.emit({
          timestamp: end,
          context: ctx,
          severityNumber: error
            ? SeverityNumber.ERROR
            : slow
              ? SeverityNumber.WARN
              : SeverityNumber.INFO,
          severityText: error ? 'ERROR' : slow ? 'WARN' : 'INFO',
          body:
            `${request.method} ${request.route} ${request.status} in ${ms} ms` +
            (request.fault ? ': injected fault' : '') +
            (request.message ? `: ${request.message}` : ''),
          attributes: {
            'http.route': request.route,
            'http.response.status_code': request.status,
            'demo.duration_ms': ms,
          },
        });
      }
    },
    async shutdown() {
      await Promise.all([tracerProvider?.shutdown(), loggerProvider?.shutdown()]);
    },
  };
}
