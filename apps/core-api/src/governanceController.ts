import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { closeProposal, createFeedback, createProposal, getProposal, listFeedback, listProposals,
  listRuleVersions, publishRuleVersion } from './governance.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class GovernanceController {
  @Get('governance-proposals') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listProposals(school, await authenticate(req), query);
  }
  @Get('governance-proposals/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getProposal(school, id, await authenticate(req));
  }
  @Post('governance-proposals') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createProposal(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('governance-proposals/:id/close') @HttpCode(200)
  async close(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return closeProposal(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('governance-proposals/:id/feedback') @HttpCode(200)
  async feedback(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return createFeedback(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('governance-feedback') async feedbackList(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listFeedback(school, await authenticate(req), query);
  }
  @Get('rule-versions') async rules(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listRuleVersions(school, await authenticate(req), query);
  }
  @Post('rule-versions') @HttpCode(200)
  async publish(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return publishRuleVersion(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}