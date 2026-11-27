import type { SchoolTeacherRoster } from '../../../packages/contracts/src/index.js';
import { schoolTransaction, type Identity } from './security.js';

// 教师目录，最多 200 人
export async function listSchoolTeachers(school: string, identity: Identity): Promise<SchoolTeacherRoster> {
  return schoolTransaction(school, identity, async client => {
    const result = await client.query<{ id: string; display_name: string }>('SELECT id,display_name FROM core.school_teacher_roster($1) LIMIT 200', [school]);
    return { items: result.rows.map(row => ({ id: row.id, displayName: row.display_name })) };
  });
}