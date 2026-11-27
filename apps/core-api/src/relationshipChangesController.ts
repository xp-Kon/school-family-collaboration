import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { applyRelationshipChange, assignHandover, cancelRelationshipChange, closeWorkItem, completeHandover,
  createRelationshipChange, createWorkItem, getRelationshipChange, getRelationshipChangePolicy, listRelationshipChanges,
  listWorkItems, previewRelationshipChange, updateWorkItem } from './relationshipChanges.js';

type TrackedRequest = Request & { requestId: string };
// relationship-changes/preview 要写在 :id 前面，否则会被参数路由吃掉
@Controller('schools/:schoolId')
export class RelationshipChangeController {
  @Get('relationship-change-policy') async policy(@Req() req: Request, @Param('schoolId') school: string) {
    return getRelationshipChangePolicy(school, await authenticate(req));
  }
  @Get('relationship-changes/preview') async preview(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return previewRelationshipChange(school, await authenticate(req), query);
  }
  @Get('relationship-changes') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listRelationshipChanges(school, await authenticate(req), query);
  }
  @Get('relationship-changes/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getRelationshipChange(school, id, await authenticate(req));
  }
  @Get('work-items') async workItems(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listWorkItems(school, await authenticate(req), query);
  }
  @Post('relationship-changes') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createRelationshipChange(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('relationship-changes/:id/apply') @HttpCode(200)
  async apply(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return applyRelationshipChange(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('relationship-changes/:id/cancel') @HttpCode(200)
  async cancel(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return cancelRelationshipChange(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('relationship-changes/:id/handover-assign') @HttpCode(200)
  async assign(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return assignHandover(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('relationship-changes/:id/handover-complete') @HttpCode(200)
  async complete(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return completeHandover(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('work-items') @HttpCode(200)
  async createWorkItem(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createWorkItem(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('work-items/:id/update') @HttpCode(200)
  async updateWorkItem(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return updateWorkItem(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('work-items/:id/close') @HttpCode(200)
  async closeWorkItem(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return closeWorkItem(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}
