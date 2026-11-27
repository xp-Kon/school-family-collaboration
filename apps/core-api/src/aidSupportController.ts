import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { appealAidApplication, decideAidApplication, getAidApplication, listAidApplications,
  requireAidSupplement, resolveAidAppeal, respondAidSupplement, startAidReview, submitAidApplication } from './aidSupport.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class AidSupportController {
  // 列表只回摘要
  @Get('aid-applications') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listAidApplications(school, await authenticate(req), query);
  }
  @Get('aid-applications/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getAidApplication(school, id, await authenticate(req));
  }
  @Post('aid-applications') @HttpCode(200)
  async submit(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return submitAidApplication(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('aid-applications/:id/review') @HttpCode(200)
  async review(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return startAidReview(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('aid-applications/:id/supplement') @HttpCode(200)
  async supplement(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return requireAidSupplement(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('aid-applications/:id/decide') @HttpCode(200)
  async decide(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return decideAidApplication(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('aid-applications/:id/appeal') @HttpCode(200)
  async appeal(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return appealAidApplication(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('aid-applications/:id/supplement-response') @HttpCode(200)
  async supplementResponse(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return respondAidSupplement(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('aid-applications/:id/appeal-resolution') @HttpCode(200)
  async appealResolution(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return resolveAidAppeal(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}