import { Body, Controller, Get, HttpCode, Param, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { getWorkItemLinkOptions, getWorkItemLinks, updateWorkItemLinks } from './workItemLinks.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class WorkItemLinksController {
  @Get('work-item-link-options') async options(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return getWorkItemLinkOptions(school, await authenticate(req), query);
  }
  @Get('work-item-links/:id') async links(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getWorkItemLinks(school, id, await authenticate(req));
  }
  @Put('work-item-links/:id') @HttpCode(200)
  async update(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return updateWorkItemLinks(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}