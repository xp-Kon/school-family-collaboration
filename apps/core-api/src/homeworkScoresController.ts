import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { importHomeworkScores, listHomeworkScores, previewHomeworkScores } from './homeworkScores.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class HomeworkScoresController {
  @Post('homework-assignments/:id/scores/preview') @HttpCode(200)
  async preview(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return previewHomeworkScores(school, id, await authenticate(req, true), input);
  }
  @Post('homework-assignments/:id/scores/import') @HttpCode(200)
  async import(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return importHomeworkScores(school, id, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
  @Get('homework-assignments/:id/scores')
  async list(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string, @Query() query: unknown) {
    return listHomeworkScores(school, id, await authenticate(req), query);
  }
}