import { lookup as dnsLookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { TelemetryFailure } from '@forgeflow/contracts';
import { Agent, errors, request } from 'undici';
import {
  API_ENV,
  CLOCK,
  TELEMETRY_ADDRESS_POLICY,
} from '../../common/constants/injection-tokens.js';
import {
  BREAKER_FAILURES,
  BREAKER_OPEN_MS,
  TELEMETRY_MAX_RESPONSE_BYTES,
  TELEMETRY_TIMEOUT_MS,
} from '../../common/constants/telemetry.constants.js';
import type { Clock } from '../../common/types/clock.types.js';
import type { DatasourceConnection } from '../../common/types/telemetry.types.js';
import { ipLiteralOf, type AddressPolicy } from '../../common/utils/address-policy.util.js';
import { redactSecrets } from '../../common/utils/telemetry-redaction.util.js';
import type { ApiEnv } from '../../config/env.js';

/** A request to a datasource that gave nothing to use; `message` is safe to show and store. */
export class TelemetryRequestError extends Error {
  constructor(
    readonly reason: TelemetryFailure,
    message: string,
    /** The HTTP status, for `http_status`. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TelemetryRequestError';
  }
}

/** A refused address, from the guarded DNS lookup (undici hands it back as the connect error). */
class BlockedAddressError extends Error {
  readonly code = 'FORGEFLOW_BLOCKED_ADDRESS';
  constructor(hostname: string) {
    super(`${hostname} resolves to a private or reserved address`);
  }
}

interface BreakerState {
  failures: number;
  openUntil: number;
}

/** Statuses that say the query was wrong, not that the datasource is unwell. */
const QUERY_ERROR_STATUSES = new Set([400, 422]);

/**
 * The only way ForgeFlow reaches a user's datasource (Prometheus, Loki, Tempo), which is a URL the
 * user typed: so every request is guarded against SSRF and against hanging or flooding us.
 * - Only public addresses: IP literals are checked before the request, host names after DNS (in
 *   the connection's own lookup, so the address checked is the one connected to: no rebinding).
 * - No redirects (a 3xx is an error), no proxy, a timeout over the whole request, a size cap.
 * - A circuit breaker per datasource: after BREAKER_FAILURES failures in a row it is left alone
 *   for BREAKER_OPEN_MS, so a dead backend does not slow every investigation down.
 * Error messages never hold the credential.
 */
@Injectable()
export class TelemetryHttpService implements OnApplicationShutdown {
  private readonly agent: Agent;
  private readonly breakers = new Map<string, BreakerState>();
  private readonly userAgent: string;

  constructor(
    @Inject(TELEMETRY_ADDRESS_POLICY) private readonly policy: AddressPolicy,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(API_ENV) env: ApiEnv,
  ) {
    this.userAgent = `ForgeFlow/${env.APP_VERSION}`;
    this.agent = new Agent({
      connect: { lookup: guardedLookup(policy), timeout: TELEMETRY_TIMEOUT_MS },
      headersTimeout: TELEMETRY_TIMEOUT_MS,
      bodyTimeout: TELEMETRY_TIMEOUT_MS,
      keepAliveTimeout: 30_000,
      connections: 8,
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.agent.close();
  }

  /**
   * GETs `path` (under the datasource's URL, which may have a path of its own) with `params`, and
   * returns the parsed JSON. `useBreaker: false` for a connection test, which a user runs on
   * purpose after fixing something: it is never refused, and a success closes the breaker.
   */
  async getJson(
    datasource: Pick<DatasourceConnection, 'id' | 'url' | 'auth' | 'username' | 'secret'>,
    path: string,
    params: Record<string, string> = {},
    options: { useBreaker?: boolean } = {},
  ): Promise<unknown> {
    const useBreaker = options.useBreaker ?? true;
    if (useBreaker) this.refuseIfOpen(datasource.id);
    try {
      const body = await this.fetch(datasource, path, params);
      this.breakers.delete(datasource.id);
      return body;
    } catch (error) {
      const failure =
        error instanceof TelemetryRequestError
          ? error
          : new TelemetryRequestError('unreachable', 'The request failed.');
      const queryError =
        failure.reason === 'http_status' && QUERY_ERROR_STATUSES.has(failure.status ?? 0);
      if (!queryError) this.noteFailure(datasource.id);
      throw failure;
    }
  }

  private async fetch(
    datasource: Pick<DatasourceConnection, 'url' | 'auth' | 'username' | 'secret'>,
    path: string,
    params: Record<string, string>,
  ): Promise<unknown> {
    const url = new URL(datasource.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new TelemetryRequestError(
        'blocked_address',
        'Only http:// and https:// URLs are used.',
      );
    }
    const literal = ipLiteralOf(url.hostname);
    if (literal !== undefined && !this.policy(literal)) {
      throw new TelemetryRequestError(
        'blocked_address',
        'The URL points to a private or reserved address: ForgeFlow only connects to public ones.',
      );
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);

    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.userAgent,
    };
    if (datasource.auth === 'basic' && datasource.username && datasource.secret !== undefined) {
      const pair = `${datasource.username}:${datasource.secret}`;
      headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
    } else if (datasource.auth === 'bearer' && datasource.secret !== undefined) {
      headers.authorization = `Bearer ${datasource.secret}`;
    }

    let response: Awaited<ReturnType<typeof request>>;
    try {
      response = await request(url, {
        method: 'GET',
        headers,
        dispatcher: this.agent,
        signal: AbortSignal.timeout(TELEMETRY_TIMEOUT_MS),
      });
    } catch (error) {
      throw describeConnectError(error);
    }

    const { statusCode, body } = response;
    let text: string;
    try {
      text = await readCapped(body, TELEMETRY_MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof TelemetryRequestError) throw error;
      throw describeConnectError(error);
    }
    if (statusCode >= 300 && statusCode < 400) {
      throw new TelemetryRequestError(
        'redirect',
        `It answered with a redirect (${statusCode}), which ForgeFlow does not follow: use the final URL.`,
        statusCode,
      );
    }
    if (statusCode >= 400) {
      throw new TelemetryRequestError('http_status', statusMessage(statusCode, text), statusCode);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new TelemetryRequestError('bad_response', 'It did not answer with JSON.');
    }
  }

  private refuseIfOpen(id: string): void {
    const state = this.breakers.get(id);
    if (state && state.openUntil > this.clock().getTime()) {
      throw new TelemetryRequestError(
        'circuit_open',
        `Skipped: the datasource failed ${BREAKER_FAILURES} times in a row; it is tried again after a pause.`,
      );
    }
  }

  private noteFailure(id: string): void {
    const state = this.breakers.get(id) ?? { failures: 0, openUntil: 0 };
    state.failures += 1;
    // Half-open after the pause: one more failure opens it again at once.
    if (state.failures >= BREAKER_FAILURES)
      state.openUntil = this.clock().getTime() + BREAKER_OPEN_MS;
    this.breakers.set(id, state);
  }
}

/**
 * A DNS lookup for net.connect that refuses a host if any of its addresses is not allowed (all
 * of them, not only the first: the connection may try the others).
 */
function guardedLookup(policy: AddressPolicy): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      if (addresses.length === 0 || addresses.some((a) => !policy(a.address))) {
        callback(new BlockedAddressError(hostname), '', 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/** The body as text, refusing to read past `max` bytes. */
async function readCapped(body: AsyncIterable<Buffer> & { destroy(): void }, max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > max) {
      body.destroy();
      throw new TelemetryRequestError(
        'too_large',
        `The answer is over ${Math.round(max / 1024 / 1024)} MB: narrow the query (a filter, topk…).`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The reason of an error answer: what the backend said (Prometheus' `error`, Loki's text…). */
function statusMessage(status: number, text: string): string {
  if (status === 401 || status === 403) {
    return `It refused the credentials (${status}).`;
  }
  let reason = text.trim();
  try {
    const parsed = JSON.parse(reason) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string') reason = parsed.error;
    else if (typeof parsed.message === 'string') reason = parsed.message;
  } catch {
    // Plain text, as Loki and Tempo answer.
  }
  reason = redactSecrets(reason.replace(/\s+/g, ' ')).slice(0, 300);
  return reason ? `It answered ${status}: ${reason}` : `It answered ${status}.`;
}

/** What went wrong before an answer came, in words for the user. */
function describeConnectError(error: unknown): TelemetryRequestError {
  if (error instanceof TelemetryRequestError) return error;
  const causes: unknown[] = [];
  for (let e: unknown = error; e && causes.length < 5; e = (e as { cause?: unknown }).cause) {
    causes.push(e);
    if (e instanceof AggregateError) causes.push(...e.errors);
  }
  if (causes.some((e) => e instanceof BlockedAddressError)) {
    return new TelemetryRequestError(
      'blocked_address',
      'The host resolves to a private or reserved address: ForgeFlow only connects to public ones.',
    );
  }
  const timedOut = causes.some(
    (e) =>
      e instanceof errors.ConnectTimeoutError ||
      e instanceof errors.HeadersTimeoutError ||
      e instanceof errors.BodyTimeoutError ||
      (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')),
  );
  if (timedOut) {
    return new TelemetryRequestError(
      'timeout',
      `No answer within ${TELEMETRY_TIMEOUT_MS / 1000} seconds.`,
    );
  }
  const code = causes
    .map((e) => (e as { code?: unknown }).code)
    .find((c): c is string => typeof c === 'string');
  const words: Record<string, string> = {
    ENOTFOUND: 'The host name does not resolve.',
    EAI_AGAIN: 'The host name could not be resolved (DNS failure).',
    ECONNREFUSED: 'The connection was refused.',
    ECONNRESET: 'The connection was reset.',
    EHOSTUNREACH: 'The host is unreachable.',
    ENETUNREACH: 'The network is unreachable.',
    CERT_HAS_EXPIRED: 'Its TLS certificate has expired.',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Its TLS certificate is self-signed.',
    SELF_SIGNED_CERT_IN_CHAIN: 'Its TLS certificate is not trusted (self-signed chain).',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Its TLS certificate is not for this host name.',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Its TLS certificate could not be verified.',
  };
  return new TelemetryRequestError(
    'unreachable',
    (code && words[code]) ?? `The request failed${code ? ` (${code})` : ''}.`,
  );
}
