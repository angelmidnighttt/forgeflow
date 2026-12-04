import { randomInt, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { tokenResponseSchema, type TokenResponse } from '@forgeflow/contracts';
import request from 'supertest';
import type { Keyring } from '../../src/common/types/secrets.types.js';
import { parseKeyring } from '../../src/common/utils/envelope.util.js';
import type { ApiEnv } from '../../src/config/env.js';
import { testDatabaseUrl } from './test-database.js';

export const APP_ORIGIN = 'http://localhost:3000';
export const JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef';
/** The test keyring: key 1 is 32 bytes of 0x11. */
export const TEST_KEYRING = keyring(`1:${Buffer.alloc(32, 0x11).toString('base64')}`);
/**
 * Keys 2 (current) and 1, for a test that reads secrets back: the integrations test rewraps
 * every secret of the shared test database to key 2 at some moment of the run. ROTATED_KEYS is
 * the SECRET_ENCRYPTION_KEYS value, for a process a test starts.
 */
export const ROTATED_KEYS = `2:${Buffer.alloc(32, 0x22).toString('base64')},1:${Buffer.alloc(32, 0x11).toString('base64')}`;
export const ROTATED_KEYRING = keyring(ROTATED_KEYS);

/** A parsed SECRET_ENCRYPTION_KEYS value. */
export function keyring(value: string): Keyring {
  const parsed = parseKeyring(value);
  if (typeof parsed === 'string') throw new Error(parsed);
  return parsed;
}
export const TEST_PASSWORD = 'correct horse battery staple';

/** Environment for an app that talks to the integration test database. */
export function envFor(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    APP_VERSION: 'test',
    DATABASE_URL: testDatabaseUrl(),
    API_PORT: 0,
    APP_ORIGIN,
    JWT_SECRET,
    SECRET_ENCRYPTION_KEYS: TEST_KEYRING,
    // Nothing listens here: tests that send email pass the Mailpit URL instead.
    SMTP_URL: 'smtp://127.0.0.1:1',
    MAIL_FROM: 'ForgeFlow <no-reply@forgeflow.test>',
    // No error emails unless a test asks for them.
    OPS_ALERT_EMAILS: [],
    WORKFLOW_CONCURRENCY: 4,
    WORKFLOW_RETENTION_DAYS: 30,
    WORKFLOW_METRICS_PORT: 0,
    WORKFLOW_QUEUES: [],
    WORKFLOW_LEASE_SECONDS: 30,
    ALLOW_PRIVATE_ADDRESSES: false,
    // Trust X-Forwarded-For from supertest, so client() can give each request its own address.
    TRUST_PROXY: 'loopback',
    // GitHub sign-in stays off unless a test sets the client id and secret (and a fake GitHub).
    GITHUB_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com',
    ...overrides,
  };
}

/** A random address in 10.0.0.0/8, standing in for a distinct client. */
export function randomIp(): string {
  return `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
}

/**
 * supertest for `app`, with every request coming from `ip` (X-Forwarded-For). All test files
 * share one database and so one set of rate limit counters; by default each request gets a
 * random address so per-IP limits only trigger in the tests that pass a fixed one.
 */
export function client(app: INestApplication, ip?: string) {
  const server = app.getHttpServer();
  const from = (test: request.Test) => test.set('X-Forwarded-For', ip ?? randomIp());
  return {
    get: (path: string) => from(request(server).get(path)),
    post: (path: string) => from(request(server).post(path)),
    patch: (path: string) => from(request(server).patch(path)),
    put: (path: string) => from(request(server).put(path)),
    delete: (path: string) => from(request(server).delete(path)),
  };
}

export function setCookieLines(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as string[] | string | undefined;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

export function cookieLine(lines: string[], name: string): string | undefined {
  return lines.find((line) => line.startsWith(`${name}=`));
}

export function cookieValue(lines: string[], name: string): string | undefined {
  const line = cookieLine(lines, name);
  return line === undefined
    ? undefined
    : decodeURIComponent(line.slice(name.length + 1).split(';')[0] ?? '');
}

export function uniqueEmail(): string {
  return `user-${randomUUID()}@example.test`;
}

export interface SignedIn {
  email: string;
  body: TokenResponse;
  lines: string[];
  refreshSecret: string;
  /** Ready to pass to `.set('Cookie', …)`. */
  refreshCookie: string;
}

function signedIn(res: request.Response, email: string, cookieName: string): SignedIn {
  const lines = setCookieLines(res);
  const refreshSecret = cookieValue(lines, cookieName) ?? '';
  return {
    email,
    body: tokenResponseSchema.parse(res.body.data),
    lines,
    refreshSecret,
    refreshCookie: `${cookieName}=${refreshSecret}`,
  };
}

/** Registers a new account through the API, which also signs it in. */
export async function registerUser(
  app: INestApplication,
  options: { email?: string; password?: string; name?: string; cookieName?: string } = {},
): Promise<SignedIn> {
  const email = options.email ?? uniqueEmail();
  const res = await client(app)
    .post('/api/v1/auth/register')
    .send({
      email,
      password: options.password ?? TEST_PASSWORD,
      name: options.name ?? 'Test User',
    })
    .expect(201);
  return signedIn(res, email, options.cookieName ?? 'ff_refresh');
}

/** Signs in through POST /auth/login (another device of the same account). */
export async function loginUser(
  app: INestApplication,
  email: string,
  password = TEST_PASSWORD,
): Promise<SignedIn> {
  const res = await client(app).post('/api/v1/auth/login').send({ email, password }).expect(200);
  return signedIn(res, email, 'ff_refresh');
}

/** `Authorization` header value for a signed-in test user. */
export function bearer(user: SignedIn): string {
  return `Bearer ${user.body.accessToken}`;
}
