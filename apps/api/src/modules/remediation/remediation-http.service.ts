import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Agent, request } from 'undici';
import { API_ENV, TELEMETRY_ADDRESS_POLICY } from '../../common/constants/injection-tokens.js';
import { ANSWER_MAX_BYTES } from '../../common/constants/remediation.constants.js';
import { ipLiteralOf, type AddressPolicy } from '../../common/utils/address-policy.util.js';
import {
  connectFailure,
  guardedLookup,
  readTruncated,
} from '../../common/utils/guarded-http.util.js';
import type { ApiEnv } from '../../config/env.js';

/** An answer, or why there was none (`reason` tells whether trying again may help). */
export type HttpAnswer =
  | { ok: true; status: number; text: string }
  | {
      ok: false;
      reason: 'blocked_address' | 'timeout' | 'unreachable' | 'bad_url';
      message: string;
    };

/**
 * The way remediation reaches URLs users typed (action webhooks, health checks): as for
 * datasources, only addresses the policy allows (public ones; checked again at connection), no
 * redirects, no proxy, a time limit over the whole request, the answer cut at ANSWER_MAX_BYTES.
 */
@Injectable()
export class RemediationHttpService implements OnApplicationShutdown {
  private readonly agent: Agent;
  readonly userAgent: string;

  constructor(
    @Inject(TELEMETRY_ADDRESS_POLICY) private readonly policy: AddressPolicy,
    @Inject(API_ENV) env: ApiEnv,
  ) {
    this.userAgent = `ForgeFlow/${env.APP_VERSION}`;
    this.agent = new Agent({
      connect: { lookup: guardedLookup(policy), timeout: 10_000 },
      // The request's own signal ends it sooner (an action's timeout is at most 60 seconds).
      headersTimeout: 65_000,
      bodyTimeout: 65_000,
      keepAliveTimeout: 10_000,
      connections: 8,
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.agent.close();
  }

  async send(
    method: 'GET' | 'POST',
    url: string,
    options: {
      headers?: Record<string, string>;
      body?: string;
      timeoutMs: number;
      signal?: AbortSignal;
    },
  ): Promise<HttpAnswer> {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return { ok: false, reason: 'bad_url', message: 'The URL is not valid.' };
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return { ok: false, reason: 'bad_url', message: 'Only http:// and https:// URLs are used.' };
    }
    const literal = ipLiteralOf(target.hostname);
    if (literal !== undefined && !this.policy(literal)) {
      return {
        ok: false,
        reason: 'blocked_address',
        message:
          'The URL points to a private or reserved address: ForgeFlow only connects to public ones.',
      };
    }
    const timeout = AbortSignal.timeout(options.timeoutMs);
    try {
      const response = await request(target, {
        method,
        headers: { 'user-agent': this.userAgent, ...options.headers },
        body: options.body,
        dispatcher: this.agent,
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
      });
      const text = await readTruncated(response.body, ANSWER_MAX_BYTES);
      return { ok: true, status: response.statusCode, text };
    } catch (error) {
      const failure = connectFailure(error, options.timeoutMs);
      return { ok: false, reason: failure.reason, message: failure.message };
    }
  }
}
