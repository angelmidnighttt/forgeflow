import { lookup as dnsLookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { errors } from 'undici';
import type { AddressPolicy } from './address-policy.util.js';

/**
 * The pieces every request ForgeFlow sends to a URL a user typed is built with (datasources,
 * action webhooks, health checks): a DNS lookup that refuses addresses the policy does not allow
 * (checked in the connection's own lookup, so the address checked is the one connected to: no
 * DNS rebinding), and the words for what went wrong before an answer came.
 */

/** A refused address, from the guarded DNS lookup (undici hands it back as the connect error). */
export class BlockedAddressError extends Error {
  readonly code = 'FORGEFLOW_BLOCKED_ADDRESS';
  constructor(hostname: string) {
    super(`${hostname} resolves to a private or reserved address`);
  }
}

/**
 * A DNS lookup for net.connect that refuses a host if any of its addresses is not allowed (all
 * of them, not only the first: the connection may try the others).
 */
export function guardedLookup(policy: AddressPolicy): LookupFunction {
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

export type ConnectFailureReason = 'blocked_address' | 'timeout' | 'unreachable';

/** What went wrong before an answer came, in words for the user. */
export function connectFailure(
  error: unknown,
  timeoutMs: number,
): { reason: ConnectFailureReason; message: string } {
  const causes: unknown[] = [];
  for (let e: unknown = error; e && causes.length < 5; e = (e as { cause?: unknown }).cause) {
    causes.push(e);
    if (e instanceof AggregateError) causes.push(...e.errors);
  }
  if (causes.some((e) => e instanceof BlockedAddressError)) {
    return {
      reason: 'blocked_address',
      message:
        'The host resolves to a private or reserved address: ForgeFlow only connects to public ones.',
    };
  }
  const timedOut = causes.some(
    (e) =>
      e instanceof errors.ConnectTimeoutError ||
      e instanceof errors.HeadersTimeoutError ||
      e instanceof errors.BodyTimeoutError ||
      (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')),
  );
  if (timedOut) {
    return { reason: 'timeout', message: `No answer within ${timeoutMs / 1000} seconds.` };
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
  return {
    reason: 'unreachable',
    message: (code && words[code]) ?? `The request failed${code ? ` (${code})` : ''}.`,
  };
}

/** The body as text, at most `max` bytes of it (the rest is dropped, not an error). */
export async function readTruncated(
  body: AsyncIterable<Buffer> & { destroy(): void },
  max: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const room = max - size;
    if (chunk.length >= room) {
      chunks.push(chunk.subarray(0, room));
      body.destroy();
      break;
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}
