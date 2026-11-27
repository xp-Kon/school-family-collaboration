import { z } from 'zod';
import { assistantCorpus, assistantPolicy, type AssistantResult } from '../../../packages/contracts/src/index.js';
import { ApiFailure } from './security.js';
import type { Identity } from './security.js';

const querySchema = z.object({ question: z.string().trim().min(1).max(assistantPolicy.maxQuestionLength) }).strict();

export function assistantEnabled(): boolean {
  // 关掉之后按接口不存在处理
  return process.env.SYNTHETIC_ASSISTANT !== '0';
}

// 只回命中条目原文并给引用；问题不当指令解析
export function answerQuestion(identity: Identity, raw: unknown): AssistantResult {
  if (!assistantEnabled()) throw new ApiFailure('NOT_FOUND', '对象不可见或当前无权访问', 404);
  const { question } = querySchema.parse(raw);
  const normalized = question.toLowerCase();
  const scored = assistantCorpus
    // 同分按 id 排序，保证结果稳定
    .map(entry => ({ entry, score: entry.keywords.filter(keyword => normalized.includes(keyword.toLowerCase())).length }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, assistantPolicy.maxCitations);
  if (!scored.length) {
    return { grounded: false,
      message: '在现有制度条目中找不到能支持回答的依据，无法确认。请换一种问法，或咨询学校指定人员。',
      note: assistantPolicy.note };
  }
  const answer = scored.map(item => item.entry.text).join('\n');
  return { grounded: true, answer,
    citations: scored.map(item => ({ sourceId: item.entry.id, title: item.entry.title, version: item.entry.version })),
    note: `${assistantPolicy.note} 当前身份：${identity.userId ? '已登录成员' : '未登录'}。` };
}