// Writes Alertmanager's configuration from the api's mail settings, so the alerts about ForgeFlow
// itself (infra/production/prometheus/rules) are emailed to OPS_ALERT_EMAILS through SMTP_URL,
// from MAIL_FROM. deploy.sh runs it (compose service alertmanager-config) before each switch:
//   node apps/api/dist/scripts/alertmanager-config.js /config/alertmanager.yml
import { chmod, chown, writeFile } from 'node:fs/promises';
import { loadDotEnv, parseEnv } from '@forgeflow/config';
import { z } from 'zod';
import { alertmanagerConfig } from '../common/utils/alertmanager-config.util.js';
import { apiEnvSchema } from '../config/env.js';

/** The user Alertmanager's image runs as (nobody). */
const ALERTMANAGER_UID = 65_534;

const output = process.argv[2];
if (!output) {
  console.error('usage: alertmanager-config.js <output file>');
  process.exit(2);
}

loadDotEnv();
const env = parseEnv(
  z.object({
    SMTP_URL: apiEnvSchema.shape.SMTP_URL,
    MAIL_FROM: apiEnvSchema.shape.MAIL_FROM,
    OPS_ALERT_EMAILS: apiEnvSchema.shape.OPS_ALERT_EMAILS,
  }),
);
// It holds the SMTP password: readable by Alertmanager's user (nobody, 65534) alone.
await writeFile(
  output,
  alertmanagerConfig({
    smtpUrl: env.SMTP_URL,
    mailFrom: env.MAIL_FROM,
    to: env.OPS_ALERT_EMAILS,
  }),
  { mode: 0o600 },
);
await chmod(output, 0o600);
if (process.getuid?.() === 0) await chown(output, ALERTMANAGER_UID, ALERTMANAGER_UID);
console.log(
  env.OPS_ALERT_EMAILS.length > 0
    ? `Alertmanager emails ${env.OPS_ALERT_EMAILS.length} address(es).`
    : 'OPS_ALERT_EMAILS is empty: Alertmanager emails nobody.',
);
