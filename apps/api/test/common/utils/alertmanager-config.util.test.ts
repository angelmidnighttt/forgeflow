import { describe, expect, it } from '@jest/globals';
import { alertmanagerConfig } from '../../../src/common/utils/alertmanager-config.util.js';

interface Config {
  global: Record<string, unknown>;
  route: Record<string, unknown>;
  receivers: unknown[];
}
const parse = (text: string) => JSON.parse(text) as Config;

describe('alertmanagerConfig', () => {
  it('emails the operators through an smtps server, TLS from the first byte', () => {
    const config = parse(
      alertmanagerConfig({
        smtpUrl: 'smtps://ops%40example.com:p%40ss%22word@smtp.example.com:465',
        mailFrom: 'ForgeFlow <ops@example.com>',
        to: ['a@example.com', 'b@example.com'],
      }),
    );
    expect(config.global).toEqual({
      smtp_smarthost: 'smtp.example.com:465',
      smtp_from: 'ForgeFlow <ops@example.com>',
      smtp_auth_username: 'ops@example.com',
      smtp_auth_password: 'p@ss"word',
      smtp_require_tls: false,
      resolve_timeout: '5m',
    });
    expect(config.route).toMatchObject({ receiver: 'operators', group_by: ['alertname'] });
    expect(config.receivers).toEqual([
      {
        name: 'operators',
        email_configs: [
          expect.objectContaining({ to: 'a@example.com, b@example.com', send_resolved: true }),
        ],
      },
    ]);
  });

  it('insists on STARTTLS over smtp://, and has no login without credentials', () => {
    const config = parse(
      alertmanagerConfig({
        smtpUrl: 'smtp://mail.internal',
        mailFrom: 'ops@example.com',
        to: ['a@example.com'],
      }),
    );
    expect(config.global.smtp_smarthost).toBe('mail.internal:25');
    expect(config.global.smtp_require_tls).toBe(true);
    expect(config.global).not.toHaveProperty('smtp_auth_username');
  });

  it('emails nobody when there are no operators', () => {
    const config = parse(
      alertmanagerConfig({ smtpUrl: 'smtp://localhost:1025', mailFrom: 'a@b.c', to: [] }),
    );
    expect(config.receivers).toEqual([{ name: 'operators' }]);
  });
});
