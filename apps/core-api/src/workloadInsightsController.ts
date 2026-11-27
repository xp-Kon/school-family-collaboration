import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import {
  confirmWorkloadConflict, getWorkloadInsights, openWorkloadConflict, putWorkloadBudget, sandboxWorkloadRule,
} from './workloadInsights.js';

type TrackedRequest = Request & { requestId: string };

@Controller('schools/:schoolId')
export class WorkloadInsightsController {
  @Get('workload-insights')
  async insights(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return getWorkloadInsights(school, await authenticate(req), query);
  }

  @Put('workload-budgets/:classId') @HttpCode(200)
  async budget(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('classId') classId: string,
    @Body() input: unknown) {
    return putWorkloadBudget(school, classId, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }

  @Post('workload-conflicts') @HttpCode(200)
  async openConflict(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return openWorkloadConflict(school, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }

  @Post('workload-conflicts/:id/confirm') @HttpCode(200)
  async confirmConflict(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return confirmWorkloadConflict(school, id, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }

  @Post('admin/rules/sandbox') @HttpCode(200)
  async sandbox(@Req() req: Request, @Param('schoolId') school: string, @Body() input: unknown) {
    return sandboxWorkloadRule(school, await authenticate(req, true), input);
  }
}