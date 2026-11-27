import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ArgumentsHost, Body, Catch, Controller, Get, HttpCode, HttpException, Module, Param, Post, Query, Req, Res, type ExceptionFilter, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { json, raw, type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import { demoActorKeys, demoActorProfiles, seedIds, type DemoActor } from '../../../packages/contracts/src/index.js';
import { assertRuntimeRole, closePools, getAppPool } from '../../../packages/database/src/pool.js';
import { ApiFailure, authenticate, checkOrigin, emptyBody, ensureSynthetic, login, logout, sessionView } from './security.js';
import { createRateLimiter, rateLimitFromEnv } from './rate-limit.js';
import { createNotification, getNotification, listNotifications, previewRecipients, requestPrivacy, respond, revokeRelationship, schoolContext, transitionNotification } from './notifications.js';
import { D3Controller } from './d3-controller.js';
import { CollaborationController } from './collaboration-controller.js';
import { RelationshipChangeController } from './relationshipChangesController.js';
import { PrivacyRightsController } from './privacyRightsController.js';
import { GuardianInvitationsController } from './guardianInvitationsController.js';
import { SupportPlansController } from './supportPlansController.js';
import { ContentReportsController } from './contentReports.js';
import { ControlledExportsController } from './controlledExportsController.js';
import { ControlledImportsController } from './controlledImportsController.js';
import { HomeworkController } from './homeworkController.js';
import { ActivitiesController } from './activitiesController.js';
import { HealthLifeController } from './healthLifeController.js';
import { GrowthRecordsController } from './growthRecordsController.js';
import { AidSupportController } from './aidSupportController.js';
import { GovernanceController } from './governanceController.js';
import { PrivacyLedgerController } from './privacyLedgerController.js';
import { AcademicController } from './academicController.js';
import { NoticeDiscussionController } from './noticeDiscussionController.js';
import { MyTodayController } from './myTodayController.js';
import { AssistantController } from './assistantController.js';
import { SchoolRosterController } from './schoolRosterController.js';
import { IdentityAdminController } from './identityAdminController.js';
import { HomeworkGoalsController } from './homeworkGoalsController.js';
import { WorkloadController } from './workloadController.js';
import { AttachmentsController } from './attachmentsController.js';
import { NotificationPreferencesController } from './notificationPreferencesController.js';
import { HomeworkScoresController } from './homeworkScoresController.js';
import { AuditChainController } from './auditChainController.js';
import { NoticeReviewController } from './noticeReviewController.js';
import { WorkItemLinksController } from './workItemLinksController.js';
import { StudentWorkspaceController } from './studentWorkspaceController.js';
import { NotificationStreamController } from './notificationStream.js';
import { ContentProtectionController } from './contentProtectionController.js';
import { IntegrationsController } from './integrationsController.js';
import { RetentionExecutionController } from './retentionExecutionController.js';
import { WorkloadInsightsController } from './workloadInsightsController.js';

type TrackedRequest = Request & { requestId: string };
function errorResponse(res: Response, requestId: string, status: number, code: string, message: string): void {
  res.status(status).json({ code, message, requestId });
}
@Catch()
class JsonErrors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<TrackedRequest>();
    const res = http.getResponse<Response>();
    if (res.headersSent) return;
    // 带重试时间的错误顺手写 Retry-After
    if (error instanceof ApiFailure) {
      if (error.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(error.retryAfterSeconds));
      errorResponse(res, req.requestId, error.getStatus(), error.code, error.message);
    } else if (error instanceof ZodError) {
      errorResponse(res, req.requestId, 400, 'INVALID_INPUT', '输入格式或范围无效');
    } else if (error instanceof HttpException) {
      const status = error.getStatus();
      errorResponse(res, req.requestId, status, status === 404 ? 'NOT_FOUND' : 'REQUEST_REJECTED', '请求无法处理');
    } else {
      // 只记 request id，pg 报错里可能带行数据
      console.error(`Core request failed: ${req.requestId}`);
      errorResponse(res, req.requestId, 500, 'INTERNAL_ERROR', '服务暂不可用，请稍后重试');
    }
  }
}

