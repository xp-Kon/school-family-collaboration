import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import type { ContentReportList, ContentReportStatus, ContentReportView } from '../../../packages/contracts/src/index.js';
import {
  contentReportAppealSchema, contentReportDismissSchema, contentReportInputSchema, contentReportResolveSchema, contentReportUpholdSchema,
} from '../../../packages/contracts/src/index.js';
import { iso, pagination } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { authenticate, conflict, invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface ReportRow {
  id: string; notice_id: string; reporter_id: string; reporter_name: string | null; reason: string;
  status: ContentReportStatus; handled_by_name: string | null; handled_at: Date | null;
  handle_note: string | null; uphold_note: string | null; appeal_note: string | null;
  appealed_at: Date | null; created_at: Date; version: number;
}

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}

async function reportRow(client: PoolClient, school: string, id: string): Promise<ReportRow | undefined> {
  const result = await client.query<ReportRow>('SELECT * FROM core.content_report_context($1,$2)', [school, id]);
  return result.rows[0];
}

function buildView(school: string, row: ReportRow, role: 'teacher' | 'guardian', actorId: string): ContentReportView {
  return {
    id: row.id, schoolId: school, noticeId: row.notice_id, reporterId: row.reporter_id,
    reporterName: row.reporter_name, reason: row.reason, status: row.status,
    handledByName: row.handled_by_name, handledAt: iso(row.handled_at), handleNote: row.handle_note,
    upholdNote: row.uphold_note, appealNote: row.appeal_note, appealedAt: iso(row.appealed_at),
    createdAt: row.created_at.toISOString(), version: row.version,
    canHandle: role === 'teacher' && row.status === 'pending',
    canAppeal: row.reporter_id === actorId && row.status === 'upheld',
    canResolve: role === 'teacher' && row.status === 'appealed',
  };
}

