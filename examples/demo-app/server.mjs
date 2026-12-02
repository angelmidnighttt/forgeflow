// The demo app ForgeFlow watches: a tiny HTTP service whose deployments and incidents are the
// ones you see in ForgeFlow. Node 22; its only dependencies are OpenTelemetry's.
//
//   APP_VERSION       what is deployed (the image tag), shown at / and /health
//   DEPLOY_ENVIRONMENT  where it runs (production…), on its metrics
//   PORT              default 8080
//   METRICS_PORT      Prometheus endpoint (/metrics), default 9464; 0 turns metrics off
//   FAULT_ERROR_RATE  0–1: share of requests to / answered 500, to stage an incident
//   FAULT_LATENCY_MS  extra delay before answering /, to stage a slowdown
//   ADMIN_TOKEN       when set, PUT /admin/fault with Authorization: Bearer <it> changes the two
//                     faults while the app runs: {"errorRate":0.3,"latencyMs":0}
//   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT  where traces go (Tempo: http://tempo:4318/v1/traces)
//   OTEL_EXPORTER_OTLP_LOGS_ENDPOINT    where logs go (Loki: http://loki:3100/otlp/v1/logs)
//                     Unset: that signal is off.
import { timingSafeEqual, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

function clampRate(value) {
  const rate = Number(value ?? 0);
  return Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 1) : 0;
}

function clampLatency(value) {
  const latency = Number(value ?? 0);
  return Number.isFinite(latency) ? Math.min(Math.max(latency, 0), 30_000) : 0;
}

/** Reads the settings from the environment; bad numbers fall back to "no fault". */
export function settingsFrom(env) {
  const metricsPort = Number(env.METRICS_PORT ?? 9464);
  return {
    version: env.APP_VERSION || 'dev',
    environment: env.DEPLOY_ENVIRONMENT || 'local',
    port: Number(env.PORT ?? 8080) || 8080,
    metricsPort: Number.isInteger(metricsPort) && metricsPort >= 0 ? metricsPort : 9464,
    errorRate: clampRate(env.FAULT_ERROR_RATE),
    latencyMs: clampLatency(env.FAULT_LATENCY_MS),
    adminToken: env.ADMIN_TOKEN || null,
    tracesUrl: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || null,
    logsUrl: env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT || null,
  };
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sameSecret(given, expected) {
  const digest = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

async function readJson(req, limit = 10_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('too large');
  }
  return JSON.parse(body || '{}');
}

/**
 * The request handler. `settings.errorRate` and `settings.latencyMs` are read on every request,
 * so /admin/fault changes them in place. `random` is injectable so tests can force a fault;
 * `observe` receives each answered request (the metrics).
 */
export function handler(settings, random = Math.random, observe = () => {}) {
  return (req, res) => {
    const started = process.hrtime.bigint();
    const { pathname } = new URL(req.url ?? '/', 'http://demo.local');
    const route = ['/', '/health', '/admin/fault'].includes(pathname) ? pathname : 'unknown';
    // `extra`: what the traces and logs tell about it (the injected delay and fault, a message).
    const answer = (status, body, extra = {}) => {
      send(res, status, body);
      observe({
        method: req.method ?? 'GET',
        route,
        status,
        seconds: Number(process.hrtime.bigint() - started) / 1e9,
        ...extra,
      });
    };

    if (pathname === '/admin/fault') return adminFault(settings, req, answer);
    if (req.method !== 'GET') return answer(405, { error: 'method not allowed' });
    if (pathname === '/health') return answer(200, { status: 'ok', version: settings.version });
    if (pathname !== '/') return answer(404, { error: 'not found' });
    const delayMs = settings.latencyMs;
    setTimeout(() => {
      if (random() < settings.errorRate) {
        return answer(
          500,
          { error: 'injected fault', version: settings.version },
          { delayMs, fault: true },
        );
      }
      answer(
        200,
        { message: 'Hello from the ForgeFlow demo app', version: settings.version },
        { delayMs, fault: false },
      );
    }, delayMs);
  };
}

function adminFault(settings, req, answer) {
  if (!settings.adminToken) return answer(404, { error: 'not found' });
  const auth = req.headers.authorization ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || !sameSecret(token, settings.adminToken)) {
    return answer(401, { error: 'unauthorized' });
  }
  if (req.method === 'GET') {
    return answer(200, { errorRate: settings.errorRate, latencyMs: settings.latencyMs });
  }
  if (req.method !== 'PUT') return answer(405, { error: 'method not allowed' });
  readJson(req).then(
    (body) => {
      if (body.errorRate !== undefined) settings.errorRate = clampRate(body.errorRate);
      if (body.latencyMs !== undefined) settings.latencyMs = clampLatency(body.latencyMs);
      console.log(
        JSON.stringify({
          msg: 'faults changed',
          errorRate: settings.errorRate,
          latencyMs: settings.latencyMs,
        }),
      );
      answer(
        200,
        { errorRate: settings.errorRate, latencyMs: settings.latencyMs },
        {
          message: `faults changed: errorRate=${settings.errorRate} latencyMs=${settings.latencyMs}`,
        },
      );
    },
    () => answer(400, { error: 'expected a JSON body like {"errorRate":0.3,"latencyMs":0}' }),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const settings = settingsFrom(process.env);
  const telemetry =
    settings.metricsPort > 0
      ? (await import('./telemetry.mjs')).startTelemetry({
          version: settings.version,
          environment: settings.environment,
          port: settings.metricsPort,
        })
      : null;
  const tracing =
    settings.tracesUrl || settings.logsUrl
      ? (await import('./tracing.mjs')).startTracing({
          version: settings.version,
          environment: settings.environment,
          tracesUrl: settings.tracesUrl,
          logsUrl: settings.logsUrl,
        })
      : null;
  const observe = (request) => {
    telemetry?.observe(request);
    tracing?.record(request);
  };
  const server = createServer(handler(settings, Math.random, observe));
  server.listen(settings.port, () => {
    const { adminToken, ...shown } = settings;
    console.log(JSON.stringify({ msg: 'listening', ...shown, admin: adminToken !== null }));
  });
  const stop = () =>
    server.close(() => {
      void Promise.allSettled([telemetry?.shutdown(), tracing?.shutdown()]).finally(() =>
        process.exit(0),
      );
    });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
