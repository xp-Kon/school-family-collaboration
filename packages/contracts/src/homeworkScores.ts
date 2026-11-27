import { z } from 'zod';

export interface HomeworkScoreRow {
  studentId: string;
  studentName: string;
  score: number;
  comment: string | null;
  version: number;
  updatedAt: string;
}

export interface HomeworkScoreList {
  assignmentId: string;
  items: HomeworkScoreRow[];
}

export interface HomeworkScorePreviewRow {
  line: number;
  studentId: string;
  studentName: string;
  score: number;
  comment: string | null;
}

export interface HomeworkScorePreviewError {
  line: number;
  message: string;
}

export interface HomeworkScorePreview {
  hash: string;
  rows: HomeworkScorePreviewRow[];
  errors: HomeworkScorePreviewError[];
  ready: boolean;
}

export const homeworkScorePreviewSchema = z.object({
  text: z.string().min(1).max(20000),
}).strict();

export const homeworkScoreImportSchema = z.object({
  text: z.string().min(1).max(20000),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export const homeworkScorePolicy = {
  version: 'synthetic-homework-scores-v1',
  synthetic: true,
  maxLines: 200,
  minScore: 0,
  maxScore: 100,
  commentMaxLength: 500,
  format: '学生姓名,分数[,评语]',
  notice: '成绩按作业与学生逐条记录；导入先预览、后确认，全部有效才写入。监护人与本班教师可读，导入事件只保留计数，不写学生姓名或分数。',
} as const;

export const homeworkScoreEvents = ['homework.scores_imported'] as const;

export const homeworkScoresApi = {
  preview: 'POST /v1/schools/:schoolId/homework-assignments/:id/scores/preview',
  import: 'POST /v1/schools/:schoolId/homework-assignments/:id/scores/import',
  list: 'GET /v1/schools/:schoolId/homework-assignments/:id/scores',
} as const;