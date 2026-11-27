import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { answerQuestion } from './assistant.js';

@Controller()
// 助手单独一个控制器，路径不带 schoolId，只看登录态和开关
export class AssistantController {
  @Post('assistant/queries') @HttpCode(200)
  async query(@Req() req: Request, @Body() input: unknown) {
    return answerQuestion(await authenticate(req, true), input);
  }
}