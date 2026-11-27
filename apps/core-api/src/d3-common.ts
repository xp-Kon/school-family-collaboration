import type { PoolClient } from 'pg';
import { z } from 'zod';
import { invisible, uuid } from './security.js';

export const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
export const timestamp = z.string().datetime({ offset: true }).refine(value =>
  Number.isFinite(Date.parse(value)) && calendarDate.safeParse(value.slice(0, 10)).success && calendarDate.safeParse(localDate(value)).success);
export const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));
export const pagination = z.object({
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)(?![\s\S])/).default('20').transform(Number),
  cursor: uuid.optional(),
}).strict();
export const iso = (date: Date | null): string | null => date?.toISOString() ?? null;
export const localDate = (value: string | Date): string => new Date(new Date(value).getTime() + 8 * 3600000).toISOString().slice(0, 10);

export async function studentAccess(client: PoolClient, school: string, student: string, teacher: boolean): Promise<{ class_id: string }> {
  const result = await client.query<{ class_id: string }>(`SELECT class_id FROM core.students
    WHERE school_id=$1 AND id=$2 AND active AND CASE WHEN $3::boolean THEN core.teaches(school_id,class_id)
    ELSE core.linked(school_id,id,core.actor()) END`, [school, student, teacher]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
export async function classAccess(client: PoolClient, school: string, classId: string, teacher: boolean): Promise<void> {
  const result = await client.query(`SELECT 1 FROM core.classes WHERE school_id=$1 AND id=$2
    AND (NOT $3::boolean OR core.teaches(school_id,id))`, [school, classId, teacher]);
  if (!result.rowCount) throw invisible();
}
