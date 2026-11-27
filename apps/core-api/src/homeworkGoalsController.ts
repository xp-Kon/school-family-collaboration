import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { closeHomeworkGoal, createHomeworkGoal, listHomeworkGoals } from './homeworkGoals.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class HomeworkGoalsController {
  @Get('homework-goals') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listHomeworkGoals(school, await authenticate(req), query);
  }
  @Post('homework-goals') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createHomeworkGoal(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('homework-goals/:id/close') @HttpCode(200)
  async close(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return closeHomeworkGoal(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}
