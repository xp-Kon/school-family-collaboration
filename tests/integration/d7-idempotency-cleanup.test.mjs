import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { closeResources, database, ids, key } from './d3-helpers.mjs';

// docs/09 §3.4 item 16: the cleanup routine is a global, age-based maintenance
// operation. Rows are inserted by the migration-owner connection because the
// runtime roles never receive table-level DELETE, then removed as stsf_worker
// through the SECURITY DEFINER function only.
const teacherId = '40000000-0000-4000-8000-000000000001';
const DAY_MS = 24 * 60 * 60 * 1000;

async function insertKey(createdAt) {
  const action = `D7-idempotency-cleanup-${key()}`;
  await database('admin').query(
    `INSERT INTO core.idempotency_keys(school_id,actor_id,action,key,body_hash,result,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [ids.schoolA, teacherId, action, 'synthetic-key', '0'.repeat(64), { ok: true }, createdAt],
  );
  return action;
}

async function present(actions) {
  const result = await database('admin').query(
    'SELECT action FROM core.idempotency_keys WHERE action=ANY($1::text[]) ORDER BY action', [actions]);
  return result.rows.map((row) => row.action);
}

async function cleanup(retention) {
  const result = await database('worker').query(
    "SELECT core.cleanup_idempotency_keys($1::interval) AS removed", [retention]);
  return result.rows[0].removed;
}

describe('D7 idempotency key cleanup', () => {
  after(closeResources);

  test('created_at index supports the global age-based cleanup', async () => {
    const result = await database('admin').query(`
      SELECT a.attname AS column_name
      FROM pg_index x
        JOIN pg_class i ON i.oid=x.indexrelid
        JOIN pg_class t ON t.oid=x.indrelid
        JOIN pg_namespace n ON n.oid=t.relnamespace
        JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum,ord) ON true
        JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
      WHERE n.nspname='core' AND t.relname='idempotency_keys' AND k.ord=1`);
    assert.ok(result.rows.some((row) => row.column_name === 'created_at'),
      'core.idempotency_keys must lead an index with created_at');
  });

  test('only stsf_worker may execute the cleanup routine', async () => {
    const result = await database('admin').query(`
      SELECT has_function_privilege('stsf_worker','core.cleanup_idempotency_keys(interval)','EXECUTE') AS worker,
             has_function_privilege('stsf_app','core.cleanup_idempotency_keys(interval)','EXECUTE') AS app,
             coalesce(array_to_string(p.proacl,','),'') AS acl
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname='cleanup_idempotency_keys'`);
    assert.equal(result.rows.length, 1, 'exactly one cleanup function');
    assert.equal(result.rows[0].worker, true);
    assert.equal(result.rows[0].app, false);
    assert.ok(!result.rows[0].acl.split(',').some((entry) => entry.startsWith('=X/')),
      'PUBLIC must not retain EXECUTE');
  });

  test('deletes only expired keys and repeats idempotently', async () => {
    const expired = await insertKey(new Date(Date.now() - 8 * DAY_MS));
    const fresh = await insertKey(new Date());
    assert.deepEqual((await present([expired, fresh])).sort(), [expired, fresh].sort(), 'both keys exist before cleanup');

    assert.equal(await cleanup('7 days'), 1, 'one expired key removed');
    assert.deepEqual(await present([expired, fresh]), [fresh], 'only the fresh key remains');

    assert.equal(await cleanup('7 days'), 0, 'a repeated cleanup removes nothing');
    assert.deepEqual(await present([expired, fresh]), [fresh], 'the fresh key survives the repeat');
  });

  test('rejects a non-positive retention instead of deleting everything', async () => {
    const retained = await insertKey(new Date());
    await assert.rejects(cleanup('0 days'), /Retention must be a positive interval/);
    assert.deepEqual(await present([retained]), [retained], 'zero retention is rejected, no rows removed');
  });
});