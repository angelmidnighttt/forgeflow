import { describe, expect, it } from '@jest/globals';
import { redactSecrets } from '../../../src/common/utils/telemetry-redaction.util.js';

describe('redactSecrets', () => {
  it('redacts authorization headers and bearer or basic credentials', () => {
    expect(redactSecrets('Authorization: Bearer abc.def.ghi-123')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(redactSecrets('"authorization":"Basic dXNlcjpwYXNz"')).toBe(
      '"authorization":"Basic [REDACTED]"',
    );
    expect(redactSecrets('calling with bearer 0123456789abcdef now')).toBe(
      'calling with bearer [REDACTED] now',
    );
  });

  it('redacts credentials in URLs', () => {
    expect(redactSecrets('connect postgres://app:s3cr3t@db:5432/x failed')).toBe(
      'connect postgres://[REDACTED]@db:5432/x failed',
    );
    expect(redactSecrets('GET https://example.com/a?b=c')).toBe('GET https://example.com/a?b=c');
  });

  it('redacts tokens by their shape', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    expect(redactSecrets(`token ${jwt} expired`)).toBe('token [REDACTED] expired');
    expect(redactSecrets('ffp_abcdefghijklmnopqrstuvwxyz0123')).toBe('[REDACTED]');
    expect(redactSecrets('pushed with ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe(
      'pushed with [REDACTED]',
    );
    expect(redactSecrets('key AKIAIOSFODNN7EXAMPLE used')).toBe('key [REDACTED] used');
    expect(redactSecrets('xoxb-1234567890-abcdefghij')).toBe('[REDACTED]');
  });

  it('redacts values of secret-named keys, in key=value and JSON', () => {
    expect(redactSecrets('user=bob password=hunter2 retry=3')).toBe(
      'user=bob password=[REDACTED] retry=3',
    );
    expect(redactSecrets('{"api_key": "k-123", "level": "error"}')).toBe(
      '{"api_key": "[REDACTED]", "level": "error"}',
    );
    expect(redactSecrets('DB_PASSWORD=x SESSION_ID=abc client_secret: zzz')).toBe(
      'DB_PASSWORD=[REDACTED] SESSION_ID=[REDACTED] client_secret: [REDACTED]',
    );
  });

  it('redacts private key blocks whole', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE KEY-----';
    expect(redactSecrets(`key: ${pem} loaded`)).toBe('key: [REDACTED PRIVATE KEY] loaded');
  });

  it('leaves ordinary log lines alone', () => {
    const line = 'level=error msg="checkout failed" order=1234 latency_ms=812 status=500';
    expect(redactSecrets(line)).toBe(line);
  });
});
