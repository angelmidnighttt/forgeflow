// OpenTelemetry tracing of the api and the worker, loaded before either:
//   node --import ./apps/api/dist/instrumentation.js apps/api/dist/main.js
// Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (production: Jaeger, compose.yml), or
// OTEL_TRACES_EXPORTER=console to print the spans locally. Traced: incoming requests (not health
// checks or live streams), Nest handlers, the PostgreSQL queries and outgoing calls (GitHub) made
// inside a request or a background job, and the jobs themselves (OutboxProcessor). Log lines
// written inside a span carry its trace_id and span_id. The standard OTEL_* variables apply
// (OTEL_SERVICE_NAME, OTEL_TRACES_SAMPLER, OTEL_TRACES_SAMPLER_ARG…).
import { register } from 'node:module';

const exportTo = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  ? 'otlp'
  : process.env.OTEL_TRACES_EXPORTER === 'console'
    ? 'console'
    : null;

/** Requests that are not worth a trace: probes every few seconds, and hour-long streams. */
const UNTRACED =
  /^\/api\/v1\/(?:health|ready)(?:\?|$)|^\/api\/v1\/organizations\/[^/]+\/stream(?:\?|$)/;

if (exportTo) {
  // Only the modules an instrumentation asks for are wrapped (ESM: import-in-the-middle).
  const { createAddHookMessageChannel } = await import('import-in-the-middle');
  const { registerOptions, waitForAllMessagesAcknowledged } = createAddHookMessageChannel();
  register('import-in-the-middle/hook.mjs', import.meta.url, registerOptions);

  const [
    { NodeSDK },
    { OTLPTraceExporter },
    { ConsoleSpanExporter },
    { resourceFromAttributes },
    { ATTR_SERVICE_VERSION },
    { HttpInstrumentation },
    { ExpressInstrumentation, ExpressLayerType },
    { NestInstrumentation },
    { PgInstrumentation },
    { PinoInstrumentation },
    { UndiciInstrumentation },
  ] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/exporter-trace-otlp-proto'),
    import('@opentelemetry/sdk-trace'),
    import('@opentelemetry/resources'),
    import('@opentelemetry/semantic-conventions'),
    import('@opentelemetry/instrumentation-http'),
    import('@opentelemetry/instrumentation-express'),
    import('@opentelemetry/instrumentation-nestjs-core'),
    import('@opentelemetry/instrumentation-pg'),
    import('@opentelemetry/instrumentation-pino'),
    import('@opentelemetry/instrumentation-undici'),
  ]);

  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? 'forgeflow-api',
    resource: resourceFromAttributes({ [ATTR_SERVICE_VERSION]: process.env.APP_VERSION ?? 'dev' }),
    traceExporter: exportTo === 'otlp' ? new OTLPTraceExporter() : new ConsoleSpanExporter(),
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => UNTRACED.test(request.url ?? ''),
        // Calls out of a request or job only (not the worker's own polling).
        requireParentforOutgoingSpans: true,
      }),
      // The handlers, not every middleware (body parsers, cookies…) of every request.
      new ExpressInstrumentation({ ignoreLayersType: [ExpressLayerType.MIDDLEWARE] }),
      new NestInstrumentation(),
      // Queries of a request or job only: the worker's claim every few seconds is no trace.
      new PgInstrumentation({ requireParentSpan: true }),
      new PinoInstrumentation(),
      new UndiciInstrumentation({ requireParentforSpans: true }),
    ],
  });
  sdk.start();
  await waitForAllMessagesAcknowledged();
}
