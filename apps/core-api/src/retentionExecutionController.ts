import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { executeRetention, listRetentionRuns, previewRetention, verifyRetentionRun } from './retentionExecution.js';

type TrackedRequest = Request & { requestId: string };

// 和只做登记的隐私台账路由分开：预览和校验只读，execute 是唯一的删除入口且必须带幂等键
@Controller('schools/:schoolId')
export class RetentionExecutionController {
  @Post('admin/retention/preview') @HttpCode(200)
  async preview(@Req() req: Request, @Param('schoolId') school: string, @Body() input: unknown) {
    return previewRetention(school, await authenticate(req), input);
  }
  @Post('admin/retention/execute') @HttpCode(200)
  async execute(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return executeRetention(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('admin/retention/runs')
  async runs(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listRetentionRuns(school, await authenticate(req), query);
  }
  @Post('admin/retention/runs/:id/verify') @HttpCode(200)
  async verify(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string) {
    return verifyRetentionRun(school, id, await authenticate(req, true), req.get('Idempotency-Key'));
  }
}