import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { addGroupMembers, archiveTerm, createGroup, createTerm, listGroups, listTerms, removeGroupMembers } from './academic.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class AcademicController {
  @Get('academic-terms') async terms(@Req() req: Request, @Param('schoolId') school: string) {
    return listTerms(school, await authenticate(req));
  }
  @Post('academic-terms') @HttpCode(200)
  async createTerm(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createTerm(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('academic-terms/:id/archive') @HttpCode(200)
  async archive(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return archiveTerm(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('teaching-groups') async groups(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listGroups(school, await authenticate(req), query);
  }
  @Post('teaching-groups') @HttpCode(200)
  async createGroup(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createGroup(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('teaching-groups/:id/members') @HttpCode(200)
  async addMembers(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return addGroupMembers(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('teaching-groups/:id/members/remove') @HttpCode(200)
  async removeMembers(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return removeGroupMembers(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}