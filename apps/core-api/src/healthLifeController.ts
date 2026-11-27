import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { closeHealthRecord, createHealthRecord, getHealthRecord, listHealthRecords, updateHealthRecord } from './healthLife.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class HealthLifeController {
  @Get('health-records') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listHealthRecords(school, await authenticate(req), query);
  }
  @Get('health-records/:id') async detail(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getHealthRecord(school, id, await authenticate(req));
  }
  @Post('health-records') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createHealthRecord(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('health-records/:id/update') @HttpCode(200)
  async update(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return updateHealthRecord(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('health-records/:id/close') @HttpCode(200)
  async close(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return closeHealthRecord(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}