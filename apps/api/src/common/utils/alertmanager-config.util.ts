/** What Alertmanager needs to email ForgeFlow's own alerts (the api's mail settings). */
export interface OpsMailSettings {
  /** smtp://user:pass@host:587 (STARTTLS required) or smtps://user:pass@host:465 (TLS). */
  smtpUrl: string;
  /** `address` or `Name <address>`. */
  mailFrom: string;
  /** Who gets the alerts; none: Alertmanager keeps them to itself (its UI). */
  to: string[];
}

const SUBJECT =
  '[ForgeFlow] {{ if eq .Status "firing" }}Cảnh báo{{ else }}Đã hết{{ end }}: {{ .CommonLabels.alertname }}';

/**
 * Alertmanager's configuration for the alerts about ForgeFlow itself (infra/production/prometheus):
 * one email per alert name, again every 4 hours while it fires, and once when it resolves. As
 * JSON, which is YAML too, so no value (a password with a quote) needs escaping.
 */
export function alertmanagerConfig(settings: OpsMailSettings): string {
  const url = new URL(settings.smtpUrl);
  const implicitTls = url.protocol === 'smtps:';
  const port = url.port || (implicitTls ? '465' : '25');
  const receiver =
    settings.to.length === 0
      ? { name: 'operators' }
      : {
          name: 'operators',
          email_configs: [
            {
              to: settings.to.join(', '),
              send_resolved: true,
              headers: { Subject: SUBJECT },
            },
          ],
        };
  const config = {
    global: {
      smtp_smarthost: `${url.hostname}:${port}`,
      smtp_from: settings.mailFrom,
      ...(url.username
        ? {
            smtp_auth_username: decodeURIComponent(url.username),
            smtp_auth_password: decodeURIComponent(url.password),
          }
        : {}),
      // Port 465 is TLS from the first byte; otherwise insist on STARTTLS (a password is sent).
      smtp_require_tls: !implicitTls,
      resolve_timeout: '5m',
    },
    route: {
      receiver: 'operators',
      group_by: ['alertname'],
      group_wait: '30s',
      group_interval: '5m',
      repeat_interval: '4h',
    },
    receivers: [receiver],
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}
