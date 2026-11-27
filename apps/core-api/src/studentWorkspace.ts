import type {
  StudentWorkspaceAttendance, StudentWorkspaceAid, StudentWorkspaceGrowth,
  StudentWorkspaceHomework, StudentWorkspaceNotice, StudentWorkspaceView,
} from '../../../packages/contracts/src/index.js';
import { invisible, schoolTransaction, type Identity } from './security.js';

interface RawAttendance {
  id: string; attendance_date: string; slot: StudentWorkspaceAttendance['slot']; kind: string;
  verification: StudentWorkspaceAttendance['verification']; occurred_at: string;
}
interface RawHomework {
  assignment_id: string; title: string; subject: string; due_from: string; due_to: string;
  status: StudentWorkspaceHomework['status']; score: number | null; comment: string | null;
}
interface RawGrowth { id: string; kind: string; title: string; occurred_at: string; summary: string }
interface RawAid { id: string; category: string; summary: string; status: string; created_at: string }
interface RawNotice {
  id: string; title: string; kind: StudentWorkspaceNotice['kind']; due_at: string | null; created_at: string;
}
interface RawStudent {
  id: string; name: string; class_id: string; class_name: string; stage: StudentWorkspaceView['student']['stage'];
  grade: number;
}
interface RawWorkspace {
  student: RawStudent;
  guardians: StudentWorkspaceView['guardians'];
  attendance: RawAttendance[];
  homework: RawHomework[];
  growth: RawGrowth[];
  aid: RawAid[];
  notices: RawNotice[];
  truncated: boolean;
}

function sqlFailure(error: unknown): never {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === '42501') throw invisible();
  throw error;
}

// 只读自己的空间；没绑定或没数据一律 404
export async function studentWorkspace(school: string, identity: Identity): Promise<StudentWorkspaceView> {
  try {
    return await schoolTransaction(school, identity, async (client, capability) => {
      if (capability !== 'student') throw invisible();
      const rows = await client.query<{ view: RawWorkspace | null }>(
        'SELECT core.student_self_workspace($1) AS view', [school]);
      const raw = rows.rows[0]?.view;
      if (!raw) throw invisible();
      return {
        student: { id: raw.student.id, name: raw.student.name, classId: raw.student.class_id,
          className: raw.student.class_name, stage: raw.student.stage, grade: raw.student.grade },
        guardians: raw.guardians,
        attendance: raw.attendance.map(row => ({ id: row.id, attendanceDate: row.attendance_date,
          slot: row.slot, kind: row.kind, verification: row.verification, occurredAt: row.occurred_at })),
        homework: raw.homework.map(row => ({ assignmentId: row.assignment_id, title: row.title,
          subject: row.subject, dueFrom: row.due_from, dueTo: row.due_to, status: row.status,
          score: row.score === null ? null : Number(row.score), comment: row.comment })),
        growth: raw.growth.map(row => ({ id: row.id, kind: row.kind, title: row.title,
          occurredAt: row.occurred_at, summary: row.summary })),
        aid: raw.aid.map(row => ({ id: row.id, category: row.category, summary: row.summary,
          status: row.status, createdAt: row.created_at })),
        notices: raw.notices.map(row => ({ id: row.id, title: row.title, kind: row.kind,
          dueAt: row.due_at, createdAt: row.created_at })),
        truncated: raw.truncated,
      };
    });
  } catch (error) {
    return sqlFailure(error);
  }
}