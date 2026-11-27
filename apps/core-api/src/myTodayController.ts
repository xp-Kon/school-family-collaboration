import { Controller, Get, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { getMyToday } from './myToday.js';

@Controller()
export class MyTodayController {
  @Get('my-today')
  async view(@Req() req: Request, @Query() query: unknown) {
    return getMyToday(await authenticate(req), query);
  }
}