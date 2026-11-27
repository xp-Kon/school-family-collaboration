import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources, login } from './d3-helpers.mjs';

const chainPath = s => `${school(s)}/admin/audit-chain`;
const noticePath = s => `${school(s)}/notifications`;

describe('D13 audit hash chain', { concurrency: false }, () => {
  after(closeResources);

  test('school administrators can verify the chain; tampering is detected; other roles get 404', async () => {
    const admin = await login('admin-a');
    const teacher = await login('teacher-a');
    const draft = await post(teacher, noticePath(ids.schoolA), {
      title: `合成审计链-${key()}`, body: '仅用于验证审计链的合成正文。', kind: 'information',
      classId: ids.classA, dueAt: null,
    });
    await post(teacher, `${noticePath(ids.schoolA)}/${draft.id}/publish`, { expectedVersion: draft.version });

    const status = await get(admin, chainPath(ids.schoolA));
    assert.ok(status.checked > 0);
    assert.equal(status.broken, 0);
    assert.match(status.headHash, /^[0-9a-f]{64}$/);
    assert.ok(status.lastEntryAt);
    denied(await http(chainPath(ids.schoolA), { session: teacher }), 404);
    denied(await http(chainPath(ids.schoolB), { session: admin }), 404);

    const target = (await database('admin').query(
      `SELECT id FROM core.audit_events WHERE school_id=$1 AND entry_hash IS NOT NULL ORDER BY created_at,id LIMIT 1`,
      [ids.schoolA])).rows[0];
    assert.ok(target);
    await database('admin').query(`UPDATE core.audit_events SET action='tampered.action' WHERE school_id=$1 AND id=$2`,
      [ids.schoolA, target.id]);
    const broken = await get(admin, chainPath(ids.schoolA));
    assert.ok(broken.broken >= 1);
    assert.ok(broken.firstBrokenId);
  });
});