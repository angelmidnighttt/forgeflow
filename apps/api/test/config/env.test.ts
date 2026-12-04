import { describe, expect, it } from '@jest/globals';
import { apiEnvSchema } from '../../src/config/env.js';

const valid = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://forgeflow:forgeflow@localhost:5432/forgeflow',
  JWT_SECRET: 'dev-only-local-jwt-secret-change-me-0123456789',
  SECRET_ENCRYPTION_KEYS: '1:ZGV2LW9ubHktbG9jYWwtc2VjcmV0LWtleS0wMTIzNDU=',
  SMTP_URL: 'smtp://localhost:1025',
  MAIL_FROM: 'ForgeFlow <no-reply@forgeflow.localhost>',
};

function issuesFor(overrides: Record<string, string | undefined>): string[] {
  const result = apiEnvSchema.safeParse({ ...valid, ...overrides });
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('apiEnvSchema', () => {
  it('accepts the values from .env.example', () => {
    expect(issuesFor({})).toEqual([]);
  });

  it('accepts smtp:// and smtps:// URLs, with or without credentials', () => {
    for (const url of ['smtp://localhost:1025', 'smtps://user:p%40ss@smtp.example.com:465']) {
      expect(issuesFor({ SMTP_URL: url })).toEqual([]);
    }
  });

  it('rejects a missing SMTP_URL or one with another scheme', () => {
    for (const url of [undefined, 'http://localhost:1025', 'localhost:1025']) {
      expect(issuesFor({ SMTP_URL: url })).toEqual(['SMTP_URL']);
    }
  });

  it('accepts MAIL_FROM as a bare address or as "Name <address>"', () => {
    for (const from of ['no-reply@forgeflow.dev', 'ForgeFlow <no-reply@forgeflow.dev>']) {
      expect(issuesFor({ MAIL_FROM: from })).toEqual([]);
    }
  });

  it('reads TRUST_PROXY as Express expects it', () => {
    const parse = (value?: string) =>
      apiEnvSchema.parse({ ...valid, TRUST_PROXY: value }).TRUST_PROXY;
    expect(parse(undefined)).toBeUndefined();
    expect(parse('false')).toBeUndefined();
    expect(parse('true')).toBe(true);
    expect(parse('1')).toBe(1);
    expect(parse('loopback')).toBe('loopback');
    expect(parse('10.0.0.0/8, 172.16.0.1')).toBe('10.0.0.0/8, 172.16.0.1');
  });

  it('takes GitHub sign-in settings as a pair', () => {
    expect(issuesFor({ GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' })).toEqual([]);
    expect(issuesFor({ GITHUB_CLIENT_ID: 'id' })).toEqual(['GITHUB_CLIENT_SECRET']);
    expect(issuesFor({ GITHUB_CLIENT_SECRET: 'secret' })).toEqual(['GITHUB_CLIENT_SECRET']);
  });

  it('rejects a MAIL_FROM that is not an address', () => {
    for (const from of [undefined, '', 'ForgeFlow', 'ForgeFlow <no-reply>', 'a@b, c@d']) {
      expect(issuesFor({ MAIL_FROM: from })).toEqual(['MAIL_FROM']);
    }
  });

  it('reads SECRET_ENCRYPTION_KEYS as a keyring whose highest version is current', () => {
    const one = Buffer.alloc(32, 1).toString('base64');
    const two = Buffer.alloc(32, 2).toString('base64');
    const keyring = apiEnvSchema.parse({
      ...valid,
      SECRET_ENCRYPTION_KEYS: ` 2:${two} , 1:${one} `,
    }).SECRET_ENCRYPTION_KEYS;
    expect(keyring.current).toBe(2);
    expect([...keyring.keys.keys()].sort()).toEqual([1, 2]);
    expect(keyring.keys.get(1)).toEqual(Buffer.alloc(32, 1));
  });

  it('rejects malformed encryption keys', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    for (const value of [
      undefined,
      '',
      key, // no version
      `0:${key}`,
      `1:${Buffer.alloc(16).toString('base64')}`, // 16 bytes
      `1:${key},1:${key}`,
      '1:not base64!',
    ]) {
      expect(issuesFor({ SECRET_ENCRYPTION_KEYS: value })).toEqual(['SECRET_ENCRYPTION_KEYS']);
    }
  });

  it('refuses the development keys in production', () => {
    const real = `2:${Buffer.alloc(32, 9).toString('base64')}`;
    const production = {
      NODE_ENV: 'production',
      JWT_SECRET: 'a-real-production-secret-0123456789abcdef',
    };
    expect(issuesFor({ ...production, SECRET_ENCRYPTION_KEYS: real })).toEqual([]);
    expect(issuesFor(production)).toEqual(['SECRET_ENCRYPTION_KEYS']);
    // Still listed next to a real key, it is refused all the same.
    expect(
      issuesFor({
        ...production,
        SECRET_ENCRYPTION_KEYS: `${real},${valid.SECRET_ENCRYPTION_KEYS}`,
      }),
    ).toEqual(['SECRET_ENCRYPTION_KEYS']);
  });

  it('reads the workflow worker’s queues and lease', () => {
    const parsed = apiEnvSchema.parse({ ...valid, WORKFLOW_QUEUES: ' remediation , ,default' });
    expect(parsed.WORKFLOW_QUEUES).toEqual(['remediation', 'default']);
    expect(parsed.WORKFLOW_LEASE_SECONDS).toBe(30);
    expect(apiEnvSchema.parse(valid).WORKFLOW_QUEUES).toEqual([]);
    expect(issuesFor({ WORKFLOW_LEASE_SECONDS: '2' })).toEqual(['WORKFLOW_LEASE_SECONDS']);
  });

  it('allows private addresses on one machine only, never in production', () => {
    expect(apiEnvSchema.parse(valid).ALLOW_PRIVATE_ADDRESSES).toBe(false);
    expect(apiEnvSchema.parse({ ...valid, ALLOW_PRIVATE_ADDRESSES: 'true' })).toMatchObject({
      ALLOW_PRIVATE_ADDRESSES: true,
    });
    expect(
      issuesFor({
        NODE_ENV: 'production',
        JWT_SECRET: 'a-real-production-secret-0123456789abcdef',
        SECRET_ENCRYPTION_KEYS: `2:${Buffer.alloc(32, 9).toString('base64')}`,
        ALLOW_PRIVATE_ADDRESSES: 'true',
      }),
    ).toEqual(['ALLOW_PRIVATE_ADDRESSES']);
  });
});
