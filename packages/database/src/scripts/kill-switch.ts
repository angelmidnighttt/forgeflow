import { hostname, userInfo } from 'node:os';
import pg from 'pg';
import { loadMigrationEnv } from '../env.js';

// The kill switch of the whole installation (docs/adr/ADR-0008): while on, no remediation of any
// organization executes, whatever was approved. As the owner of the tables: the api can read the
// switch but never change it.
//
//   kill-switch status
//   kill-switch on "<reason>"
//   kill-switch off
const FLAG = 'automation_kill_switch';
const [command = 'status', ...rest] = process.argv.slice(2);
const reason = rest.join(' ').trim() || null;

if (!['status', 'on', 'off'].includes(command)) {
  console.error('Usage: kill-switch status | on "<reason>" | off');
  process.exit(2);
}
if (command === 'on' && !reason) {
  console.error('Say why: kill-switch on "<reason>" (people see it next to blocked remediations).');
  process.exit(2);
}

const env = loadMigrationEnv();
const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
await client.connect();
try {
  if (command !== 'status') {
    let who = 'operator';
    try {
      who = `${userInfo().username}@${hostname()}`;
    } catch {
      // No user database entry (a container): "operator" says enough.
    }
    await client.query(
      `INSERT INTO platform_flags (name, enabled, reason, changed_by, changed_at)
         VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (name) DO UPDATE
         SET enabled = EXCLUDED.enabled, reason = EXCLUDED.reason,
             changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at`,
      [FLAG, command === 'on', command === 'on' ? reason : null, who],
    );
  }
  const { rows } = await client.query<{
    enabled: boolean;
    reason: string | null;
    changed_by: string | null;
    changed_at: Date | null;
  }>('SELECT enabled, reason, changed_by, changed_at FROM platform_flags WHERE name = $1', [FLAG]);
  const flag = rows[0];
  if (!flag?.enabled) {
    console.log('Kill switch: off. Approved remediations execute.');
  } else {
    console.log(
      `Kill switch: ON since ${flag.changed_at?.toISOString() ?? '?'} (${flag.changed_by ?? '?'}).`,
    );
    console.log(`Reason: ${flag.reason ?? '-'}`);
    console.log('No remediation of any organization executes until it is turned off.');
  }
} finally {
  await client.end();
}
