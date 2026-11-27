import { z } from 'zod';
import { parseRichTextDocument, richTextPlainLength } from './richTextDocument.js';

const JSON_CEILING = (max: number) => max * 12 + 8192;

export function richTextValue(max: number, min = 1) {
  return z.string().trim().min(min).superRefine((value, ctx) => {
    const parsed = parseRichTextDocument(value);
    if (parsed.error) {
      ctx.addIssue({ code: 'custom', message: parsed.error });
      return;
    }
    if (parsed.legacy) {
      if (value.length > max) ctx.addIssue({ code: 'custom', message: `内容最多 ${max} 字` });
      return;
    }
    if (value.length > JSON_CEILING(max)) {
      ctx.addIssue({ code: 'custom', message: '富文本格式内容过大' });
      return;
    }
    const length = richTextPlainLength(parsed.doc!);
    if (length < min) ctx.addIssue({ code: 'custom', message: '内容不能为空' });
    else if (length > max) ctx.addIssue({ code: 'custom', message: `内容最多 ${max} 字` });
  });
}

export const richTextJsonCeiling = JSON_CEILING;