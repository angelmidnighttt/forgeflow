// Sends one email to OPS_ALERT_EMAILS, the way ForgeFlow reports its own failures, to check the
// addresses and the SMTP settings without waiting for a real error. On the server:
//   forgeflow-compose exec api node apps/api/dist/scripts/send-test-error-email.js
import { createTransport } from 'nodemailer';
import { SMTP_TIMEOUTS } from '../common/constants/mail.constants.js';
import { opsErrorTemplate } from '../common/templates/ops-error.template.js';
import { loadApiEnv } from '../config/env.js';

const env = loadApiEnv();
if (env.OPS_ALERT_EMAILS.length === 0) {
  console.error('OPS_ALERT_EMAILS is empty: nobody to email.');
  process.exit(1);
}

const email = opsErrorTemplate({
  error: new Error('A test of the error emails: nothing failed.'),
  context: { kind: 'process', process: 'api' },
  host: new URL(env.APP_ORIGIN).host,
  version: env.APP_VERSION,
  at: new Date(),
  repeats: 0,
});
const transport = createTransport({ url: env.SMTP_URL, ...SMTP_TIMEOUTS });
try {
  const info = await transport.sendMail({
    from: env.MAIL_FROM,
    to: env.OPS_ALERT_EMAILS.join(', '),
    subject: '[ForgeFlow] Test of the error emails',
    text: email.text,
    html: email.html,
  });
  console.log(`Sent to ${env.OPS_ALERT_EMAILS.length} address(es), message ${info.messageId}.`);
} finally {
  transport.close();
}
