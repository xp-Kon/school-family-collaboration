import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import {
  createHomeworkAssignment, homeworkBurden, listHomeworkAssignments, listHomeworkFeedback,
  recordHomeworkFeedback, withdrawHomeworkAssignment,
} from './homework.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class HomeworkController {
  @Get('homework-assignments') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listHomeworkAssignments(school, await authenticate(req), query);
  }
  @Post('homework-assignments') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createHomeworkAssignment(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('homework-assignments/:id/withdraw') @HttpCode(200)
  async withdraw(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return withdrawHomeworkAssignment(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('homework-assignments/:id/feedback') async feedback(@Req() req: Request, @Param('schoolId') school: string,
    @Param('id') id: string, @Query() query: unknown) {
    return listHomeworkFeedback(school, id, await authenticate(req), query);
  }
  @Post('homework-assignments/:id/feedback') @HttpCode(200)
  async recordFeedback(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return recordHomeworkFeedback(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('homework-burden') async burden(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return homeworkBurden(school, await authenticate(req), query);
  }
}