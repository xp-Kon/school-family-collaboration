import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ArgumentsHost, Catch, Controller, Get, HttpCode, HttpException, Module, Param, Post, Query, Req, Res, type ExceptionFilter, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { json, type NextFunction, type Response } from 'express';
import { ZodError } from 'zod';
import { protectedActors } from '../../../packages/protected-database/src/registry.js';
import { assertProtectedRuntime, closeProtectedPools } from '../../../packages/protected-database/src/pool.js';
import { authenticated, ensureEnvironment, login, logout, origin, ProtectedFailure, record, sessionView, type TrackedRequest } from './security.js';
import { command, createCase, getCase, listCases, policy, queue } from './cases.js';

function failure(res:Response,req:TrackedRequest,status:number,code:string,message:string):void { res.status(status).json({code,message,requestId:req.requestId}); }
@Catch()
class Errors implements ExceptionFilter {
  catch(error:unknown,host:ArgumentsHost):void {
    const http=host.switchToHttp(),req=http.getRequest<TrackedRequest>(),res=http.getResponse<Response>();
    if(res.headersSent) return;
    if(error instanceof ProtectedFailure) return failure(res,req,error.getStatus(),error.code,error.message);
    if(error instanceof ZodError) return failure(res,req,400,'INVALID_INPUT','输入格式或范围无效');
    const code=typeof error==='object'&&error!==null&&'code' in error ? error.code : undefined;
    if(code==='P0409'||code==='23505') return failure(res,req,409,'CONFLICT','版本、状态或请求内容冲突，请刷新后重试');
    if(code==='P0404') return failure(res,req,404,'NOT_FOUND','对象不可见或当前无权访问');
    if(error instanceof HttpException) return failure(res,req,error.getStatus(),error.getStatus()===404?'NOT_FOUND':'REQUEST_REJECTED','请求无法处理');
    // 只记 requestId，不落 SQL/请求体/身份等敏感信息
    console.error(req.requestId);
    failure(res,req,500,'INTERNAL_ERROR','服务暂不可用，请稍后重试');
  }
}
@Controller()
class HealthController { @Get('healthz') health(){return {status:'ok'};} }
@Controller('protected/v1')
class SessionController {
  @Get('demo/actors') actors(){
    ensureEnvironment();
    // 固定的合成演示数据，不读业务身份目录
    return {actors:protectedActors.map(a=>({key:a.key,displayName:a.name,role:a.role,schoolName:a.schoolName}))};
  }
  @Post('demo/login') @HttpCode(200) login(@Req() req:TrackedRequest,@Res({passthrough:true}) res:Response){return login(req,res);}
  @Get('session') session(@Req() req:TrackedRequest){return authenticated(req,'session',undefined,async ctx=>{await record(ctx,'session');return sessionView(ctx);});}
  @Post('logout') @HttpCode(200) logout(@Req() req:TrackedRequest,@Res({passthrough:true}) res:Response){return logout(req,res);}
}
@Controller('protected/v1/schools/:schoolId')
class CaseController {
  @Get('policy') policy(@Req() r:TrackedRequest,@Param('schoolId') s:string){return policy(r,s);}
  @Get('cases') list(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Query() q:unknown){return listCases(r,s,q);}
  @Post('cases') @HttpCode(200) create(@Req() r:TrackedRequest,@Param('schoolId') s:string){return createCase(r,s);}
  @Get('cases/:id') read(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return getCase(r,s,id);}
  @Get('intake-queue') queue(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Query() q:unknown){return queue(r,s,q);}
  @Post('cases/:id/claim') @HttpCode(200) claim(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'claim');}
  @Post('cases/:id/statements') @HttpCode(200) statements(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'statements');}
  @Post('cases/:id/entries') @HttpCode(200) entries(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'entries');}
  @Post('cases/:id/transitions') @HttpCode(200) transitions(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'transitions');}
  @Post('cases/:id/appeals') @HttpCode(200) appeals(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'appeals');}
  @Post('cases/:id/access-grants') @HttpCode(200) grant(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'grant');}
  @Post('cases/:id/access-grants/:grantId/revoke') @HttpCode(200) revoke(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string,@Param('grantId') g:string){return command(r,s,id,'revoke',g);}
  @Post('cases/:id/identity-access') @HttpCode(200) identity(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'identity');}
  @Post('cases/:id/handover') @HttpCode(200) handover(@Req() r:TrackedRequest,@Param('schoolId') s:string,@Param('id') id:string){return command(r,s,id,'handover');}
}
class Shutdown { async onApplicationShutdown(){await closeProtectedPools();} }
@Module({controllers:[HealthController,SessionController,CaseController],providers:[Shutdown]})
class ProtectedModule {}
// 只负责建 app，凭证、监听端口和关停交给上层编排
export async function createProtectedApp():Promise<INestApplication> {
  ensureEnvironment();await assertProtectedRuntime();
  const app=await NestFactory.create<NestExpressApplication>(ProtectedModule,{logger:false,bodyParser:false});
  app.useGlobalFilters(new Errors());
  app.use((req:TrackedRequest,res:Response,next:NextFunction)=>{req.requestId=randomUUID();res.setHeader('X-Request-Id',req.requestId);res.setHeader('Cache-Control','no-store');next();});
  app.use(helmet());
  app.enableCors({origin:process.env.WEB_ORIGIN,credentials:true,methods:['GET','POST'],allowedHeaders:['Content-Type','X-CSRF-Token','Idempotency-Key'],exposedHeaders:['X-Request-Id']});
  app.use(cookieParser());
  let start=Date.now(),requests=0,logins=0;
  app.use((req:TrackedRequest,res:Response,next:NextFunction)=>{
    if(Date.now()-start>=60000){start=Date.now();requests=0;logins=0;}
    requests++;if(req.path==='/protected/v1/demo/login')logins++;
    if(requests>3000||logins>100){res.setHeader('Retry-After','60');return failure(res,req,429,'RATE_LIMITED','请求过于频繁，请稍后重试');}
    if(req.method==='POST'){
      try{origin(req);}catch{return failure(res,req,403,'ORIGIN_REJECTED','请求来源不受信任');}
      if(!req.is('application/json'))return failure(res,req,400,'INVALID_INPUT','请求必须使用 JSON');
    }
    next();
  });
  const parse=json({limit:'32kb',strict:true});
  app.use((req:TrackedRequest,res:Response,next:NextFunction)=>{parse(req,res,(error?:unknown)=>{if(error)return failure(res,req,400,'INVALID_INPUT','JSON 格式或大小无效');next();});});
  await app.init();return app;
}
