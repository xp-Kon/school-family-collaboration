import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { authenticate } from './security.js';
import { createExportJob, downloadExport, getExportJob, listExportJobs } from './controlledExports.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class ControlledExportsController {
  @Post('export-jobs') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createExportJob(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('export-jobs') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listExportJobs(school, await authenticate(req), query);
  }
  @Get('export-jobs/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getExportJob(school, id, await authenticate(req));
  }
  // 下载时重新查一次授权，导出内容不在客户端或服务端缓存
  @Get('export-jobs/:id/download')
  async download(@Req() req: TrackedRequest, @Res() res: Response, @Param('schoolId') school: string, @Param('id') id: string) {
    const file = await downloadExport(school, id, await authenticate(req), req.requestId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    // BOM 只在传输时加，让 Excel 识别 UTF-8，库里冻结的 payload 一个字节都不改
    res.send(`\uFEFF${file.csv}`);
  }
}
