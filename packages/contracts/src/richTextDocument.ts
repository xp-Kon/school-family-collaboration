// 富文本可能是编辑器产出的 JSON，也可能是旧纯文本标记，都从这里校验入库
export interface RichTextMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface RichTextNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: RichTextNode[];
  text?: string;
  marks?: RichTextMark[];
}

export interface RichTextDocument {
  type: 'doc';
  content?: RichTextNode[];
}

const NODE_TYPES = new Set([
  'doc', 'paragraph', 'heading', 'text', 'hardBreak', 'horizontalRule',
  'bulletList', 'orderedList', 'listItem', 'blockquote', 'codeBlock',
  'image', 'table', 'tableRow', 'tableHeader', 'tableCell',
]);
const MARK_TYPES = new Set(['bold', 'italic', 'underline', 'strike', 'code', 'link', 'highlight', 'textStyle']);
const LEAF_NODES = new Set(['text', 'hardBreak', 'horizontalRule', 'image']);
const INLINE_NODES = new Set(['text', 'hardBreak']);
const BLOCK_NODES = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'codeBlock', 'horizontalRule', 'image', 'table']);
const ALIGNMENTS = new Set(['left', 'center', 'right', 'justify']);
const LINK = /^https?:\/\/[^\s]+$/i;
const IMAGE = /^https:\/\/[^\s]+$/i;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const FONT_SIZE = /^(1[2-9]|2\d|3[0-2])px$/;
const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i;
const MAX_NODES = 4000;
const MAX_DEPTH = 20;
const MAX_TABLES = 5;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_CELLS = 500;
const MAX_ROW_CELLS = 20;

interface Stats {
  nodes: number;
  textLength: number;
  tables: number;
  tableRows: number;
  tableCells: number;
  rowCells: number;
}

interface Validation {
  error?: string;
  textLength: number;
}

function fail(message: string): Validation {
  return { error: message, textLength: 0 };
}

function checkUrl(value: unknown, pattern: RegExp): boolean {
  return typeof value === 'string' && value.length <= 2048 && pattern.test(value) && !CONTROL.test(value);
}

function checkMarks(marks: unknown, stats: Stats): string | null {
  if (marks === undefined) return null;
  if (!Array.isArray(marks)) return '格式标记无效';
  for (const raw of marks) {
    if (!raw || typeof raw !== 'object') return '格式标记无效';
    const mark = raw as RichTextMark;
    if (!MARK_TYPES.has(mark.type)) return '包含不支持的格式';
    const attrs = mark.attrs;
    const attrsEmpty = attrs === undefined || (typeof attrs === 'object' && attrs !== null && Object.values(attrs).every(value => value === null));
    if (mark.type === 'link') {
      const href = attrs?.href;
      if (!checkUrl(href, LINK)) return '链接只支持 http 或 https 地址';
      continue;
    }
    if (mark.type === 'highlight') {
      const color = attrs?.color;
      if (color !== undefined && color !== null && (typeof color !== 'string' || color.length > 32 || !COLOR.test(color))) return '高亮颜色无效';
      continue;
    }
    if (mark.type === 'textStyle') {
      if (attrs) {
        for (const [key, value] of Object.entries(attrs)) {
          if (value === null) continue;
          if (key !== 'fontSize') return '包含不支持的文字样式';
          if (typeof value !== 'string' || !FONT_SIZE.test(value)) return '字号需在 12–32 像素之间';
        }
      }
      continue;
    }
    if (!attrsEmpty) return '包含不支持的格式属性';
  }
  return null;
}

function checkAttrs(node: RichTextNode, stats: Stats): string | null {
  const attrs = node.attrs;
  if (attrs === undefined) return null;
  if (!attrs || typeof attrs !== 'object') return '格式属性无效';
  if (attrs.textAlign !== undefined && attrs.textAlign !== null
    && (typeof attrs.textAlign !== 'string' || !ALIGNMENTS.has(attrs.textAlign))) return '对齐方式无效';
  if (node.type === 'heading') {
    const level = attrs.level;
    if (level !== undefined && (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 3)) return '标题级别无效';
  }
  if (node.type === 'orderedList' && attrs.start !== undefined && attrs.start !== null) {
    const start = attrs.start;
    if (typeof start !== 'number' || !Number.isInteger(start) || start < 1 || start > 1000) return '列表起始值无效';
  }
  if (node.type === 'image') {
    if (!checkUrl(attrs.src, IMAGE)) return '图片只支持 https 地址';
    for (const key of ['alt', 'title']) {
      const value = attrs[key];
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 300)) return '图片描述过长';
    }
  }
  if (node.type === 'codeBlock' && attrs.language !== undefined && attrs.language !== null
    && (typeof attrs.language !== 'string' || attrs.language.length > 30)) return '代码语言标记过长';
  if (node.type === 'tableCell' || node.type === 'tableHeader') {
    for (const key of ['colspan', 'rowspan']) {
      const value = attrs[key];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10)) return '表格合并范围无效';
    }
    if (Array.isArray(attrs.colwidth) && (attrs.colwidth.length > MAX_ROW_CELLS
      || attrs.colwidth.some(value => typeof value !== 'number' || value < 20 || value > 1200))) return '表格列宽无效';
  }
  return null;
}