@Controller()
class SessionController {
  @Get('health') health() { return { status: 'ok', mode: 'synthetic' }; }
  @Get('demo/actors') async actors(): Promise<{ actors: DemoActor[] }> {
    ensureSynthetic();
    const result = await getAppPool().query<{ actor_key: string; display_name: string }>('SELECT actor_key,display_name FROM auth.accounts WHERE actor_key=ANY($1::text[]) AND active', [[...demoActorKeys]]);
    // 学校名先写死
    const schoolNames: Record<string, string> = { [seedIds.schoolA]: '晨光实验学校', [seedIds.schoolB]: '远山学校' };
    return { actors: demoActorKeys.flatMap(key => {
      const account = result.rows.find(row => row.actor_key === key);
      const profile = demoActorProfiles[key];
      return account ? [{ key, displayName: account.display_name, role: profile.role,
        schoolName: schoolNames[profile.schoolId] ?? '', schoolId: profile.schoolId }] : [];
    }) };
  }
  @Post('demo/login') @HttpCode(200)
  login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) { return login(req, res, body); }
  @Get('session') async session(@Req() req: Request) { return sessionView(await authenticate(req)); }
  // 退出也要过 CSRF
  @Post('logout') @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const identity = await authenticate(req, true);
    emptyBody.parse(body);
    return logout(identity, res);
  }
}
@Controller('schools/:schoolId')
class SchoolController {
  // URL 上的 schoolId 不是权限
  @Get('context') async context(@Req() req: Request, @Param('schoolId') school: string) { return schoolContext(school, await authenticate(req)); }
  @Get('notifications') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) { return listNotifications(school, await authenticate(req), query); }
  @Post('notifications') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createNotification(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('notifications/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) { return getNotification(school, id, await authenticate(req)); }
  @Get('notifications/:id/preview') async preview(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) { return previewRecipients(school, id, await authenticate(req)); }
  @Post('notifications/:id/publish') @HttpCode(200)
  async publish(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionNotification(school, id, await authenticate(req, true), 'publish', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('notifications/:id/revise') @HttpCode(200)
  async revise(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionNotification(school, id, await authenticate(req, true), 'revise', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('notifications/:id/withdraw') @HttpCode(200)
  async withdraw(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionNotification(school, id, await authenticate(req, true), 'withdraw', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('notifications/:id/responses') @HttpCode(200)
  async response(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return respond(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('relationships/:id/revoke') @HttpCode(200)
  async revoke(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return revokeRelationship(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('privacy-requests') @HttpCode(200)
  async privacy(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return requestPrivacy(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}

class DatabaseShutdown { async onApplicationShutdown() { await closePools(); } }
// 控制器在这里注册，漏了就是 404
@Module({ controllers: [SessionController, SchoolController, D3Controller, CollaborationController, RelationshipChangeController, PrivacyRightsController, GuardianInvitationsController, SupportPlansController, ContentReportsController, ControlledExportsController, ControlledImportsController, HomeworkController, ActivitiesController, HealthLifeController, GrowthRecordsController, AidSupportController, GovernanceController, PrivacyLedgerController, AcademicController, NoticeDiscussionController, MyTodayController, AssistantController, SchoolRosterController, IdentityAdminController, HomeworkGoalsController, WorkloadController, AttachmentsController, NotificationPreferencesController, HomeworkScoresController, AuditChainController, NoticeReviewController, WorkItemLinksController, StudentWorkspaceController, NotificationStreamController, ContentProtectionController, IntegrationsController, RetentionExecutionController, WorkloadInsightsController], providers: [DatabaseShutdown] })

class CoreModule {}

export async function createApp(): Promise<INestApplication> {
  // 连的必须是受限角色，超级用户等于绕过 RLS
  ensureSynthetic();
  await assertRuntimeRole(getAppPool(), 'stsf_app');
  const app = await NestFactory.create<NestExpressApplication>(CoreModule, { logger: false, bodyParser: false });
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new JsonErrors());
  app.use((req: TrackedRequest, res: Response, next: NextFunction) => {
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // bodyParser 关掉了，下面自己挂
  app.use(helmet());
  app.enableCors({ origin: process.env.WEB_ORIGIN, credentials: true, methods: ['GET', 'POST', 'PUT'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Idempotency-Key', 'X-Acting-Capability'],
    exposedHeaders: ['X-Request-Id'] });
  app.use(cookieParser());
  // 限额从环境变量读
  const requestsPerMinute = rateLimitFromEnv('RATE_LIMIT_REQUESTS_PER_MINUTE', 2000);
  // 登录单独一份
  const loginsPerMinute = rateLimitFromEnv('RATE_LIMIT_LOGINS_PER_MINUTE', 100);
  const requestsPerIp = createRateLimiter({ limit: requestsPerMinute, maxKeys: 10_000 });
  const loginsPerIp = createRateLimiter({ limit: loginsPerMinute, maxKeys: 10_000 });
  const allRequests = createRateLimiter({ limit: requestsPerMinute * 3, maxKeys: 1 });
  const allLogins = createRateLimiter({ limit: loginsPerMinute * 3, maxKeys: 1 });
  app.use((req: TrackedRequest, res: Response, next: NextFunction) => {
    const ip = req.ip ?? 'unknown';
    const isLogin = req.path === '/v1/demo/login';
    const decisions = [allRequests.hit('all'), requestsPerIp.hit(ip)];
    if (isLogin) decisions.push(allLogins.hit('all'), loginsPerIp.hit(ip));
    const denied = decisions.find(decision => !decision.allowed);
    if (denied) {
      res.setHeader('Retry-After', String(denied.retryAfterSeconds));
      return errorResponse(res, req.requestId, 429, 'RATE_LIMITED', '请求过于频繁，请稍后重试');
    }
    if (req.method === 'POST') {
      try { checkOrigin(req); } catch { return errorResponse(res, req.requestId, 403, 'ORIGIN_REJECTED', '请求来源不受信任'); }
      const attachmentUpload = /^\/v1\/schools\/[^/]+\/notifications\/[^/]+\/attachments$/.test(req.path);
      // 附件是 octet-stream
      if (!attachmentUpload && !req.is('application/json')) return errorResponse(res, req.requestId, 400, 'INVALID_INPUT', '请求必须使用 JSON');
    }
    next();
  });
  const parseAttachment = raw({ type: 'application/octet-stream', limit: '3mb' });
  app.use((req: TrackedRequest, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !/^\/v1\/schools\/[^/]+\/notifications\/[^/]+\/attachments$/.test(req.path)) return next();
    parseAttachment(req, res, (error?: unknown) => {
      if (!error) return next();
      const tooLarge = typeof error === 'object' && error !== null && 'type' in error
        && String((error as { type?: unknown }).type) === 'entity.too.large';
      return errorResponse(res, req.requestId, tooLarge ? 413 : 400, 'INVALID_INPUT', tooLarge ? '附件超过大小限制' : '附件格式无效');
    });
  });
  const parseJson = json({ limit: '48kb', strict: true });
  app.use((req: TrackedRequest, res: Response, next: NextFunction) => {
    parseJson(req, res, (error?: unknown) => {
      if (error) return errorResponse(res, req.requestId, 400, 'INVALID_INPUT', 'JSON 格式或大小无效');
      next();
    });
  });
  await app.init();
  return app;
}
