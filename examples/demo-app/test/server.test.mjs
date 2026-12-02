import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { handler, settingsFrom } from '../server.mjs';
import { startTelemetry } from '../telemetry.mjs';
import { keep, startTracing } from '../tracing.mjs';

describe('settingsFrom', () => {
  it('has safe defaults', () => {
    assert.deepEqual(settingsFrom({}), {
      version: 'dev',
      environment: 'local',
      port: 8080,
      metricsPort: 9464,
      errorRate: 0,
      latencyMs: 0,
      adminToken: null,
      tracesUrl: null,
      logsUrl: null,
    });
  });

  it('clamps the fault settings and ignores bad numbers', () => {
    const settings = settingsFrom({ FAULT_ERROR_RATE: '7', FAULT_LATENCY_MS: 'soon' });
    assert.equal(settings.errorRate, 1);
    assert.equal(settings.latencyMs, 0);
  });
});

describe('the server', () => {
  let server;
  let base;
  let nextRandom = 0.5;
  const observed = [];
  const settings = {
    version: 'v1.2.3',
    port: 0,
    errorRate: 0.3,
    latencyMs: 0,
    adminToken: 'admin-secret',
  };

  before(async () => {
    server = createServer(
      handler(
        settings,
        () => nextRandom,
        (o) => observed.push(o),
      ),
    );
    await new Promise((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it('reports its version on /health', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', version: 'v1.2.3' });
  });

  it('answers / unless a fault is injected', async () => {
    nextRandom = 0.5;
    assert.equal((await fetch(base)).status, 200);
    nextRandom = 0.1;
    const failed = await fetch(base);
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).error, 'injected fault');
  });

  it('knows no other paths or methods', async () => {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  });

  it('reports every answer for the metrics, unknown paths as one route', async () => {
    observed.length = 0;
    await fetch(`${base}/health`);
    await fetch(`${base}/some/${Math.random()}`);
    assert.deepEqual(
      observed.map(({ method, route, status }) => ({ method, route, status })),
      [
        { method: 'GET', route: '/health', status: 200 },
        { method: 'GET', route: 'unknown', status: 404 },
      ],
    );
    assert.ok(observed.every((o) => o.seconds >= 0 && o.seconds < 5));
  });

  it('changes its faults through /admin/fault, with the admin token only', async () => {
    const put = (body, token = 'admin-secret') =>
      fetch(`${base}/admin/fault`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await put({ errorRate: 1 }, 'wrong')).status, 401);
    assert.equal((await fetch(`${base}/admin/fault`)).status, 401);

    const changed = await put({ errorRate: 2, latencyMs: 5 });
    assert.deepEqual(await changed.json(), { errorRate: 1, latencyMs: 5 });
    nextRandom = 0.99;
    assert.equal((await fetch(base)).status, 500);

    await put({ errorRate: 0, latencyMs: 0 });
    assert.equal((await fetch(base)).status, 200);
  });

  it('has no admin endpoint without an admin token', async () => {
    const plain = createServer(handler({ ...settings, adminToken: null }));
    await new Promise((resolve) => plain.listen(0, resolve));
    const res = await fetch(`http://127.0.0.1:${plain.address().port}/admin/fault`);
    assert.equal(res.status, 404);
    await new Promise((resolve) => plain.close(resolve));
  });
});

describe('the metrics', () => {
  it('are served for Prometheus with the HTTP semantic conventions', async () => {
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const telemetry = startTelemetry({
      version: 'v9',
      environment: 'test',
      port,
      host: '127.0.0.1',
    });
    try {
      telemetry.observe({ method: 'GET', route: '/', status: 500, seconds: 0.2 });
      let text = '';
      for (let i = 0; i < 50 && !text.includes('http_server_request_duration'); i++) {
        text = await fetch(`http://127.0.0.1:${port}/metrics`)
          .then((r) => r.text())
          .catch(() => '');
        if (!text) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.match(
        text,
        /http_server_request_duration_count\{[^}]*http_response_status_code="500"[^}]*\} 1/,
      );
      assert.match(text, /http_route="\/"/);
      assert.match(text, /target_info\{[^}]*service_name="demo-app"/);
    } finally {
      await telemetry.shutdown();
    }
  });
});

describe('the traces and logs', () => {
  it('keep errors, slow requests and admin changes, a sample of the rest, never health checks', () => {
    const never = () => 0.99;
    assert.equal(keep({ route: '/', status: 500, seconds: 0.01 }, never), true);
    assert.equal(keep({ route: '/', status: 200, seconds: 0.8 }, never), true);
    assert.equal(keep({ route: '/admin/fault', status: 200, seconds: 0 }, never), true);
    assert.equal(keep({ route: '/', status: 200, seconds: 0.01 }, never), false);
    assert.equal(
      keep({ route: '/', status: 200, seconds: 0.01 }, () => 0.01),
      true,
    );
    assert.equal(
      keep({ route: '/health', status: 500, seconds: 9 }, () => 0),
      false,
    );
  });

  it('go over OTLP/HTTP, the log line carrying the trace id', async () => {
    const received = {};
    const collector = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received[req.url] = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${collector.address().port}`;
    const tracing = startTracing({
      version: 'v9',
      environment: 'test',
      tracesUrl: `${base}/v1/traces`,
      logsUrl: `${base}/otlp/v1/logs`,
    });
    tracing.record({
      method: 'GET',
      route: '/',
      status: 500,
      seconds: 0.3,
      delayMs: 200,
      fault: true,
    });
    await tracing.shutdown();
    await new Promise((resolve) => collector.close(resolve));

    const resourceSpans = received['/v1/traces'].resourceSpans[0];
    const attributes = Object.fromEntries(
      resourceSpans.resource.attributes.map((a) => [a.key, a.value.stringValue]),
    );
    assert.equal(attributes['service.name'], 'demo-app');
    const spans = resourceSpans.scopeSpans.flatMap((s) => s.spans);
    assert.deepEqual(spans.map((s) => s.name).sort(), ['GET /', 'fault.delay', 'greeting.render']);
    const root = spans.find((s) => s.name === 'GET /');
    assert.equal(root.status.code, 2);

    const record = received['/otlp/v1/logs'].resourceLogs[0].scopeLogs[0].logRecords[0];
    assert.match(record.body.stringValue, /^GET \/ 500 in 300 ms: injected fault$/);
    assert.equal(record.severityText, 'ERROR');
    assert.equal(record.traceId, root.traceId);
  });
});