export async function createReport(school: string, noticeId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ContentReportView> {
  uuid.parse(noticeId);
  const input = contentReportInputSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    const visible = await client.query('SELECT 1 WHERE core.visible_notice($1,$2)', [school, noticeId]);
    if (!visible.rowCount) throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /notifications/${noticeId}/report`, key, input, async () => {
      const id = randomUUID();
      try {
        await client.query('INSERT INTO core.content_reports(school_id,id,notice_id,reporter_id,reason) VALUES ($1,$2,$3,$4,$5)',
          [school, id, noticeId, identity.userId, input.reason]);
      } catch (error) {
        if (typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505') throw conflict();
        throw error;
      }
      await client.query(`INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
        VALUES ($1,$2,$3,'content.reported',$4,$5,$6)`, [school, randomUUID(), identity.userId, id, 1, requestId]);
      await client.query(`INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
        VALUES ($1,$2,$3,'content.reported',$4,$5,$6::jsonb)`,
        [school, randomUUID(), identity.userId, id, 1, JSON.stringify({ noticeId })]);
      return { id };
    });
    const row = await reportRow(client, school, result.id!);
    if (!row) throw invisible();
    return buildView(school, row, role, identity.userId);
  });
}

export async function listReports(school: string, identity: Identity, raw: unknown): Promise<ContentReportList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (paging.cursor) {
      const cursor = await client.query('SELECT id FROM core.content_reports WHERE school_id=$1 AND id=$2', [school, paging.cursor]);
      if (!cursor.rowCount) throw invisible();
    }
    const ids = await client.query<{ id: string }>('SELECT id FROM core.content_reports WHERE school_id=$1 AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3',
      [school, paging.cursor ?? null, paging.limit + 1]);
    const page = ids.rows.slice(0, paging.limit);
    const items: ContentReportView[] = [];
    for (const { id } of page) {
      const row = await reportRow(client, school, id);
      if (row) items.push(buildView(school, row, role, identity.userId));
    }
    return { items, nextCursor: ids.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}

export async function getReport(school: string, reportId: string, identity: Identity): Promise<ContentReportView> {
  uuid.parse(reportId);
  return transaction(school, identity, async (client, role) => {
    const row = await reportRow(client, school, reportId);
    if (!row) throw invisible();
    return buildView(school, row, role, identity.userId);
  });
}

type DispositionOp = 'uphold' | 'dismiss' | 'appeal';

// 处置状态只走这一个命令；业务备注不进事件
async function commandReport(school: string, reportId: string, identity: Identity, op: DispositionOp,
  action: string, expected: number, note: string, body: unknown, key: string | undefined, requestId: string,
  allowedStatus: ContentReportStatus): Promise<ContentReportView> {
  return transaction(school, identity, async (client, role) => {
    if (op !== 'appeal' && role !== 'teacher') throw invisible();
    const row = await reportRow(client, school, reportId);
    if (!row) throw invisible();
    if (op === 'appeal' && row.reporter_id !== identity.userId) throw invisible();
    if (row.status !== allowedStatus) throw conflict();
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, action, key, body,
      async () => {
        await client.query('SELECT core.content_report_command($1,$2,$3,$4,$5::jsonb,$6)',
          [school, reportId, op, version.parse(expected), JSON.stringify({ note }), requestId]);
        return { id: reportId };
      });
    const after = await reportRow(client, school, reportId);
    if (!after) throw invisible();
    return buildView(school, after, role, identity.userId);
  });
}

export async function dismissReport(school: string, reportId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ContentReportView> {
  uuid.parse(reportId);
  const input = contentReportDismissSchema.parse(raw);
  return commandReport(school, reportId, identity, 'dismiss', `POST /content-reports/${reportId}/dismiss`,
    input.expectedVersion, input.note, input, key, requestId, 'pending');
}

export async function upholdReport(school: string, reportId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ContentReportView> {
  uuid.parse(reportId);
  const input = contentReportUpholdSchema.parse(raw);
  return commandReport(school, reportId, identity, 'uphold', `POST /content-reports/${reportId}/uphold`,
    input.expectedVersion, input.note, input, key, requestId, 'pending');
}

export async function appealReport(school: string, reportId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ContentReportView> {
  uuid.parse(reportId);
  const input = contentReportAppealSchema.parse(raw);
  return commandReport(school, reportId, identity, 'appeal', `POST /content-reports/${reportId}/appeal`,
    input.expectedVersion, input.note, input, key, requestId, 'upheld');
}

export async function resolveReport(school: string, reportId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ContentReportView> {
  uuid.parse(reportId);
  const input = contentReportResolveSchema.parse(raw);
  return commandReport(school, reportId, identity, input.decision, `POST /content-reports/${reportId}/resolve`,
    input.expectedVersion, input.note, input, key, requestId, 'appealed');
}

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class ContentReportsController {
  @Post('notifications/:id/report') @HttpCode(200)
  async report(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return createReport(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('content-reports') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listReports(school, await authenticate(req), query);
  }
  @Get('content-reports/:reportId') async detail(@Req() req: Request, @Param('schoolId') school: string, @Param('reportId') reportId: string) {
    return getReport(school, reportId, await authenticate(req));
  }
  @Post('content-reports/:reportId/dismiss') @HttpCode(200)
  async dismiss(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('reportId') reportId: string, @Body() input: unknown) {
    return dismissReport(school, reportId, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('content-reports/:reportId/uphold') @HttpCode(200)
  async uphold(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('reportId') reportId: string, @Body() input: unknown) {
    return upholdReport(school, reportId, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('content-reports/:reportId/appeal') @HttpCode(200)
  async appeal(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('reportId') reportId: string, @Body() input: unknown) {
    return appealReport(school, reportId, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('content-reports/:reportId/resolve') @HttpCode(200)
  async resolve(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('reportId') reportId: string, @Body() input: unknown) {
    return resolveReport(school, reportId, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}
