import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AttendanceKind, AttendanceList, AttendanceRevision, AttendanceSummary, AttendanceView } from '../../../packages/contracts/src/index.js';
import { conflict, invalid, invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { idempotent, record } from './notifications.js';
import { boundedText, calendarDate, classAccess, localDate, pagination, studentAccess, timestamp } from './d3-common.js';

const kind = z.enum(['arrived', 'departed', 'absent', 'late', 'missing_record']);
const observation = { kind, occurredAt: timestamp, source: boundedText(160), note: boundedText(2000, 0) };
// 只有上午/下午两个槽
const createSchema = z.object({ studentId: uuid, slot: z.enum(['morning', 'afternoon']), ...observation }).strict();
const eventSchema = z.object({ expectedVersion: version, ...observation }).strict();
const correctionSchema = z.object({ attendanceId: uuid, expectedVersion: version, kind,
  reason: boundedText(1000), evidence: boundedText(2000) }).strict();
const closeFollowupSchema = z.object({ expectedVersion: version }).strict();
const listSchema = pagination.extend({ date: calendarDate.optional(), classId: uuid.optional() }).strict();
const summarySchema = z.object({ date: calendarDate, classId: uuid }).strict();
interface AttendanceRow {
  id: string; school_id: string; student_id: string; class_id: string; attendance_date: string; slot: AttendanceView['slot'];
  kind: AttendanceKind; verification: AttendanceView['verification']; version: number; occurred_at: Date; recorded_at: Date;
  source: string; note: string;
}
async function attendanceRow(client: PoolClient, school: string, id: string): Promise<AttendanceRow> {
  const result = await client.query<AttendanceRow>(`SELECT a.*,to_char(attendance_date,'YYYY-MM-DD') AS attendance_date
    FROM core.attendance_records a WHERE school_id=$1 AND id=$2`, [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
async function attendanceView(client: PoolClient, school: string, id: string): Promise<AttendanceView> {
  const a = await attendanceRow(client, school, id);
  const names = await client.query(`SELECT s.name AS student_name,core.attendance_class_name($1,$3) AS class_name,core.matched_leave($1,$3) AS matched_leave_id
    FROM core.students s WHERE s.school_id=$1 AND s.id=$2`, [school, a.student_id, id]);
  if (!names.rows[0]) throw invisible();
  const work = await client.query(`SELECT w.id,w.status,w.next_action,w.version,m.user_id AS owner_id,m.display_name AS owner_name
    FROM core.attendance_work_items w JOIN core.memberships m ON m.school_id=w.school_id AND m.user_id=core.attendance_owner(w.school_id,w.attendance_id)
    WHERE w.school_id=$1 AND w.attendance_id=$2`, [school, id]);
  // 已关闭的草稿留作终态；未关闭的取当前版本
  const followup = await client.query(`SELECT id,status,attendance_version,version FROM core.attendance_followups
    WHERE school_id=$1 AND attendance_id=$2 AND (status IN ('closed','invalidated') OR attendance_version=$3)
    ORDER BY attendance_version DESC LIMIT 1`, [school, id, a.version]);
  const revisions = await client.query(`SELECT * FROM core.attendance_revisions WHERE school_id=$1 AND attendance_id=$2 ORDER BY version DESC LIMIT 51`, [school, id]);
  const history: AttendanceRevision[] = revisions.rows.slice(0, 50).map(r => ({ id: r.id, version: r.version, action: r.action, kind: r.kind,
    occurredAt: r.occurred_at.toISOString(), recordedAt: r.recorded_at.toISOString(), recordedBy: r.recorded_by,
    source: r.source, note: r.note, reason: r.reason, evidence: r.evidence }));
  const w = work.rows[0];
  const f = followup.rows[0];
  return { id, schoolId: school, studentId: a.student_id, studentName: names.rows[0].student_name,
    classId: a.class_id, className: names.rows[0].class_name, attendanceDate: a.attendance_date, slot: a.slot, kind: a.kind,
    verification: a.verification, version: a.version, occurredAt: a.occurred_at.toISOString(), recordedAt: a.recorded_at.toISOString(),
    source: a.source, note: a.note, matchedLeaveId: names.rows[0].matched_leave_id,
    workItem: w ? { id: w.id, status: w.status, ownerId: w.owner_id, ownerName: w.owner_name,
      nextAction: w.next_action === 'verify_observation' ? '请核实观察记录并补充有依据的更正；不推断学生到离校。' : '已完成有依据核实。', version: w.version } : null,
    followup: f ? { id: f.id, status: f.status, attendanceVersion: f.attendance_version, version: f.version } : null,
    history, historyTruncated: revisions.rows.length > 50 };
}
export async function getAttendance(school: string, id: string, identity: Identity): Promise<AttendanceView> {
  uuid.parse(id);
  return schoolTransaction(school, identity, client => attendanceView(client, school, id));
}
export async function listAttendance(school: string, identity: Identity, raw: unknown): Promise<AttendanceList> {
  const paging = listSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    // 传 false 会让条件恒真，只剩 RLS 兜底
    if (paging.classId) await classAccess(client, school, paging.classId, role === 'teacher');
    if (paging.cursor) {
      const cursor = await attendanceRow(client, school, paging.cursor);
      if ((paging.classId && cursor.class_id !== paging.classId) || (paging.date && cursor.attendance_date !== paging.date)) throw invisible();
    }
    const result = await client.query<{ id: string }>(`SELECT id FROM core.attendance_records WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2) AND ($3::date IS NULL OR attendance_date=$3) AND ($4::uuid IS NULL OR class_id=$4)
      ORDER BY id LIMIT $5`, [school, paging.cursor ?? null, paging.date ?? null, paging.classId ?? null, paging.limit + 1]);
    const page = result.rows.slice(0, paging.limit);
    const items: AttendanceView[] = [];
    for (const a of page) items.push(await attendanceView(client, school, a.id));
    return { items, nextCursor: result.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function attendanceSummary(school: string, identity: Identity, raw: unknown): Promise<AttendanceSummary> {
  const input = summarySchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    await classAccess(client, school, input.classId, true);
    const result = await client.query<{ kind: AttendanceKind; count: number; pending: number }>(`SELECT kind,count(*)::int AS count,
      count(*) FILTER (WHERE verification='pending')::int AS pending FROM core.attendance_records
      WHERE school_id=$1 AND class_id=$2 AND attendance_date=$3 GROUP BY kind`, [school, input.classId, input.date]);
    const counts: AttendanceSummary['counts'] = { arrived: 0, departed: 0, absent: 0, late: 0, missing_record: 0 };
    // 没出现的类型补 0
    let total = 0;
    let pending = 0;
    for (const r of result.rows) { counts[r.kind] = r.count; total += r.count; pending += r.pending; }
    return { classId: input.classId, attendanceDate: input.date, timezone: 'Asia/Shanghai', counts, total, pending, calculatedAt: new Date().toISOString() };
  });
}
// 每次改动留一条修订，工作项和草稿跟着动
async function revisionAndWork(client: PoolClient, school: string, identity: Identity, id: string,
  action: AttendanceRevision['action'], requestId: string, reason: string | null = null, evidence: string | null = null): Promise<void> {
  const a = await attendanceRow(client, school, id);
  await client.query(`INSERT INTO core.attendance_revisions(school_id,attendance_id,id,version,action,kind,occurred_at,recorded_at,recorded_by,source,note,reason,evidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [school, id, randomUUID(), a.version, action, a.kind, a.occurred_at, a.recorded_at, identity.userId, a.source, a.note, reason, evidence]);
  await client.query(`UPDATE core.attendance_followups SET status='invalidated',version=version+1
    WHERE school_id=$1 AND attendance_id=$2 AND status='draft'`, [school, id]);
  if (a.verification === 'pending') {
    await client.query(`INSERT INTO core.attendance_work_items(school_id,id,attendance_id,status,owner_id,next_action)
      VALUES ($1,$2,$3,'open',$4,'verify_observation') ON CONFLICT (school_id,attendance_id)
      DO UPDATE SET status='open',owner_id=EXCLUDED.owner_id,next_action='verify_observation',version=core.attendance_work_items.version+1`, [school, randomUUID(), id, identity.userId]);
    await client.query(`INSERT INTO core.attendance_followups(school_id,id,attendance_id,attendance_version,status)
      VALUES ($1,$2,$3,$4,'draft')`, [school, randomUUID(), id, a.version]);
  } else {
    await client.query(`UPDATE core.attendance_work_items SET status='resolved',owner_id=$3,next_action='verification_completed',version=version+1
      WHERE school_id=$1 AND attendance_id=$2`, [school, id, identity.userId]);
  }
  await record(client, school, identity, `attendance.${action}`, id, a.version, requestId);
}
export async function createAttendance(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AttendanceView> {
  const input = createSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const student = await studentAccess(client, school, input.studentId, true);
    const date = localDate(input.occurredAt);
    const result = await idempotent(client, school, identity, 'POST /attendance', key, input, async () => {
      const existing = await client.query(`SELECT 1 FROM core.attendance_records WHERE school_id=$1 AND student_id=$2 AND attendance_date=$3 AND slot=$4`, [school, input.studentId, date, input.slot]);
      if (existing.rowCount) throw conflict();
      const id = randomUUID();
      const inserted = await client.query(`INSERT INTO core.attendance_records(school_id,id,student_id,class_id,attendance_date,slot,kind,verification,occurred_at,source,note)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (school_id,student_id,attendance_date,slot) DO NOTHING`, [school, id, input.studentId, student.class_id, date, input.slot, input.kind,
        input.kind === 'arrived' ? 'verified' : 'pending', input.occurredAt, input.source, input.note]);
      if (!inserted.rowCount) throw conflict();
      await revisionAndWork(client, school, identity, id, 'record', requestId);
      return { id };
    });
    return attendanceView(client, school, result.id!);
  });
}
async function authorizeWrite(client: PoolClient, school: string, a: AttendanceRow): Promise<void> {
  const student = await studentAccess(client, school, a.student_id, true);
  if (student.class_id !== a.class_id) throw invisible();
}
export async function addAttendanceEvent(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AttendanceView> {
  uuid.parse(id);
  const input = eventSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const a = await attendanceRow(client, school, id);
    await authorizeWrite(client, school, a);
    if (localDate(input.occurredAt) !== a.attendance_date) throw invalid();
    await idempotent(client, school, identity, `POST /attendance/${id}/events`, key, input, async () => {
      if (a.version !== input.expectedVersion) throw conflict();
      // 到校后当场记离校可以直接算已核实
      const verified = a.verification === 'verified' && a.kind === 'arrived' && input.kind === 'departed' && new Date(input.occurredAt) > a.occurred_at;
      await client.query(`UPDATE core.attendance_records SET kind=$3,verification=$4,occurred_at=$5,source=$6,note=$7,
        version=version+1,recorded_at=clock_timestamp() WHERE school_id=$1 AND id=$2`, [school, id, input.kind, verified ? 'verified' : 'pending', input.occurredAt, input.source, input.note]);
      await revisionAndWork(client, school, identity, id, 'event', requestId);
      return { id };
    });
    return attendanceView(client, school, id);
  });
}
export async function correctAttendance(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AttendanceView> {
  const input = correctionSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const a = await attendanceRow(client, school, input.attendanceId);
    await authorizeWrite(client, school, a);
    await idempotent(client, school, identity, 'POST /attendance-corrections', key, input, async () => {
      if (a.version !== input.expectedVersion) throw conflict();
      await client.query(`UPDATE core.attendance_records SET kind=$3,verification='verified',version=version+1,recorded_at=clock_timestamp()
        WHERE school_id=$1 AND id=$2`, [school, a.id, input.kind]);
      await revisionAndWork(client, school, identity, a.id, 'correction', requestId, input.reason, input.evidence);
      return { id: a.id };
    });
    return attendanceView(client, school, a.id);
  });
}
export async function closeAttendanceFollowup(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AttendanceView> {
  uuid.parse(id);
  const input = closeFollowupSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const a = await attendanceRow(client, school, id);
    await authorizeWrite(client, school, a);
    await idempotent(client, school, identity, `POST /attendance/${id}/followup-close`, key, input, async () => {
      const followup = await client.query<{ id: string; version: number }>(`SELECT id,version FROM core.attendance_followups
        WHERE school_id=$1 AND attendance_id=$2 AND status='draft' AND attendance_version=$3`, [school, id, a.version]);
      const f = followup.rows[0];
      if (!f || f.version !== input.expectedVersion) throw conflict();
      const updated = await client.query(`UPDATE core.attendance_followups SET status='closed',version=version+1
        WHERE school_id=$1 AND id=$2 AND status='draft' AND version=$3`, [school, f.id, input.expectedVersion]);
      if (!updated.rowCount) throw conflict();
      // 只记审计，没有异步动作
      await client.query(`INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
        VALUES ($1,$2,$3,'attendance.followup_closed',$4,$5,$6)`,
        [school, randomUUID(), identity.userId, id, a.version, requestId]);
      return { id };
    });
    return attendanceView(client, school, id);
  });
}
