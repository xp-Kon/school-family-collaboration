import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { analyzeImport, commitImport, listImportJobs } from './controlledImports.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class ControlledImportsController {
  @Post('import-jobs/analyze') @HttpCode(200)
  async analyze(@Req() req: Request, @Param('schoolId') school: string, @Body() input: unknown) {
    return analyzeImport(school, await authenticate(req, true), input);
  }
  @Post('import-jobs') @HttpCode(200)
  async commit(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return commitImport(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('import-jobs') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listImportJobs(school, await authenticate(req), query);
  }
}