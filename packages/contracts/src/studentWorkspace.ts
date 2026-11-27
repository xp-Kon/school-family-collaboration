export interface StudentWorkspaceAttendance {
  id: string;
  attendanceDate: string;
  slot: 'morning' | 'afternoon';
  kind: string;
  verification: 'pending' | 'verified';
  occurredAt: string;
}

export interface StudentWorkspaceHomework {
  assignmentId: string;
  title: string;
  subject: string;
  dueFrom: string;
  dueTo: string;
  status: 'published' | 'withdrawn';
  score: number | null;
  comment: string | null;
}

export interface StudentWorkspaceGrowth {
  id: string;
  kind: string;
  title: string;
  occurredAt: string;
  summary: string;
}

export interface StudentWorkspaceAid {
  id: string;
  category: string;
  summary: string;
  status: string;
  createdAt: string;
}

export interface StudentWorkspaceNotice {
  id: string;
  title: string;
  kind: 'information' | 'receipt' | 'action';
  dueAt: string | null;
  createdAt: string;
}

export interface StudentWorkspaceView {
  student: { id: string; name: string; classId: string; className: string; stage: string; grade: number };
  guardians: { displayName: string; verified: boolean; active: boolean }[];
  attendance: StudentWorkspaceAttendance[];
  homework: StudentWorkspaceHomework[];
  growth: StudentWorkspaceGrowth[];
  aid: StudentWorkspaceAid[];
  notices: StudentWorkspaceNotice[];
  truncated: boolean;
}

export const studentWorkspacePolicy = {
  version: 'synthetic-student-workspace-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxItemsPerSection: 20,
  notice: '只读展示本人学籍、本人考勤、本班已发布作业与本人成绩、本人成长记录、本人资助申请与本班已发布通知；不显示同学、其他家庭或未核验关系。',
} as const;

export const studentWorkspaceApi = {
  view: 'GET /v1/schools/:schoolId/student-self/workspace',
} as const;