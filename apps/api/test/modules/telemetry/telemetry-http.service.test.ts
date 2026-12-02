import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  isPublicAddress,
  type AddressPolicy,
} from '../../../src/common/utils/address-policy.util.js';
import type { ApiEnv } from '../../../src/config/env.js';
import {
  TelemetryHttpService,
  TelemetryRequestError,
} from '../../../src/modules/telemetry/telemetry-http.service.js';

let server: Server;
let base: string;
let lastRequest: IncomingMessage | undefined;

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    lastRequest = req;
    const url = new URL(req.url ?? '/', 'http://x');
    switch (url.pathname) {
      case '/prom/api/v1/query':
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'success', query: url.searchParams.get('query') }));
        return;
      case '/redirect':
        res.statusCode = 302;
        res.setHeader('location', 'http://169.254.169.254/latest/meta-data/');
        res.end();
        return;
      case '/huge':
        res.end('x'.repeat(5 * 1024 * 1024));
        return;
      case '/bad-query':
        res.statusCode = 400;
        res.end(JSON.stringify({ status: 'error', error: 'parse error: unexpected "}"' }));
        return;
      case '/denied':
        res.statusCode = 401;
        res.end('no');
        return;
      case '/broken':
        res.statusCode = 503;
        res.end('down');
        return;
      default:
        res.statusCode = 404;
        res.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const env = { APP_VERSION: 'test' } as ApiEnv;
const allowAll: AddressPolicy = () => true;

function service(policy = allowAll, clock = () => new Date()) {
  return new TelemetryHttpService(policy, clock, env);
}

function datasource(
  url: string,
  extra: Partial<{ auth: 'none' | 'basic' | 'bearer'; username: string; secret: string }> = {},
) {
  return {
    id: `ds-${Math.random()}`,
    url,
    auth: 'none' as const,
    username: null,
    secret: undefined,
    ...extra,
  };
}

async function failure(promise: Promise<unknown>): Promise<TelemetryRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TelemetryRequestError) return error;
    throw error;
  }
  throw new Error('expected the request to fail');
}

describe('TelemetryHttpService', () => {
  it('GETs JSON under the datasource URL path, with its credential', async () => {
    const http = service();
    const json = await http.getJson(
      datasource(`${base}/prom/`, { auth: 'basic', username: 'ff', secret: 'p@ss' }),
      '/api/v1/query',
      { query: 'vector(1)' },
    );
    expect(json).toEqual({ status: 'success', query: 'vector(1)' });
    expect(lastRequest?.headers.authorization).toBe(
      `Basic ${Buffer.from('ff:p@ss').toString('base64')}`,
    );
    expect(lastRequest?.headers['user-agent']).toBe('ForgeFlow/test');

    await http.getJson(
      datasource(`${base}/prom`, { auth: 'bearer', secret: 't0k' }),
      '/api/v1/query',
    );
    expect(lastRequest?.headers.authorization).toBe('Bearer t0k');
    await http.onApplicationShutdown();
  });

  it('refuses private IP literals before any request (SSRF)', async () => {
    const http = service(isPublicAddress);
    for (const url of [base, 'http://169.254.169.254', 'http://[::1]:9090', 'http://2130706433/']) {
      const error = await failure(http.getJson(datasource(url), '/api/v1/query'));
      expect([url, error.reason]).toEqual([url, 'blocked_address']);
    }
    await http.onApplicationShutdown();
  });

  it('refuses a host name that resolves to a private address (checked at connect)', async () => {
    const http = service(isPublicAddress);
    const port = (server.address() as AddressInfo).port;
    lastRequest = undefined;
    const error = await failure(http.getJson(datasource(`http://localhost:${port}`), '/'));
    expect(error.reason).toBe('blocked_address');
    expect(lastRequest).toBeUndefined();
    await http.onApplicationShutdown();
  });

  it('does not follow redirects', async () => {
    const http = service();
    const error = await failure(http.getJson(datasource(base), '/redirect'));
    expect(error.reason).toBe('redirect');
    await http.onApplicationShutdown();
  });

  it('refuses answers over the size limit', async () => {
    const http = service();
    const error = await failure(http.getJson(datasource(base), '/huge'));
    expect(error.reason).toBe('too_large');
    await http.onApplicationShutdown();
  });

  it('says what the backend answered, never the credential', async () => {
    const http = service();
    const bad = await failure(http.getJson(datasource(base), '/bad-query'));
    expect(bad).toMatchObject({ reason: 'http_status', status: 400 });
    expect(bad.message).toBe('It answered 400: parse error: unexpected "}"');
    const denied = await failure(
      http.getJson(datasource(base, { auth: 'bearer', secret: 'sekret' }), '/denied'),
    );
    expect(denied.message).toBe('It refused the credentials (401).');
    expect(denied.message).not.toContain('sekret');
    await http.onApplicationShutdown();
  });

  it('stops asking a failing datasource for a while (circuit breaker)', async () => {
    let now = new Date('2026-12-01T10:00:00Z');
    const http = service(allowAll, () => now);
    const source = datasource(base);
    for (let i = 0; i < 3; i += 1) {
      expect((await failure(http.getJson(source, '/broken'))).reason).toBe('http_status');
    }
    expect((await failure(http.getJson(source, '/broken'))).reason).toBe('circuit_open');
    // A connection test still goes through.
    expect(
      await http.getJson(source, '/prom/api/v1/query', {}, { useBreaker: false }),
    ).toMatchObject({
      status: 'success',
    });
    // …and its success closes the breaker.
    expect(await http.getJson(source, '/prom/api/v1/query')).toMatchObject({ status: 'success' });

    // Query errors (400) do not count against the datasource.
    const other = datasource(base);
    for (let i = 0; i < 4; i += 1) {
      expect((await failure(http.getJson(other, '/bad-query'))).reason).toBe('http_status');
    }
    // Open again after failures, closed for one more try after the pause.
    for (let i = 0; i < 3; i += 1) await failure(http.getJson(other, '/broken'));
    expect((await failure(http.getJson(other, '/broken'))).reason).toBe('circuit_open');
    now = new Date(now.getTime() + 2 * 60_000 + 1);
    expect(await http.getJson(other, '/prom/api/v1/query')).toMatchObject({ status: 'success' });
    await http.onApplicationShutdown();
  });

  it('describes a refused connection', async () => {
    const http = service();
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const error = await failure(http.getJson(datasource(`http://127.0.0.1:${port}`), '/'));
    expect(error).toMatchObject({ reason: 'unreachable', message: 'The connection was refused.' });
    await http.onApplicationShutdown();
  });
});
