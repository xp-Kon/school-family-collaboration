import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { createGrowthEntry, getGrowthEntry, listGrowthEntries } from './growthRecords.js';

type TrackedRequest = Request & { requestId: string };

// 只追加：列表、详情、录入，故意不提供改和删的路由
@Controller('schools/:schoolId')
export class GrowthRecordsController {
  @Get('growth-entries') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listGrowthEntries(school, await authenticate(req), query);
  }
  @Get('growth-entries/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getGrowthEntry(school, id, await authenticate(req));
  }
  @Post('growth-entries') @HttpCode(200)
  async record(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createGrowthEntry(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}