function checkChildrenModel(node: RichTextNode): string | null {
  if (!node.content) return null;
  const only = (allowed: Set<string>) => node.content!.every(child => allowed.has(child.type)) ? null : '富文本节点结构无效';
  switch (node.type) {
    case 'doc': return only(BLOCK_NODES);
    case 'paragraph':
    case 'heading': return only(INLINE_NODES);
    case 'bulletList':
    case 'orderedList': return only(new Set(['listItem']));
    case 'listItem':
    case 'blockquote':
    case 'tableCell':
    case 'tableHeader': return only(BLOCK_NODES);
    case 'table': return only(new Set(['tableRow']));
    case 'tableRow': return only(new Set(['tableHeader', 'tableCell']));
    default: return null;
  }
}

function checkNode(raw: unknown, depth: number, stats: Stats): string | null {
  if (!raw || typeof raw !== 'object') return '富文本节点无效';
  const node = raw as RichTextNode;
  if (typeof node.type !== 'string' || !NODE_TYPES.has(node.type)) return '包含不支持的富文本节点';
  if (depth > MAX_DEPTH) return '富文本层级过深';
  stats.nodes += 1;
  if (stats.nodes > MAX_NODES) return '富文本节点过多';

  if (node.marks !== undefined && node.type !== 'text') return '格式标记只能用于文字';
  if (node.type === 'text') {
    if (typeof node.text !== 'string' || !node.text.length) return '文字内容无效';
    if (CONTROL.test(node.text)) return '文字包含不可见控制字符';
    stats.textLength += node.text.length;
    return checkMarks(node.marks, stats);
  }
  if (node.text !== undefined) return '富文本节点结构无效';

  const attrError = checkAttrs(node, stats);
  if (attrError) return attrError;

  if (node.type === 'table') {
    stats.tables += 1;
    if (stats.tables > MAX_TABLES) return '表格数量过多';
  }
  if (node.type === 'tableRow') {
    stats.tableRows += 1;
    if (stats.tableRows > MAX_TABLE_ROWS) return '表格行数过多';
    stats.rowCells = 0;
  }
  if (node.type === 'tableCell' || node.type === 'tableHeader') {
    stats.tableCells += 1;
    stats.rowCells += 1;
    if (stats.tableCells > MAX_TABLE_CELLS) return '表格单元格过多';
    if (stats.rowCells > MAX_ROW_CELLS) return '表格列数过多';
  }

  if (LEAF_NODES.has(node.type)) {
    if (node.content !== undefined) return '富文本节点结构无效';
    return null;
  }
  if (node.content === undefined) return null;
  if (!Array.isArray(node.content)) return '富文本节点结构无效';
  const modelError = checkChildrenModel(node);
  if (modelError) return modelError;
  for (const child of node.content) {
    const error = checkNode(child, depth + 1, stats);
    if (error) return error;
  }
  return null;
}

function walkText(node: RichTextNode, add: (text: string) => void): void {
  if (typeof node.text === 'string') add(node.text);
  if (node.content) for (const child of node.content) walkText(child, add);
}

export function richTextPlainLength(doc: RichTextDocument): number {
  let length = 0;
  walkText(doc, text => { length += text.length; });
  return length;
}

function blockText(node: RichTextNode): string {
  if (typeof node.text === 'string') return node.text;
  return node.content?.map(blockText).join('') ?? '';
}

export function richTextPlainText(value: string): string {
  const parsed = parseRichTextDocument(value);
  if (parsed.legacy || !parsed.doc) return value.trim();
  return (parsed.doc.content ?? []).map(blockText).join('\n').trim();
}

export function richTextTextLength(value: string): number {
  const parsed = parseRichTextDocument(value);
  if (!parsed.legacy && parsed.doc) return richTextPlainLength(parsed.doc);
  return value.trim().length;
}

export function parseRichTextDocument(value: string): { doc?: RichTextDocument; error?: string; legacy: boolean } {
  const source = value.trim();
  if (!source.startsWith('{')) return { legacy: true };
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { return { legacy: true }; }
  if (!parsed || typeof parsed !== 'object' || (parsed as { type?: unknown }).type !== 'doc') return { legacy: true };
  const stats: Stats = { nodes: 0, textLength: 0, tables: 0, tableRows: 0, tableCells: 0, rowCells: 0 };
  const error = checkNode(parsed, 0, stats);
  if (error) return { legacy: false, error };
  return { legacy: false, doc: parsed as RichTextDocument };
}
