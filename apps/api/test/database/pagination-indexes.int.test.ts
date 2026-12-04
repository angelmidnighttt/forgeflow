import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createDatabase, type DatabaseHandle } from '@forgeflow/database';
import { sql, type SQL } from 'drizzle-orm';
import { testOwnerDatabaseUrl } from '../support/test-database.js';

/**
 * The newest-first lists (audit log, deployments, recommendations, webhook deliveries) must read
 * their index in order and stop after one page. With an index whose order does not match the
 * query (Drizzle's desc() alone means DESC NULLS LAST, `ORDER BY … DESC` means NULLS FIRST),
 * PostgreSQL sorts every row of the organization or project instead: 200 000 deployments took
 * 25 ms a page instead of 0.05 ms. Checked on the query plans, so no data is needed.
 */
let database: DatabaseHandle;

beforeAll(() => {
  database = createDatabase(testOwnerDatabaseUrl(), { max: 1 });
});

afterAll(async () => {
  await database.close();
});

/**
 * The plan's node types. Sequential and bitmap scans and sorting are discouraged, so on these
 * near-empty tables the planner still takes an index that yields rows in order when there is one;
 * when the index order does not match, it has no way around a Sort.
 */
async function planNodes(query: SQL): Promise<string[]> {
  return database.db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
    await tx.execute(sql`SET LOCAL enable_sort = off`);
    const result = await tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${query}`);
    const nodes: string[] = [];
    const walk = (node: { 'Node Type': string; Plans?: unknown[] }) => {
      nodes.push(node['Node Type']);
      for (const child of node.Plans ?? []) walk(child as typeof node);
    };
    const plan = result.rows[0]!['QUERY PLAN'] as Array<{ Plan: { 'Node Type': string } }>;
    walk(plan[0]!.Plan);
    return nodes;
  });
}

describe('newest-first pagination', () => {
  it('has no descending index column with NULLS LAST', async () => {
    const result = await database.db.execute<{ indexname: string }>(sql`
      SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND indexdef LIKE '%DESC NULLS LAST%'`);
    expect(result.rows.map((row) => row.indexname)).toEqual([]);
  });

  const id = randomUUID();
  const cursor = sql`(${new Date().toISOString()}::timestamptz, ${randomUUID()}::uuid)`;
  it.each([
    [
      'deployments, first page',
      sql`SELECT * FROM deployments WHERE project_id = ${id} ORDER BY created_at DESC, id DESC LIMIT 31`,
    ],
    [
      'deployments, next page',
      sql`SELECT * FROM deployments WHERE project_id = ${id} AND (created_at, id) < ${cursor}
          ORDER BY created_at DESC, id DESC LIMIT 31`,
    ],
    [
      'audit log, next page',
      sql`SELECT * FROM audit_logs WHERE organization_id = ${id} AND (created_at, id) < ${cursor}
          ORDER BY created_at DESC, id DESC LIMIT 51`,
    ],
    [
      'recommendations (Approvals), next page',
      sql`SELECT * FROM recommendations WHERE organization_id = ${id} AND (created_at, id) < ${cursor}
          ORDER BY created_at DESC, id DESC LIMIT 26`,
    ],
    [
      'webhook deliveries',
      sql`SELECT * FROM webhook_deliveries WHERE integration_id = ${id}
          ORDER BY received_at DESC LIMIT 20`,
    ],
  ])('%s reads the index in order, without sorting', async (_, query) => {
    const nodes = await planNodes(query);
    expect(nodes).not.toContain('Sort');
    expect(nodes.some((node) => node.startsWith('Index'))).toBe(true);
  });
});
