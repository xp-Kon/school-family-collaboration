import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { academicTermArchiveSchema, academicTermCreateSchema, teachingGroupCreateSchema,
  teachingGroupMembersSchema, type AcademicTermList, type AcademicTermState, type AcademicTermView,
  type TeachingGroupList, type TeachingGroupMemberView, type TeachingGroupView } from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

type Role = 'teacher' | 'guardian';
type Operation = 'term_create' | 'term_archive' | 'group_create' | 'group_member_add' | 'group_member_remove';
const events: Record<Operation, string> = {
  term_create: 'academic.term_created', term_archive: 'academic.term_archived',
  group_create: 'academic.group_created', group_member_add: 'academic.group_member_added',
  group_member_remove: 'academic.group_member_removed',
};

interface TermRow {
  id: string; name: string; starts_on: string; ends_on: string; state: AcademicTermState;
  version: number; created_at: Date;
}
interface GroupRow {
  id: string; term_id: string; term_name: string; term_state: string; name: string; subject: string;
  teacher_id: string; teacher_name: string; created_at: Date; version: number;
}
interface GroupMemberRow { student_id: string; student_name: string; class_id: string; created_at: Date }

const groupQuery = z.object({ termId: uuid.optional() }).strict();

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: Role) => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);

async function command(client: PoolClient, school: string, op: Operation, target: string, expected: number,
  data: Record<string, unknown>, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.academic_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}

async function termRow(client: PoolClient, school: string, id: string): Promise<TermRow | undefined> {
  const result = await client.query<TermRow>(`SELECT id,name,to_char(starts_on,'YYYY-MM-DD') AS starts_on,
    to_char(ends_on,'YYYY-MM-DD') AS ends_on,state,version,created_at
    FROM core.academic_terms WHERE school_id=$1 AND id=$2`, [school, id]);
  return result.rows[0];
}
// canArchive 只给前端画按钮，真正权限在命令函数里
function termView(school: string, row: TermRow, role: Role): AcademicTermView {
  return {
    id: row.id, schoolId: school, name: row.name, startsOn: row.starts_on, endsOn: row.ends_on,
    state: row.state, version: row.version, createdAt: row.created_at.toISOString(),
    canArchive: role === 'teacher' && row.state === 'active',
  };
}

async function groupView(client: PoolClient, school: string, id: string, role: Role,
  identity: Identity): Promise<TeachingGroupView | undefined> {
  const group = (await client.query<GroupRow>('SELECT * FROM core.teaching_group_context($1,$2)', [school, id])).rows[0];
  if (!group) return undefined;
  const members = await client.query<GroupMemberRow>('SELECT * FROM core.teaching_group_members_context($1,$2)', [school, id]);
  const roster: TeachingGroupMemberView[] = members.rows.map(member => ({
    studentId: member.student_id, studentName: member.student_name, classId: member.class_id,
    addedAt: member.created_at.toISOString(),
  }));
  return {
    id: group.id, schoolId: school, termId: group.term_id, termName: group.term_name, name: group.name,
    subject: group.subject, teacherId: group.teacher_id, teacherName: group.teacher_name,
    version: group.version, createdAt: group.created_at.toISOString(), memberCount: roster.length, members: roster,
    canManage: role === 'teacher' && group.teacher_id === identity.userId,
  };
}

export async function listTerms(school: string, identity: Identity): Promise<AcademicTermList> {
  return transaction(school, identity, async (client, role) => {
    const rows = await client.query<TermRow>(`SELECT id,name,to_char(starts_on,'YYYY-MM-DD') AS starts_on,
      to_char(ends_on,'YYYY-MM-DD') AS ends_on,state,version,created_at
      FROM core.academic_terms WHERE school_id=$1 ORDER BY starts_on,id`, [school]);
    return { items: rows.rows.map(row => termView(school, row, role)) };
  });
}

export async function createTerm(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<AcademicTermView> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = academicTermCreateSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /academic-terms', key, input,
      () => command(client, school, 'term_create', randomUUID(), 0,
        { name: input.name, starts_on: input.startsOn, ends_on: input.endsOn }, requestId));
    const row = await termRow(client, school, result.id);
    if (!row) throw invisible();
    return termView(school, row, role);
  });
}

export async function archiveTerm(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<AcademicTermView> {
  // 先挡非法 UUID
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = academicTermArchiveSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /academic-terms/${id}/archive`, key, input,
      () => command(client, school, 'term_archive', id, input.expectedVersion, {}, requestId));
    const row = await termRow(client, school, result.id);
    if (!row) throw invisible();
    return termView(school, row, role);
  });
}

export async function listGroups(school: string, identity: Identity, raw: unknown): Promise<TeachingGroupList> {
  const query = groupQuery.parse(raw);
  return transaction(school, identity, async (client, role) => {
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.teaching_groups WHERE school_id=$1
      AND ($2::uuid IS NULL OR term_id=$2) ORDER BY created_at,id`, [school, query.termId ?? null]);
    const items: TeachingGroupView[] = [];
    for (const { id } of ids.rows) {
      const view = await groupView(client, school, id, role, identity);
      if (view) items.push(view);
    }
    return { items };
  });
}

export async function createGroup(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<TeachingGroupView> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = teachingGroupCreateSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /teaching-groups', key, input,
      () => command(client, school, 'group_create', randomUUID(), 0,
        { term_id: input.termId, name: input.name, subject: input.subject }, requestId));
    const view = await groupView(client, school, result.id, role, identity);
    if (!view) throw invisible();
    return view;
  });
}

// 添加和移除只差一个 op 和路径后缀
async function mutateMembers(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string, op: 'group_member_add' | 'group_member_remove'): Promise<TeachingGroupView> {
  uuid.parse(id);
  const suffix = op === 'group_member_remove' ? '/remove' : '';
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = teachingGroupMembersSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /teaching-groups/${id}/members${suffix}`, key, input,
      () => command(client, school, op, id, 0, { student_ids: input.studentIds }, requestId));
    const view = await groupView(client, school, result.id, role, identity);
    if (!view) throw invisible();
    return view;
  });
}

export function addGroupMembers(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<TeachingGroupView> {
  return mutateMembers(school, id, identity, raw, key, requestId, 'group_member_add');
}

export function removeGroupMembers(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<TeachingGroupView> {
  return mutateMembers(school, id, identity, raw, key, requestId, 'group_member_remove');
}