import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { richTextValue } from '../../../packages/contracts/src/index.js';
import type { NotificationInput, NotificationList, NotificationView, NoticeReviewStatus, Receipt, RecipientPreview, ResponseInput, SchoolContext } from '../../../packages/contracts/src/index.js';
import { ApiFailure, conflict, invalid, invisible, schoolTransaction, uuid, version, type Identity } from './security.js';

const title = z.string().trim().min(1).max(160);
const body = richTextValue(10000);
const dueAt = z.string().datetime({ offset: true }).nullable();
export const notificationSchema = z.object({ title, body, kind: z.enum(['information', 'receipt', 'action']), classId: uuid, dueAt,
  reviewerId: uuid.nullable().optional() }).strict();
export const reviseSchema = z.object({ expectedVersion: version, title, body, dueAt }).strict();
export const expectedSchema = z.object({ expectedVersion: version }).strict();
export const responseSchema = z.object({ expectedVersion: version, contentVersion: version, studentId: uuid,
  type: z.enum(['read', 'received', 'participation']), value: z.enum(['yes', 'no']).optional(),
  channel: z.enum(['online', 'phone', 'paper']), guardianId: uuid.optional() }).strict().superRefine((input, ctx) => {
    if ((input.type === 'participation') !== (input.value !== undefined)) ctx.addIssue({ code: 'custom', message: 'Only participation requires a value' });
  });
export const revokeSchema = z.object({ expectedVersion: version, reason: z.string().trim().min(1).max(500) }).strict();
export const privacySchema = z.object({ type: z.enum(['access', 'correction', 'deletion']), studentId: uuid, details: z.string().trim().min(1).max(2000) }).strict();
const paginationSchema = z.object({ limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)(?![\s\S])/).default('20').transform(Number), cursor: uuid.optional() }).strict();

interface NoticeRow {
  id: string; school_id: string; class_id: string; author_id: string; title: string; body: string;
  kind: NotificationInput['kind']; due_at: Date | null; status: NotificationView['status']; hidden: boolean;
  reviewer_id: string | null; review_status: NoticeReviewStatus; reviewed_by: string | null;
  reviewed_at: Date | null; review_note: string | null;
  version: number; content_version: number; created_at: Date; updated_at: Date;
}
interface NoticeReviewNames {
  reviewer_name: string | null; reviewed_by_name: string | null;
  can_submit_review: boolean; can_decide_review: boolean;
}
interface NoticeViewRow extends NoticeRow, NoticeReviewNames { class_name: string; author_name: string; }
interface ReceiptRow {
  notification_id: string; student_id: string; student_name: string; guardian_id: string; guardian_name: string;
  delivery: Receipt['delivery']; read_at: Date | null; received_at: Date | null;
  participation: 'yes' | 'no' | null; channel: ResponseInput['channel'] | null;
}
const iso = (value: Date | null): string | null => value ? value.toISOString() : null;
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

