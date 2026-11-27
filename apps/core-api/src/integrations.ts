import type { PoolClient } from 'pg';
import type { Capability } from '../../../packages/contracts/src/index.js';
import {
  integrationAdapterVersions, integrationBoundary, integrationLmsFeedQuerySchema, integrationPolicy,
  integrationSisRosterQuerySchema,
  type IntegrationStatus, type LmsAssignment, type LmsAssignmentFeed, type SisRoster, type SisRosterStudent,
} from '../../../packages/contracts/src/integrations.js';
import { invisible, schoolTransaction, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: Capability) => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}

async function classAccess(client: PoolClient, school: string, classId: string, capability: Capability): Promise<void> {
  if (capability !== 'teacher') throw invisible();
  const check = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, classId]);
  if (!check.rowCount) throw invisible();
}

async function className(client: PoolClient, school: string, classId: string): Promise<string> {
  const result = await client.query<{ name: string }>('SELECT name FROM core.classes WHERE school_id=$1 AND id=$2',
    [school, classId]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0].name;
}

export async function getIntegrationStatus(school: string, identity: Identity): Promise<IntegrationStatus> {
  return withTenant(school, identity, async () => ({
    policy: integrationPolicy,
    available: { sis: true, lms: true },
    boundary: [...integrationBoundary],
  }));
}

export async function listSisRoster(school: string, identity: Identity, raw: unknown): Promise<SisRoster> {
  const query = integrationSisRosterQuerySchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    await classAccess(client, school, query.classId, capability);
    const name = await className(client, school, query.classId);
    const result = await client.query<{ id: string; name: string; active: boolean }>(
      `SELECT id,name,active FROM core.students
       WHERE school_id=$1 AND class_id=$2 ORDER BY name,id`, [school, query.classId]);
    const students: SisRosterStudent[] = result.rows.map(row => ({
      studentId: row.id, name: row.name, active: row.active,
    }));
    return {
      adapterVersion: integrationAdapterVersions.sis,
      schoolId: school,
      classId: query.classId,
      className: name,
      generatedAt: new Date().toISOString(),
      students,
    };
  });
}

interface AssignmentRow {
  id: string; class_id: string; subject: string; title: string;
  status: 'published' | 'withdrawn'; due_from: string; due_to: string;
  minutes_min: number; minutes_max: number;
}

export async function listLmsAssignments(school: string, identity: Identity, raw: unknown): Promise<LmsAssignmentFeed> {
  const query = integrationLmsFeedQuerySchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    await classAccess(client, school, query.classId, capability);
    const result = await client.query<AssignmentRow>(
      `SELECT id,class_id,subject,title,status,due_from::text AS due_from,due_to::text AS due_to,
         minutes_min,minutes_max
       FROM core.homework_assignments
       WHERE school_id=$1 AND class_id=$2 AND status='published'
         AND due_to>=$3::date AND due_from<=$4::date
       ORDER BY due_from,id`, [school, query.classId, query.from, query.to]);
    const assignments: LmsAssignment[] = result.rows.map(row => ({
      assignmentId: row.id, classId: row.class_id, subject: row.subject, title: row.title,
      status: row.status, dueFrom: row.due_from, dueTo: row.due_to,
      minutesMin: row.minutes_min, minutesMax: row.minutes_max,
    }));
    return {
      adapterVersion: integrationAdapterVersions.lms,
      schoolId: school,
      classId: query.classId,
      from: query.from,
      to: query.to,
      generatedAt: new Date().toISOString(),
      assignments,
    };
  });
}