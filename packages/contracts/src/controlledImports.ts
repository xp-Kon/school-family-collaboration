import { z } from 'zod';

// 名单分两步导入：先分析拿哈希，再带同一哈希提交，内容变了必须重新分析
export type ImportJobStatus = 'applied' | 'failed';

export interface ImportRowIssue {
  index: number;
  reason: string;
}

export interface ImportAnalysis {
  previewHash: string;
  willCreate: number;
  skipped: ImportRowIssue[];
  errors: ImportRowIssue[];
}

export interface ImportJobView {
  id: string;
  schoolId: string;
  classId: string;
  rowCount: number;
  createdCount: number;
  skippedCount: number;
  previewHash: string;
  status: ImportJobStatus;
  createdBy: string;
  createdAt: string;
  version: number;
}

export interface ImportJobList {
  items: ImportJobView[];
  nextCursor: string | null;
}

export const importPolicy = {
  version: 'synthetic-controlled-imports-v1',
  synthetic: true,
  maxRows: 200,
  maxNameLength: 100,
  // 哈希只覆盖规整后的姓名与目标班级，同样输入得到同样结果
  hashScope: 'sha256(canonical {classId, names[trimmed]})',
} as const;

const importNameSchema = z.string().min(1).max(importPolicy.maxNameLength)
  .refine(value => !value.includes('\u0000'), { message: '姓名包含非法字符' });
export const importRowSchema = z.object({ name: importNameSchema }).strict();
export const importRowsSchema = z.array(importRowSchema).min(1).max(importPolicy.maxRows);
export const importAnalyzeSchema = z.object({ classId: z.string().uuid(), rows: importRowsSchema }).strict();
export const importCommitSchema = z.object({
  classId: z.string().uuid(),
  rows: importRowsSchema,
  previewHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

/** 姓名先去空格，再按首次出现去重；空行记错误，重名记跳过，便于逐条核对 */
export const importSkipReason = '同一批次存在同名行，保留首条';
export const importEmptyReason = '姓名去除空格后不能为空';

export const importEvents = ['import.applied'] as const;

export const controlledImportsApi = {
  analyze: 'POST /v1/schools/:schoolId/import-jobs/analyze',
  commit: 'POST /v1/schools/:schoolId/import-jobs',
  list: 'GET /v1/schools/:schoolId/import-jobs',
} as const;