async function teacherClass(client: PoolClient, school: string, classId: string): Promise<void> {
  const check = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, classId]);
  if (!check.rowCount) throw invisible();
}
async function getNotice(client: PoolClient, school: string, id: string): Promise<NoticeRow> {
  const result = await client.query<NoticeRow>('SELECT * FROM core.notifications WHERE school_id=$1 AND id=$2', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
export async function view(client: PoolClient, school: string, id: string): Promise<NotificationView> {
  const n = await getNotice(client, school, id);
  const names = await client.query<NoticeReviewNames & { class_name: string; author_name: string }>(`SELECT c.name AS class_name,m.display_name AS author_name,
    rv.display_name AS reviewer_name,rvd.display_name AS reviewed_by_name,
    (n.status='draft' AND n.author_id=core.actor() AND n.reviewer_id IS NOT NULL
      AND n.review_status IN ('none','rejected')) AS can_submit_review,
    (n.status='draft' AND n.reviewer_id=core.actor() AND n.review_status='pending') AS can_decide_review
    FROM core.notifications n
    JOIN core.classes c ON c.school_id=n.school_id AND c.id=n.class_id
    JOIN core.memberships m ON m.school_id=n.school_id AND m.user_id=n.author_id
    LEFT JOIN core.memberships rv ON rv.school_id=n.school_id AND rv.user_id=n.reviewer_id
    LEFT JOIN core.memberships rvd ON rvd.school_id=n.school_id AND rvd.user_id=n.reviewed_by
    WHERE n.school_id=$1 AND n.id=$2`, [school, id]);
  if (!names.rows[0]) throw invisible();
  const receipts = await client.query(`SELECT r.student_id,s.name AS student_name,r.guardian_id,m.display_name AS guardian_name,r.delivery,
    rd.created_at AS read_at,rc.created_at AS received_at,p.value AS participation,
    COALESCE(p.channel,rc.channel,rd.channel) AS channel
    FROM core.recipients r
    JOIN core.students s ON s.school_id=r.school_id AND s.id=r.student_id
    JOIN core.memberships m ON m.school_id=r.school_id AND m.user_id=r.guardian_id
    LEFT JOIN core.responses rd ON rd.school_id=r.school_id AND rd.notification_id=r.notification_id AND rd.content_version=r.content_version AND rd.student_id=r.student_id AND rd.guardian_id=r.guardian_id AND rd.type='read'
    LEFT JOIN core.responses rc ON rc.school_id=r.school_id AND rc.notification_id=r.notification_id AND rc.content_version=r.content_version AND rc.student_id=r.student_id AND rc.guardian_id=r.guardian_id AND rc.type='received'
    LEFT JOIN core.responses p ON p.school_id=r.school_id AND p.notification_id=r.notification_id AND p.content_version=r.content_version AND p.student_id=r.student_id AND p.guardian_id=r.guardian_id AND p.type='participation'
    WHERE r.school_id=$1 AND r.notification_id=$2 AND r.content_version=$3 ORDER BY r.student_id,r.guardian_id`, [school, id, n.content_version]);
  const recipients: Receipt[] = receipts.rows.map(r => ({ studentId: r.student_id, studentName: r.student_name,
    guardianId: r.guardian_id, guardianName: r.guardian_name, delivery: r.delivery,
    readAt: iso(r.read_at), receivedAt: iso(r.received_at), participation: r.participation ?? null, channel: r.channel ?? null }));
  const row = names.rows[0];
  return { id: n.id, schoolId: n.school_id, classId: n.class_id, className: row.class_name,
    authorName: row.author_name, title: n.title, body: n.body, kind: n.kind, dueAt: iso(n.due_at),
    status: n.status, hidden: n.hidden, reviewerId: n.reviewer_id ?? null, reviewerName: row.reviewer_name ?? null,
    reviewStatus: n.review_status, reviewNote: n.review_note ?? null, reviewedByName: row.reviewed_by_name ?? null,
    reviewedAt: iso(n.reviewed_at), canSubmitReview: row.can_submit_review === true,
    canDecideReview: row.can_decide_review === true,
    version: n.version, contentVersion: n.content_version, createdAt: n.created_at.toISOString(),
    updatedAt: n.updated_at.toISOString(), recipients };
}
// 一页两次查询；批量里缺任何一条就整页不可见
async function pageViews(client: PoolClient, school: string, ids: string[]): Promise<NotificationView[]> {
  const result = await client.query<NoticeViewRow>(`SELECT n.*,c.name AS class_name,m.display_name AS author_name,
    rv.display_name AS reviewer_name,rvd.display_name AS reviewed_by_name,
    (n.status='draft' AND n.author_id=core.actor() AND n.reviewer_id IS NOT NULL
      AND n.review_status IN ('none','rejected')) AS can_submit_review,
    (n.status='draft' AND n.reviewer_id=core.actor() AND n.review_status='pending') AS can_decide_review
    FROM core.notifications n
    JOIN core.classes c ON c.school_id=n.school_id AND c.id=n.class_id
    JOIN core.memberships m ON m.school_id=n.school_id AND m.user_id=n.author_id
    LEFT JOIN core.memberships rv ON rv.school_id=n.school_id AND rv.user_id=n.reviewer_id
    LEFT JOIN core.memberships rvd ON rvd.school_id=n.school_id AND rvd.user_id=n.reviewed_by
    WHERE n.school_id=$1 AND n.id=ANY($2::uuid[])`, [school, ids]);
  const notices = new Map(result.rows.map(n => [n.id, n]));
  if (notices.size !== ids.length) throw invisible();
  const receipts = await client.query<ReceiptRow>(`SELECT r.notification_id,r.student_id,s.name AS student_name,r.guardian_id,m.display_name AS guardian_name,r.delivery,
    rd.created_at AS read_at,rc.created_at AS received_at,p.value AS participation,
    COALESCE(p.channel,rc.channel,rd.channel) AS channel
    FROM core.recipients r
    JOIN unnest($2::uuid[],$3::int[]) AS page(notification_id,content_version)
      ON page.notification_id=r.notification_id AND page.content_version=r.content_version
    JOIN core.students s ON s.school_id=r.school_id AND s.id=r.student_id
    JOIN core.memberships m ON m.school_id=r.school_id AND m.user_id=r.guardian_id
    LEFT JOIN core.responses rd ON rd.school_id=r.school_id AND rd.notification_id=r.notification_id AND rd.content_version=r.content_version AND rd.student_id=r.student_id AND rd.guardian_id=r.guardian_id AND rd.type='read'
    LEFT JOIN core.responses rc ON rc.school_id=r.school_id AND rc.notification_id=r.notification_id AND rc.content_version=r.content_version AND rc.student_id=r.student_id AND rc.guardian_id=r.guardian_id AND rc.type='received'
    LEFT JOIN core.responses p ON p.school_id=r.school_id AND p.notification_id=r.notification_id AND p.content_version=r.content_version AND p.student_id=r.student_id AND p.guardian_id=r.guardian_id AND p.type='participation'
    WHERE r.school_id=$1 ORDER BY r.notification_id,r.student_id,r.guardian_id`, [school, ids, ids.map(id => notices.get(id)!.content_version)]);
  const grouped = new Map<string, Receipt[]>();
  for (const r of receipts.rows) {
    const receipt: Receipt = { studentId: r.student_id, studentName: r.student_name, guardianId: r.guardian_id,
      guardianName: r.guardian_name, delivery: r.delivery, readAt: iso(r.read_at), receivedAt: iso(r.received_at),
      participation: r.participation ?? null, channel: r.channel ?? null };
    const list = grouped.get(r.notification_id);
    if (list) list.push(receipt); else grouped.set(r.notification_id, [receipt]);
  }
  return ids.map(id => {
    const n = notices.get(id)!;
    return { id: n.id, schoolId: n.school_id, classId: n.class_id, className: n.class_name,
      authorName: n.author_name, title: n.title, body: n.body, kind: n.kind, dueAt: iso(n.due_at),
      status: n.status, hidden: n.hidden, reviewerId: n.reviewer_id ?? null, reviewerName: n.reviewer_name ?? null,
      reviewStatus: n.review_status, reviewNote: n.review_note ?? null, reviewedByName: n.reviewed_by_name ?? null,
      reviewedAt: iso(n.reviewed_at), canSubmitReview: n.can_submit_review === true,
      canDecideReview: n.can_decide_review === true,
      version: n.version, contentVersion: n.content_version, createdAt: n.created_at.toISOString(),
      updatedAt: n.updated_at.toISOString(), recipients: grouped.get(id) ?? [] };
  });
}

export function requireIdempotencyKey(key: string | undefined): void {
  if (!z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).safeParse(key).success) throw invalid();
}

// 幂等记录只存 id，不存带正文的旧视图
export async function idempotent<T extends { id?: string; ok?: true; status?: 'received' }>(client: PoolClient, school: string, identity: Identity,
  action: string, key: string | undefined, input: unknown, effect: () => Promise<T>): Promise<T> {
  const parsedKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).safeParse(key);
  if (!parsedKey.success) throw invalid();
  const hash = createHash('sha256').update(canonical(input)).digest('hex');
  const previous = await client.query<{ body_hash: string; result: T }>('SELECT body_hash,result FROM core.idempotency_keys WHERE school_id=$1 AND actor_id=$2 AND action=$3 AND key=$4', [school, identity.userId, action, parsedKey.data]);
  if (previous.rows[0]) {
    if (previous.rows[0].body_hash !== hash) throw conflict();
    return previous.rows[0].result;
  }
  const result = await effect();
  await client.query('INSERT INTO core.idempotency_keys(school_id,actor_id,action,key,body_hash,result) VALUES ($1,$2,$3,$4,$5,$6)', [school, identity.userId, action, parsedKey.data, hash, JSON.stringify(result)]);
  return result;
}
export async function record(client: PoolClient, school: string, identity: Identity, action: string, id: string, businessVersion: number, requestId: string, payload: Record<string, string | number> = {}): Promise<void> {
  await client.query('INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id) VALUES ($1,$2,$3,$4,$5,$6,$7)', [school, randomUUID(), identity.userId, action, id, businessVersion, requestId]);
  await client.query('INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload) VALUES ($1,$2,$3,$4,$5,$6,$7)', [school, randomUUID(), identity.userId, action, id, businessVersion, JSON.stringify(payload)]);
}
async function snapshot(client: PoolClient, school: string, id: string): Promise<void> {
  await client.query(`INSERT INTO core.notification_versions(school_id,notification_id,content_version,title,body,due_at)
    SELECT school_id,id,content_version,title,body,due_at FROM core.notifications WHERE school_id=$1 AND id=$2`, [school, id]);
  await client.query(`INSERT INTO core.recipients(school_id,notification_id,content_version,student_id,guardian_id)
    SELECT n.school_id,n.id,n.content_version,s.id,l.guardian_id FROM core.notifications n
    JOIN core.students s ON s.school_id=n.school_id AND s.class_id=n.class_id
    JOIN core.guardian_links l ON l.school_id=s.school_id AND l.student_id=s.id
    WHERE n.school_id=$1 AND n.id=$2 AND s.active AND core.linked(n.school_id,s.id,l.guardian_id)`, [school, id]);
}

