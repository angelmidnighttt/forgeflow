// Receives ForgeFlow's remediation webhooks for the demo app: checks each request is signed by
// ForgeFlow, rolls back once per Idempotency-Key, and answers when it is done. ForgeFlow counts a
// 2xx as done, retries a 5xx with the same key, and fails on anything else. Node 22, no
// dependencies.
//
//   FORGEFLOW_SIGNING_SECRET  the webhook's signing secret (ForgeFlow shows it once, when the
//                             webhook is added or its secret rotated)
//   PORT                      default 8091
//   ROLLBACK_COMMAND          what rolls back, run by the shell with the target in its environment:
//                             ROLLBACK_VERSION, ROLLBACK_SHA, ROLLBACK_REF, ROLLBACK_ENVIRONMENT,
//                             IDEMPOTENCY_KEY. On the demo server, for instance:
//                               SSH_ORIGINAL_COMMAND="deploy $ROLLBACK_VERSION forgeflow" \
//                                 forgeflow-demo-deploy < /dev/null
//   ROLLBACK_TIMEOUT_MS       default 50000: the command is stopped after this (keep it under the
//                             action's timeout in ForgeFlow)
//   DEMO_URL, ADMIN_TOKEN     without ROLLBACK_COMMAND: the demo app's faults are cleared through
//                             PUT <DEMO_URL>/admin/fault, which stands in for deploying the good
//                             version when the app runs on your machine
//   MAX_SKEW_SECONDS          default 300: a request signed longer ago (or ahead) is refused
import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const EVENT = 'remediation.execute';
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Whether `signature` ("sha256=<hex>") is ForgeFlow's HMAC-SHA256 of "<timestamp>.<body>" under
 * `secret`, signed within `maxSkewSeconds` of `nowSeconds`.
 */
export function verifySignature({
  secret,
  timestamp,
  body,
  signature,
  nowSeconds,
  maxSkewSeconds,
}) {
  if (!secret || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > maxSkewSeconds) return false;
  const expected = Buffer.from(
    `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`,
  );
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Runs ROLLBACK_COMMAND with the target in its environment; resolves with its output's tail. */
export function commandRollback(command, timeoutMs) {
  return (target) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, {
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ROLLBACK_VERSION: target.version ?? '',
          ROLLBACK_SHA: target.sha ?? '',
          ROLLBACK_REF: target.ref ?? '',
          ROLLBACK_ENVIRONMENT: target.environment ?? '',
          IDEMPOTENCY_KEY: target.idempotencyKey,
        },
      });
      let output = '';
      const keep = (chunk) => {
        output = (output + chunk).slice(-2000);
      };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve(output.trim().split('\n').slice(-3).join('\n'));
        else
          reject(
            new Error(
              `rollback ${signal ? `stopped (${signal})` : `exited ${code}`}: ${output.trim().slice(-500)}`,
            ),
          );
      });
    });
}

/** Clears the demo app's injected faults: the local stand-in for deploying the good version. */
export function faultReset(demoUrl, adminToken) {
  return async () => {
    const res = await fetch(new URL('/admin/fault', demoUrl), {
      method: 'PUT',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ errorRate: 0, latencyMs: 0 }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`the demo app answered ${res.status} to PUT /admin/fault`);
    return 'faults cleared';
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The request handler. `rollback(target)` does the work and resolves with a short summary, or
 * rejects. Each Idempotency-Key rolls back once: its answer is kept and given again to a retry.
 * A failure is not kept (the next attempt tries again); while one runs, the same key waits.
 */
export function receiver({
  secret,
  rollback,
  maxSkewSeconds = 300,
  now = () => Date.now(),
  log = (line) => console.log(JSON.stringify(line)),
}) {
  const done = new Map();
  const running = new Set();

  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return send(res, 413, { error: 'too large' });
    }
    const signed = verifySignature({
      secret,
      timestamp: req.headers['x-forgeflow-timestamp'],
      body,
      signature: req.headers['x-forgeflow-signature'],
      nowSeconds: Math.floor(now() / 1000),
      maxSkewSeconds,
    });
    if (!signed) {
      log({ msg: 'refused: not signed by ForgeFlow, or too old' });
      return send(res, 401, { error: 'bad or stale signature' });
    }
    let request;
    try {
      request = JSON.parse(body);
    } catch {
      return send(res, 400, { error: 'not JSON' });
    }
    if (request.event !== EVENT) return send(res, 400, { error: `not a ${EVENT} event` });
    const key = String(req.headers['idempotency-key'] ?? request.idempotencyKey ?? '');
    if (!key) return send(res, 400, { error: 'no Idempotency-Key' });

    const previous = done.get(key);
    if (previous) {
      log({ msg: 'replayed', key });
      return send(res, 200, { ...previous, replayed: true });
    }
    if (running.has(key)) {
      return send(res, 503, { error: 'this rollback is still running' }, { 'retry-after': '5' });
    }

    const target = {
      version: request.target?.version ?? null,
      sha: request.target?.sha ?? null,
      ref: request.target?.ref ?? null,
      environment: request.environment?.name ?? null,
      idempotencyKey: key,
    };
    running.add(key);
    log({ msg: 'rolling back', key, ...target });
    try {
      const summary = await rollback(target);
      const answer = { status: 'done', version: target.version, summary };
      done.set(key, answer);
      log({ msg: 'rolled back', key, version: target.version });
      send(res, 200, answer);
    } catch (error) {
      log({ msg: 'rollback failed', key, error: String(error.message ?? error) });
      send(res, 500, { error: String(error.message ?? error).slice(0, 500) });
    } finally {
      running.delete(key);
    }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const secret = process.env.FORGEFLOW_SIGNING_SECRET;
  if (!secret) {
    console.error('Set FORGEFLOW_SIGNING_SECRET to the webhook’s signing secret.');
    process.exit(1);
  }
  let rollback;
  if (process.env.ROLLBACK_COMMAND) {
    rollback = commandRollback(
      process.env.ROLLBACK_COMMAND,
      Number(process.env.ROLLBACK_TIMEOUT_MS ?? 50_000),
    );
  } else if (process.env.DEMO_URL && process.env.ADMIN_TOKEN) {
    rollback = faultReset(process.env.DEMO_URL, process.env.ADMIN_TOKEN);
  } else {
    console.error('Set ROLLBACK_COMMAND, or DEMO_URL and ADMIN_TOKEN.');
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8091);
  const server = createServer(
    receiver({
      secret,
      rollback,
      maxSkewSeconds: Number(process.env.MAX_SKEW_SECONDS ?? 300),
    }),
  );
  server.listen(port, () => console.log(JSON.stringify({ msg: 'listening', port })));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
