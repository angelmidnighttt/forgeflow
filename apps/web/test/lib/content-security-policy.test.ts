import { describe, expect, it } from '@jest/globals';
import { contentSecurityPolicy, newNonce } from '@/lib/content-security-policy';

const directives = (policy: string) =>
  Object.fromEntries(
    policy.split('; ').map((d) => {
      const [name, ...values] = d.split(' ');
      return [name, values];
    }),
  );

describe('contentSecurityPolicy', () => {
  it('lets scripts run only with the nonce, and nothing load from elsewhere', () => {
    const policy = directives(contentSecurityPolicy('abc123'));
    expect(policy['script-src']).toEqual(["'self'", "'nonce-abc123'", "'strict-dynamic'"]);
    expect(policy['script-src']).not.toContain("'unsafe-inline'");
    expect(policy['script-src']).not.toContain("'unsafe-eval'");
    expect(policy['default-src']).toEqual(["'self'"]);
    expect(policy['connect-src']).toEqual(["'self'"]);
    expect(policy['object-src']).toEqual(["'none'"]);
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
    expect(policy['base-uri']).toEqual(["'self'"]);
    expect(policy['form-action']).toEqual(["'self'"]);
    expect(policy).toHaveProperty('upgrade-insecure-requests');
  });

  it('allows eval and plain http in development only', () => {
    const policy = directives(contentSecurityPolicy('abc123', true));
    expect(policy['script-src']).toContain("'unsafe-eval'");
    expect(policy).not.toHaveProperty('upgrade-insecure-requests');
  });
});

describe('newNonce', () => {
  it('is 128 random bits, different every time', () => {
    const nonces = new Set(Array.from({ length: 100 }, () => newNonce()));
    expect(nonces.size).toBe(100);
    for (const nonce of nonces) expect(Buffer.from(nonce, 'base64')).toHaveLength(16);
  });
});