export async function schoolContext(school: string, identity: Identity): Promise<SchoolContext> {
  const contextLimit = 1000;
  return schoolTransaction(school, identity, async client => {
    const classes = await client.query<{ id: string; name: string; stage: string; grade: number }>('SELECT id,name,stage,grade FROM core.classes WHERE school_id=$1 ORDER BY id LIMIT 1000', [school]);
    const students = await client.query(`SELECT s.id,s.name,s.class_id,c.name AS class_name FROM core.students s
      JOIN core.classes c ON c.school_id=s.school_id AND c.id=s.class_id WHERE s.school_id=$1 AND s.active ORDER BY s.id LIMIT 1001`, [school]);
    const relationships = await client.query(`SELECT l.id,m.display_name AS guardian_name,l.student_id,s.name AS student_name,l.version,
      core.linked(l.school_id,l.student_id,l.guardian_id) AS active FROM core.guardian_links l
      JOIN core.students s ON s.school_id=l.school_id AND s.id=l.student_id
      JOIN core.memberships m ON m.school_id=l.school_id AND m.user_id=l.guardian_id
      WHERE l.school_id=$1 ORDER BY l.id LIMIT 1001`, [school]);
    return { classes: classes.rows.map(c => ({ id: c.id, name: c.name, stage: c.stage as 'primary' | 'junior' | 'senior', grade: c.grade })),
      students: students.rows.slice(0, contextLimit).map(s => ({ id: s.id, name: s.name, classId: s.class_id, className: s.class_name })),
      relationships: relationships.rows.slice(0, contextLimit).map(l => ({ id: l.id, guardianName: l.guardian_name, studentId: l.student_id, studentName: l.student_name, version: l.version, active: l.active })),
      truncated: { students: students.rows.length > contextLimit, relationships: relationships.rows.length > contextLimit } };
  });
}
export async function listNotifications(school: string, identity: Identity, query: unknown): Promise<NotificationList> {
  const paging = paginationSchema.parse(query);
  return schoolTransaction(school, identity, async client => {
    if (paging.cursor) {
      const cursor = await client.query('SELECT id FROM core.notifications WHERE school_id=$1 AND id=$2', [school, paging.cursor]);
      if (!cursor.rowCount) throw invisible();
    }
    const result = await client.query<{ id: string }>('SELECT id FROM core.notifications WHERE school_id=$1 AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3', [school, paging.cursor ?? null, paging.limit + 1]);
    const page = result.rows.slice(0, paging.limit);
    const items = page.length ? await pageViews(client, school, page.map(n => n.id)) : [];
    return { items, nextCursor: result.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getNotification(school: string, id: string, identity: Identity): Promise<NotificationView> {
  uuid.parse(id);
  return schoolTransaction(school, identity, client => view(client, school, id));
}
export async function previewRecipients(school: string, id: string, identity: Identity): Promise<RecipientPreview> {
  uuid.parse(id);
  return schoolTransaction(school, identity, async (client, role) => {
    const n = await getNotice(client, school, id);
    if (role !== 'teacher') throw invisible();
    await teacherClass(client, school, n.class_id);
    const result = await client.query(`SELECT count(DISTINCT s.id)::int AS students,count(l.id)::int AS recipients
      FROM core.students s LEFT JOIN core.guardian_links l ON l.school_id=s.school_id AND l.student_id=s.id AND core.linked(l.school_id,l.student_id,l.guardian_id)
      WHERE s.school_id=$1 AND s.class_id=$2 AND s.active`, [school, n.class_id]);
    return { students: result.rows[0].students, recipients: result.rows[0].recipients, simulatedMessages: result.rows[0].recipients };
  });
}
export async function createNotification(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<NotificationView> {
  const input = notificationSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    await teacherClass(client, school, input.classId);
    if (input.reviewerId) {
      if (input.reviewerId === identity.userId) throw invalid();
      const reviewer = await client.query<{ eligible: boolean }>('SELECT core.notice_reviewer_eligible($1,$2,$3) AS eligible',
        [school, input.reviewerId, input.classId]);
      if (reviewer.rows[0]?.eligible !== true) throw invalid();
    }
    const result = await idempotent(client, school, identity, 'POST /notifications', key, input, async () => {
      const id = randomUUID();
      await client.query('INSERT INTO core.notifications(school_id,id,class_id,author_id,title,body,kind,due_at,reviewer_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [school, id, input.classId, identity.userId, input.title, input.body, input.kind, input.dueAt, input.reviewerId ?? null]);
      await record(client, school, identity, 'notification.created', id, 1, requestId);
      return { id };
    });
    return view(client, school, result.id!);
  });
}
export async function transitionNotification(school: string, id: string, identity: Identity, action: 'publish' | 'revise' | 'withdraw', raw: unknown, key: string | undefined, requestId: string): Promise<NotificationView> {
  uuid.parse(id);
  const input = action === 'revise' ? reviseSchema.parse(raw) : expectedSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    const n = await getNotice(client, school, id);
    if (role !== 'teacher') throw invisible();
    await teacherClass(client, school, n.class_id);
    await idempotent(client, school, identity, `POST /notifications/${id}/${action}`, key, input, async () => {
      if (n.version !== input.expectedVersion || (action === 'publish' && n.status !== 'draft')
        || (action !== 'publish' && n.status !== 'published')
        || (action === 'publish' && n.reviewer_id !== null && n.review_status !== 'approved')) throw conflict();
      const contentVersion = n.content_version + (action === 'withdraw' ? 0 : 1);
      if (action === 'revise') {
        const revision = reviseSchema.parse(input);
        await client.query(`UPDATE core.notifications SET title=$3,body=$4,due_at=$5,version=version+1,content_version=content_version+1,updated_at=clock_timestamp()
          WHERE school_id=$1 AND id=$2`, [school, id, revision.title, revision.body, revision.dueAt]);
        await client.query('SELECT core.suppress_notification_queued($1,$2,$3)', [school, id, contentVersion]);
      } else if (action === 'publish') {
        await client.query("UPDATE core.notifications SET status='published',version=version+1,content_version=content_version+1,updated_at=clock_timestamp() WHERE school_id=$1 AND id=$2", [school, id]);
      } else {
        await client.query("UPDATE core.notifications SET status='withdrawn',version=version+1,updated_at=clock_timestamp() WHERE school_id=$1 AND id=$2", [school, id]);
        await client.query('SELECT core.suppress_notification_queued($1,$2,NULL)', [school, id]);
      }
      if (action !== 'withdraw') await snapshot(client, school, id);
      const event = action === 'publish' ? 'notification.published' : action === 'revise' ? 'notification.revised' : 'notification.withdrawn';
      await record(client, school, identity, event, id, n.version + 1, requestId, { contentVersion });
      return { id };
    });
    return view(client, school, id);
  });
}

async function responseEligibility(client: PoolClient, school: string, n: NoticeRow, identity: Identity, role: 'teacher' | 'guardian', input: ResponseInput): Promise<string> {
  if (role === 'guardian' && input.guardianId !== undefined && input.guardianId !== identity.userId) throw invisible();
  if (role === 'guardian' && input.channel !== 'online') throw new ApiFailure('ROLE_CHANNEL_REJECTED', '监护人仅可在线提交本人回应；电话或纸质回应请联系任教教师代录', 403);
  if (role === 'teacher' && input.channel === 'online') throw new ApiFailure('ROLE_CHANNEL_REJECTED', '教师仅可代录电话或纸质回应，不能代替监护人在线提交', 403);
  if (role === 'teacher' && !input.guardianId) throw invalid();
  if (role === 'teacher') await teacherClass(client, school, n.class_id);
  const guardian = role === 'guardian' ? identity.userId : input.guardianId!;
  const eligible = await client.query(`SELECT 1 FROM core.recipients r JOIN core.students s ON s.school_id=r.school_id AND s.id=r.student_id
    WHERE r.school_id=$1 AND r.notification_id=$2 AND r.content_version=$3 AND r.student_id=$4 AND r.guardian_id=$5
    AND s.class_id=$6 AND core.linked(r.school_id,r.student_id,r.guardian_id)`, [school, n.id, n.content_version, input.studentId, guardian, n.class_id]);
  if (!eligible.rowCount) throw invisible();
  return guardian;
}
export async function respond(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<NotificationView> {
  uuid.parse(id);
  const input = responseSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role: 'teacher' | 'guardian') => {
    const n = await getNotice(client, school, id);
    const guardian = await responseEligibility(client, school, n, identity, role, input);
    if (n.status !== 'published' || n.content_version !== input.contentVersion) throw conflict();
    if ((input.type === 'received' && n.kind === 'information') || (input.type === 'participation' && n.kind !== 'action')) throw invalid();
    await idempotent(client, school, identity, `POST /notifications/${id}/responses`, key, input, async () => {
      if (n.version !== input.expectedVersion) throw conflict();
      const existing = await client.query('SELECT value,channel FROM core.responses WHERE school_id=$1 AND notification_id=$2 AND content_version=$3 AND student_id=$4 AND guardian_id=$5 AND type=$6', [school, id, input.contentVersion, input.studentId, guardian, input.type]);
      if (existing.rows[0]) {
        if (existing.rows[0].value !== (input.value ?? null) || existing.rows[0].channel !== input.channel) throw conflict();
      } else {
        if (input.type === 'participation') {
          // 只把布尔值带过 RLS 边界
          const dispute = await client.query<{ conflicts: boolean }>('SELECT core.participation_conflicts($1,$2,$3,$4,$5,$6) AS conflicts', [school, id, input.contentVersion, input.studentId, guardian, input.value]);
          if (dispute.rows[0]!.conflicts) throw new ApiFailure('PARTICIPATION_DISPUTE', '存在监护授权分歧，请联系任教教师人工复核；相反意见未被自动记为有效参加授权', 409);
        }
        await client.query('INSERT INTO core.responses(school_id,notification_id,content_version,student_id,guardian_id,type,value,channel,recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [school, id, input.contentVersion, input.studentId, guardian, input.type, input.value ?? null, input.channel, identity.userId]);
        await record(client, school, identity, `notification.response.${input.type}`, id, n.version, requestId, { contentVersion: input.contentVersion, studentId: input.studentId, guardianId: guardian });
      }
      return { id };
    });
    return view(client, school, id);
  });
}
export async function revokeRelationship(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<{ ok: true }> {
  uuid.parse(id);
  const input = revokeSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const link = await client.query('SELECT l.version,l.active,l.verified,s.class_id FROM core.guardian_links l JOIN core.students s ON s.school_id=l.school_id AND s.id=l.student_id WHERE l.school_id=$1 AND l.id=$2', [school, id]);
    if (!link.rows[0]) throw invisible();
    await teacherClass(client, school, link.rows[0].class_id);
    return idempotent(client, school, identity, `POST /relationships/${id}/revoke`, key, input, async () => {
      if (link.rows[0].version !== input.expectedVersion || !link.rows[0].active || !link.rows[0].verified) throw conflict();
      await client.query('UPDATE core.guardian_links SET active=false,revoked_at=clock_timestamp(),version=version+1 WHERE school_id=$1 AND id=$2', [school, id]);
      await record(client, school, identity, 'relationship.revoked', id, input.expectedVersion + 1, requestId);
      return { ok: true };
    });
  });
}
export async function requestPrivacy(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<{ id: string; status: 'received' }> {
  const input = privacySchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const eligible = await client.query('SELECT 1 WHERE core.linked($1,$2,$3)', [school, input.studentId, identity.userId]);
    if (!eligible.rowCount) throw invisible();
    return idempotent(client, school, identity, 'POST /privacy-requests', key, input, async () => {
      const id = randomUUID();
      await client.query('INSERT INTO core.privacy_requests(school_id,id,actor_id,student_id,type,details) VALUES ($1,$2,$3,$4,$5,$6)', [school, id, identity.userId, input.studentId, input.type, input.details]);
      await record(client, school, identity, 'privacy.received', id, 1, requestId);
      return { id, status: 'received' };
    });
  });
}
