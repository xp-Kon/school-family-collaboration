import type { PoolClient } from 'pg';
import { growthEntryInputSchema, growthEntryQuerySchema, type GrowthEntryList, type GrowthEntryView } from '../../../packages/contracts/src/index.js';
import { studentAccess } from './d3-common.js';
import { idempotent, record, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface EntryRow {
  id: string; student_id: string; student_name: string; class_id: string; class_name: string;
  kind: GrowthEntryView['kind']; title: string; text: string; occurred_at: Date;
  recorded_by: string; recorded_by_name: string; student_voice_note: string | null;
  version: number; created_at: Date;
}

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);

async function entryRow(client: PoolClient, school: string, id: string): Promise<EntryRow | undefined> {
  const result = await client.query<EntryRow>('SELECT * FROM core.growth_entry_context($1,$2)', [school, id]);
  return result.rows[0];
}

function buildView(school: string, row: EntryRow): GrowthEntryView {
  return {
    id: row.id, schoolId: school, studentId: row.student_id, studentName: row.student_name,
    classId: row.class_id, className: row.class_name, kind: row.kind, title: row.title, text: row.text,
    occurredAt: row.occurred_at.toISOString(), recordedBy: row.recorded_by, recordedByName: row.recorded_by_name,
    studentVoiceNote: row.student_voice_note, version: row.version, createdAt: row.created_at.toISOString(),
  };
}

export async function listGrowthEntries(school: string, identity: Identity, data: unknown): Promise<GrowthEntryList> {
  const query = growthEntryQuerySchema.parse(data);
  return transaction(school, identity, async client => {
    if (query.cursor) await entryRow(client, school, query.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.growth_entries WHERE school_id=$1
      AND ($2::uuid IS NULL OR student_id=$2) AND ($3::uuid IS NULL OR class_id=$3)
      AND ($4::uuid IS NULL OR id>$4::uuid) ORDER BY id LIMIT $5`,
      [school, query.studentId ?? null, query.classId ?? null, query.cursor ?? null, query.limit + 1]);
    const page = rows.rows.slice(0, query.limit);
    const items: GrowthEntryView[] = [];
    for (const item of page) {
      const row = await entryRow(client, school, item.id);
      if (row) items.push(buildView(school, row));
    }
    return { items, nextCursor: rows.rows.length > query.limit ? page[page.length - 1]!.id : null };
  });
}

export async function getGrowthEntry(school: string, id: string, identity: Identity): Promise<GrowthEntryView> {
  uuid.parse(id);
  return transaction(school, identity, async client => {
    const row = await entryRow(client, school, id);
    if (!row) throw invisible();
    return buildView(school, row);
  });
}

export async function createGrowthEntry(school: string, identity: Identity, data: unknown, key: string | undefined,
  requestId: string): Promise<GrowthEntryView> {
  return transaction(school, identity, async (client, role) => {
    const input = growthEntryInputSchema.parse(data);
    const student = await studentAccess(client, school, input.studentId, role === 'teacher');
    if (role === 'guardian' && (input.kind !== 'student_voice' || !input.studentVoiceNote)) throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /growth-entries', key, input, async () => {
      const inserted = await client.query<{ id: string }>(`INSERT INTO core.growth_entries
        (school_id,id,student_id,class_id,kind,title,text,occurred_at,recorded_by,student_voice_note)
        VALUES ($1,gen_random_uuid(),$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [school, input.studentId, student.class_id, input.kind, input.title, input.text,
          input.occurredAt, identity.userId, input.studentVoiceNote ?? null]);
      const id = inserted.rows[0]!.id;
      await record(client, school, identity, 'growth.entry_recorded', id, 1, requestId);
      return { id };
    });
    const row = await entryRow(client, school, result.id!);
    if (!row) throw invisible();
    return buildView(school, row);
  });
}