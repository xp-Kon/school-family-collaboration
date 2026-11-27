import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { EditorContent, useEditor, type JSONContent } from '@tiptap/react';
import type { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TextAlign } from '@tiptap/extension-text-align';
import Highlight from '@tiptap/extension-highlight';
import { TextStyle, FontSize } from '@tiptap/extension-text-style';
import { TableKit } from '@tiptap/extension-table';
import Image from '@tiptap/extension-image';
import { CharacterCount, Placeholder } from '@tiptap/extensions';
import {
  parseRichTextDocument, type RichTextDocument, type RichTextMark, type RichTextNode,
} from '../../../packages/contracts/src/richTextDocument.js';

const LINK = /^https?:\/\/[^\s)]+$/i;
const IMAGE = /^https:\/\/[^\s)]+$/i;
const FONT_SIZES = ['12px', '14px', '16px', '18px', '20px', '24px', '28px', '32px'];

function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push(text.slice(last, index));
    const token = match[0];
    if (token.startsWith('**')) nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith('`')) nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    else if (token.startsWith('[')) {
      const close = token.indexOf('](');
      const label = token.slice(1, close);
      const href = token.slice(close + 2, -1);
      nodes.push(LINK.test(href)
        ? <a key={key++} href={href} target="_blank" rel="noreferrer noopener">{label}</a>
        : <span key={key++}>{label}</span>);
    } else nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    last = index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function lines(text: string, start: number, end: number): ReactNode[] {
  const result: ReactNode[] = [];
  for (let index = start; index < end; index += 1) {
    if (index > start) result.push(<br key={`br-${index}`} />);
    result.push(<span key={`line-${index}`}>{inline(text.split('\n')[index] ?? '')}</span>);
  }
  return result;
}

function LegacyTextView({ text }: { text: string }) {
  const source = text.replace(/\r\n/g, '\n');
  const rows = source.split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;
  let key = 0;
  while (index < rows.length) {
    const line = rows[index]!;
    if (!line.trim()) { index += 1; continue; }
    if (line.startsWith('- ') || line.startsWith('* ')) {
      const items: string[] = [];
      while (index < rows.length && (rows[index]!.startsWith('- ') || rows[index]!.startsWith('* '))) {
        items.push(rows[index]!.slice(2));
        index += 1;
      }
      blocks.push(<ul key={key++}>{items.map((item, itemIndex) => <li key={itemIndex}>{inline(item)}</li>)}</ul>);
      continue;
    }
    if (/^\d+\.\s/.test(line)) {
      const items: string[] = [];
      while (index < rows.length && /^\d+\.\s/.test(rows[index]!)) {
        items.push(rows[index]!.replace(/^\d+\.\s/, ''));
        index += 1;
      }
      blocks.push(<ol key={key++}>{items.map((item, itemIndex) => <li key={itemIndex}>{inline(item)}</li>)}</ol>);
      continue;
    }
    if (line.startsWith('> ')) {
      const quote: string[] = [];
      while (index < rows.length && rows[index]!.startsWith('> ')) {
        quote.push(rows[index]!.slice(2));
        index += 1;
      }
      blocks.push(<blockquote key={key++}>{quote.map((item, itemIndex) => <span key={itemIndex}>{inline(item)}{itemIndex < quote.length - 1 && <br />}</span>)}</blockquote>);
      continue;
    }
    let end = index;
    while (end < rows.length && rows[end]!.trim() && !rows[end]!.startsWith('- ') && !rows[end]!.startsWith('* ')
      && !/^\d+\.\s/.test(rows[end]!) && !rows[end]!.startsWith('> ')) end += 1;
    blocks.push(<p key={key++}>{lines(source, index, end)}</p>);
    index = end;
  }
  return <>{blocks.length ? blocks : <p>{source}</p>}</>;
}

function textOf(node: RichTextNode): string {
  if (typeof node.text === 'string') return node.text;
  return node.content?.map(textOf).join('') ?? '';
}

function markNode(content: ReactNode, mark: RichTextMark): ReactNode {
  const attrs = mark.attrs ?? {};
  switch (mark.type) {
    case 'bold': return <strong>{content}</strong>;
    case 'italic': return <em>{content}</em>;
    case 'underline': return <u>{content}</u>;
    case 'strike': return <s>{content}</s>;
    case 'code': return <code>{content}</code>;
    case 'highlight': return <mark>{content}</mark>;
    case 'textStyle': {
      const size = attrs.fontSize;
      return typeof size === 'string' && /^(1[2-9]|2\d|3[0-2])px$/.test(size)
        ? <span style={{ fontSize: size }}>{content}</span>
        : content;
    }
    case 'link': {
      const href = attrs.href;
      return typeof href === 'string' && LINK.test(href) && href.length <= 2048
        ? <a href={href} target="_blank" rel="noopener noreferrer nofollow">{content}</a>
        : content;
    }
    default: return content;
  }
}

function renderMarks(content: ReactNode, marks: RichTextMark[] | undefined): ReactNode {
  if (!marks?.length) return content;
  const order = ['code', 'bold', 'italic', 'underline', 'strike', 'highlight', 'textStyle', 'link'];
  const sorted = [...marks].sort((left, right) => order.indexOf(left.type) - order.indexOf(right.type));
  return sorted.reduce<ReactNode>((inner, mark) => markNode(inner, mark), content);
}

function alignStyle(node: RichTextNode): { textAlign?: 'left' | 'center' | 'right' | 'justify' } | undefined {
  const align = node.attrs?.textAlign;
  return align === 'left' || align === 'center' || align === 'right' || align === 'justify' ? { textAlign: align } : undefined;
}

function renderRichNode(node: RichTextNode, key: string): ReactNode {
  const children = node.content?.map((child, index) => renderRichNode(child, `${key}-${index}`)) ?? null;
  switch (node.type) {
    case 'paragraph': {
      const style = alignStyle(node);
      return <p key={key} style={style}>{node.content?.length ? children : <br />}</p>;
    }
    case 'heading': {
      const level = node.attrs?.level === 2 ? 4 : node.attrs?.level === 3 ? 5 : 3;
      const Tag = `h${level}` as 'h3' | 'h4' | 'h5';
      return <Tag key={key} style={alignStyle(node)}>{children}</Tag>;
    }
    case 'text': {
      const marks = node.marks as RichTextMark[] | undefined;
      return <span key={key} style={{ display: 'contents' }}>{renderMarks(node.text ?? '', marks)}</span>;
    }
    case 'hardBreak': return <br key={key} />;
    case 'horizontalRule': return <hr key={key} />;
    case 'bulletList': return <ul key={key}>{children}</ul>;
    case 'orderedList': {
      const start = node.attrs?.start;
      return <ol key={key} start={typeof start === 'number' ? start : undefined}>{children}</ol>;
    }
    case 'listItem': return <li key={key}>{children}</li>;
    case 'blockquote': return <blockquote key={key}>{children}</blockquote>;
    case 'codeBlock': return <pre key={key}><code>{textOf(node)}</code></pre>;
    case 'image': {
      const src = node.attrs?.src;
      if (typeof src !== 'string' || !IMAGE.test(src) || src.length > 2048) return null;
      const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt : '';
      return <img key={key} className="rich-text-image" src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />;
    }
    case 'table': return <div key={key} className="rich-text-table" tabIndex={0} role="region" aria-label="富文本表格，可横向滚动"><table>{children}</table></div>;
    case 'tableRow': return <tr key={key}>{children}</tr>;
    case 'tableHeader':
    case 'tableCell': {
      const Tag = node.type === 'tableHeader' ? 'th' : 'td';
      const colspan = typeof node.attrs?.colspan === 'number' ? node.attrs.colspan : undefined;
      const rowspan = typeof node.attrs?.rowspan === 'number' ? node.attrs.rowspan : undefined;
      return <Tag key={key} colSpan={colspan} rowSpan={rowspan} style={alignStyle(node)}>{children}</Tag>;
    }
    default: return children ? <span key={key} style={{ display: 'contents' }}>{children}</span> : null;
  }
}

export function RichTextView({ text, className = '' }: { text: string; className?: string }) {
  const parsed = parseRichTextDocument(text);
  if (!parsed.legacy && parsed.doc) {
    const doc = parsed.doc as RichTextDocument;
    const blocks = doc.content?.map((node, index) => renderRichNode(node as RichTextNode, `rt-${index}`)) ?? null;
    return <div className={`rich-text-content ${className}`.trim()}>{blocks?.length ? blocks : null}</div>;
  }
  return <div className={`rich-text-content ${className}`.trim()}><LegacyTextView text={text} /></div>;
}

function inlineItems(text: string): JSONContent[] | undefined {
  const nodes: JSONContent[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push({ type: 'text', text: text.slice(last, index) });
    const token = match[0];
    if (token.startsWith('**')) nodes.push({ type: 'text', text: token.slice(2, -2), marks: [{ type: 'bold' }] });
    else if (token.startsWith('`')) nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'code' }] });
    else if (token.startsWith('[')) {
      const close = token.indexOf('](');
      const label = token.slice(1, close);
      const href = token.slice(close + 2, -1);
      nodes.push(LINK.test(href)
        ? { type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] }
        : { type: 'text', text: label });
    } else nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'italic' }] });
    last = index + token.length;
  }
  if (last < text.length) nodes.push({ type: 'text', text: text.slice(last) });
  return nodes.length ? nodes : undefined;
}

function paragraphWithLines(values: string[]): JSONContent {
  const content: JSONContent[] = [];
  values.forEach((line, index) => {
    if (index > 0) content.push({ type: 'hardBreak' });
    const items = inlineItems(line);
    if (items) content.push(...items);
  });
  return { type: 'paragraph', content: content.length ? content : undefined };
}

function legacyToDoc(value: string): JSONContent {
  const rows = value.replace(/\r\n/g, '\n').split('\n');
  const content: JSONContent[] = [];
  let index = 0;
  while (index < rows.length) {
    const line = rows[index]!;
    if (!line.trim()) { index += 1; continue; }
    if (line.startsWith('- ') || line.startsWith('* ')) {
      const items: JSONContent[] = [];
      while (index < rows.length && (rows[index]!.startsWith('- ') || rows[index]!.startsWith('* '))) {
        items.push({ type: 'listItem', content: [paragraphWithLines([rows[index]!.slice(2)])] });
        index += 1;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }
    if (/^\d+\.\s/.test(line)) {
      const items: JSONContent[] = [];
      while (index < rows.length && /^\d+\.\s/.test(rows[index]!)) {
        items.push({ type: 'listItem', content: [paragraphWithLines([rows[index]!.replace(/^\d+\.\s/, '')])] });
        index += 1;
      }
      content.push({ type: 'orderedList', attrs: { start: 1 }, content: items });
      continue;
    }
    if (line.startsWith('> ')) {
      const quote: string[] = [];
      while (index < rows.length && rows[index]!.startsWith('> ')) {
        quote.push(rows[index]!.slice(2));
        index += 1;
      }
      content.push({ type: 'blockquote', content: [paragraphWithLines(quote)] });
      continue;
    }
    const start = index;
    while (index < rows.length && rows[index]!.trim() && !rows[index]!.startsWith('- ') && !rows[index]!.startsWith('* ')
      && !/^\d+\.\s/.test(rows[index]!) && !rows[index]!.startsWith('> ')) index += 1;
    content.push(paragraphWithLines(rows.slice(start, index)));
  }
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

function editorContent(value: string): JSONContent {
  const parsed = parseRichTextDocument(value);
  if (!parsed.legacy && parsed.doc) return parsed.doc as JSONContent;
  if (!value.trim()) return { type: 'doc', content: [{ type: 'paragraph' }] };
  return legacyToDoc(value);
}

interface RichTextEditorProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  label?: string;
  rows?: number;
  maxLength?: number;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}

export interface RichTextEditorHandle {
  focus: () => void;
}

const icons: Record<string, ReactNode> = {
  undo: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 5 3 9l4 4" /><path d="M3 9h8.5a4.5 4.5 0 0 1 0 9H9" /></svg>,
  redo: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m13 5 4 4-4 4" /><path d="M17 9H8.5a4.5 4.5 0 0 0 0 9H11" /></svg>,
  highlight: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 12 6.5-6.5 2 2L8 14H6v-2Z" /><path d="M4 17h12" /></svg>,
  alignLeft: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M3 10h9M3 15h12" /></svg>,
  alignCenter: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M5.5 10h9M4 15h12" /></svg>,
  alignRight: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M8 10h9M5 15h12" /></svg>,
  alignJustify: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14" /></svg>,
  bullet: <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="4" cy="6" r="1.2" /><circle cx="4" cy="13" r="1.2" /><path d="M8 6h9M8 13h9" /></svg>,
  ordered: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h1v4M3 13h2l-2 3h2" /><path d="M8 6h9M8 14h9" /></svg>,
  quote: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 8c0-2 1-3.5 3-4M4 12v-2h4v5H4v-3M12 8c0-2 1-3.5 3-4M12 12v-2h4v5h-4v-3" /></svg>,
  link: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 12 12 8" /><path d="M9.5 6.5 11 5a3 3 0 0 1 4 4l-1.5 1.5M10.5 13.5 9 15a3 3 0 0 1-4-4l1.5-1.5" /></svg>,
  image: <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><circle cx="7.5" cy="8.5" r="1.4" /><path d="m4 15 4-4 3 3 2-2 3 3" /></svg>,
  table: <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="1.5" /><path d="M3 8h14M3 12h14M8 4v12M13 4v12" /></svg>,
  more: <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="5" cy="10" r="1.2" /><circle cx="10" cy="10" r="1.2" /><circle cx="15" cy="10" r="1.2" /></svg>,
  insert: <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>,
};

function ToolbarButton({ label, active, disabled, onClick, children }: {
  label: string; active?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode;
}) {
  return <button type="button" className={`rt-btn${active ? ' is-active' : ''}`} title={label} aria-label={label}
    aria-pressed={active === undefined ? undefined : active} disabled={disabled}
    onMouseDown={event => { event.preventDefault(); onClick(); }}>{children}</button>;
}

function useOutsideClose(ref: React.RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) close();
    }
    function onKey(event: KeyboardEvent) { if (event.key === 'Escape') close(); }
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [ref, open, close]);
}

function Menu({ label, disabled, trigger, children }: { label: string; disabled?: boolean; trigger?: ReactNode; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useOutsideClose(ref, open, () => setOpen(false));
  return <div className="rt-menu" ref={ref}>
    <button type="button" className="rt-menu-trigger" aria-label={label} aria-haspopup="menu" aria-expanded={open}
      disabled={disabled} onMouseDown={event => { event.preventDefault(); }} onClick={() => setOpen(value => !value)}>{trigger ?? label}</button>
    {open && <div className="rt-menu-panel" role="menu" aria-label={label}>{children(() => setOpen(false))}</div>}
  </div>;
}

function MenuItem({ disabled, onClick, children }: { disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" role="menuitem" className="rt-menu-item" disabled={disabled}
    onMouseDown={event => event.preventDefault()} onClick={onClick}>{children}</button>;
}

export const RichTextEditor = forwardRef<RichTextEditorHandle, RichTextEditorProps>(function RichTextEditor(props, forwarded) {
  const { id, value, onChange, label, rows = 4, maxLength, required, disabled, placeholder, ...aria } = props;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [insertOpen, setInsertOpen] = useState(false);
  const [imageForm, setImageForm] = useState<{ url: string; alt: string; error: string } | null>(null);
  const [linkForm, setLinkForm] = useState<{ url: string; error: string } | null>(null);
  const insertRef = useRef<HTMLDivElement>(null);
  useOutsideClose(insertRef, insertOpen, () => setInsertOpen(false));

  const editor = useEditor({
    immediatelyRender: true,
    shouldRerenderOnTransaction: true,
    editable: !disabled,
    content: editorContent(value),
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: { openOnClick: false, autolink: true, linkOnPaste: true, protocols: ['http', 'https'] },
      }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Highlight.configure({ multicolor: false }),
      TextStyle,
      FontSize,
      TableKit.configure({ table: { resizable: false } }),
      Image.configure({ inline: false, allowBase64: false }),
      CharacterCount,
      Placeholder.configure({ placeholder: placeholder ?? '' }),
    ],
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label ?? id,
        'aria-required': required ? 'true' : 'false',
        ...(aria['aria-invalid'] ? { 'aria-invalid': 'true' } : {}),
        ...(aria['aria-describedby'] ? { 'aria-describedby': aria['aria-describedby'] } : {}),
      },
    },
    onUpdate: ({ editor: current }) => { onChangeRef.current(JSON.stringify(current.getJSON())); },
  });

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!disabled);
  }, [editor, disabled]);

  useEffect(() => {
    if (!editor) return;
    const current = JSON.stringify(editor.getJSON());
    if (value !== current) editor.commands.setContent(editorContent(value), { emitUpdate: false });
  }, [editor, value]);

  useImperativeHandle(forwarded, () => ({ focus: () => { editor?.chain().focus().run(); } }), [editor]);

  const characters = editor?.storage.characterCount.characters() ?? 0;
  const overLimit = maxLength !== undefined && characters > maxLength;
  const ariaInvalid = !!aria['aria-invalid'];
  // 可编辑节点由 tiptap 创建，超长要同步到该节点上，而不只是换个颜色
  useEffect(() => {
    if (!editor) return;
    if (overLimit) editor.view.dom.setAttribute('aria-invalid', 'true');
    else if (!ariaInvalid) editor.view.dom.removeAttribute('aria-invalid');
  }, [editor, overLimit, ariaInvalid]);
  const alignments = [
    { value: 'left', label: '左对齐', icon: icons.alignLeft },
    { value: 'center', label: '居中', icon: icons.alignCenter },
    { value: 'right', label: '右对齐', icon: icons.alignRight },
    { value: 'justify', label: '两端对齐', icon: icons.alignJustify },
  ] as const;

  function run(command: (chain: ReturnType<Editor['chain']>) => ReturnType<Editor['chain']>) {
    if (!editor || disabled) return;
    command(editor.chain().focus()).run();
  }

  function openImageForm() {
    setInsertOpen(false);
    setLinkForm(null);
    setImageForm({ url: '', alt: '', error: '' });
  }

  function insertImage() {
    if (!editor || !imageForm) return;
    const url = imageForm.url.trim();
    if (!IMAGE.test(url) || url.length > 2048) {
      setImageForm({ ...imageForm, error: '图片只支持 https 地址，长度不超过 2048。' });
      return;
    }
    editor.chain().focus().setImage({ src: url, alt: imageForm.alt.trim() || undefined }).run();
    setImageForm(null);
  }

  function openLinkForm() {
    const href = String(editor?.getAttributes('link').href ?? '');
    setImageForm(null);
    setLinkForm({ url: href, error: '' });
  }

  function applyLink() {
    if (!editor || !linkForm) return;
    const url = linkForm.url.trim();
    if (!LINK.test(url) || url.length > 2048) {
      setLinkForm({ ...linkForm, error: '链接只支持 http 或 https 地址，长度不超过 2048。' });
      return;
    }
    if (editor.state.selection.empty && !editor.isActive('link')) {
      setLinkForm({ ...linkForm, error: '请先选中要添加链接的文字。' });
      return;
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
    setLinkForm(null);
  }

  function removeLink() {
    if (!editor) return;
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    setLinkForm(null);
  }

  const fontValue = editor ? String(editor.getAttributes('textStyle').fontSize ?? '') : '';

  return <div className={`rich-text-field${disabled ? ' is-disabled' : ''}`}>
    <div className="rich-text-shell">
      <div className="rich-text-menubar">
        <Menu label="文件" disabled={disabled}>{close => <>
          <MenuItem onClick={() => { close(); window.print(); }}>打印</MenuItem>
        </>}</Menu>
        <Menu label="编辑" disabled={disabled}>{close => <>
          <MenuItem disabled={!editor?.can().undo()} onClick={() => { run(chain => chain.undo()); close(); }}>撤销</MenuItem>
          <MenuItem disabled={!editor?.can().redo()} onClick={() => { run(chain => chain.redo()); close(); }}>重做</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.selectAll()); close(); }}>全选</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.unsetAllMarks().clearNodes()); close(); }}>清除格式</MenuItem>
        </>}</Menu>
        <Menu label="插入" disabled={disabled}>{close => <>
          <MenuItem onClick={() => { close(); openImageForm(); }}>图片…</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true })); close(); }}>表格</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.setHorizontalRule()); close(); }}>分隔线</MenuItem>
          <MenuItem onClick={() => { close(); openLinkForm(); }}>链接…</MenuItem>
        </>}</Menu>
        <Menu label="格式" disabled={disabled}>{close => <>
          <MenuItem onClick={() => { run(chain => chain.toggleBold()); close(); }}>加粗</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleItalic()); close(); }}>斜体</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleUnderline()); close(); }}>下划线</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleStrike()); close(); }}>删除线</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleHighlight()); close(); }}>高亮</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleHeading({ level: 1 })); close(); }}>标题</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleBulletList()); close(); }}>无序列表</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleOrderedList()); close(); }}>有序列表</MenuItem>
          <MenuItem onClick={() => { run(chain => chain.toggleBlockquote()); close(); }}>引用</MenuItem>
          {alignments.map(item => <MenuItem key={item.value} onClick={() => { run(chain => chain.setTextAlign(item.value)); close(); }}>{item.label}</MenuItem>)}
        </>}</Menu>
        <Menu label="表格" disabled={disabled}>{close => <>
          <MenuItem onClick={() => { run(chain => chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true })); close(); }}>插入表格</MenuItem>
          <MenuItem disabled={!editor?.can().addRowBefore()} onClick={() => { run(chain => chain.addRowBefore()); close(); }}>上方插入行</MenuItem>
          <MenuItem disabled={!editor?.can().addRowAfter()} onClick={() => { run(chain => chain.addRowAfter()); close(); }}>下方插入行</MenuItem>
          <MenuItem disabled={!editor?.can().addColumnBefore()} onClick={() => { run(chain => chain.addColumnBefore()); close(); }}>左侧插入列</MenuItem>
          <MenuItem disabled={!editor?.can().addColumnAfter()} onClick={() => { run(chain => chain.addColumnAfter()); close(); }}>右侧插入列</MenuItem>
          <MenuItem disabled={!editor?.can().deleteRow()} onClick={() => { run(chain => chain.deleteRow()); close(); }}>删除当前行</MenuItem>
          <MenuItem disabled={!editor?.can().deleteColumn()} onClick={() => { run(chain => chain.deleteColumn()); close(); }}>删除当前列</MenuItem>
          <MenuItem disabled={!editor?.can().deleteTable()} onClick={() => { run(chain => chain.deleteTable()); close(); }}>删除表格</MenuItem>
          <MenuItem disabled={!editor?.can().toggleHeaderRow()} onClick={() => { run(chain => chain.toggleHeaderRow()); close(); }}>切换表头行</MenuItem>
        </>}</Menu>
      </div>

      <div className="rich-text-toolbar" role="toolbar" aria-label="格式工具栏">
        <div className="rt-group">
          <ToolbarButton label="撤销" disabled={disabled || !editor?.can().undo()} onClick={() => run(chain => chain.undo())}>{icons.undo}</ToolbarButton>
          <ToolbarButton label="重做" disabled={disabled || !editor?.can().redo()} onClick={() => run(chain => chain.redo())}>{icons.redo}</ToolbarButton>
        </div>
        <div className="rt-group">
          <label className="rt-font">
            <span aria-hidden="true">A</span>
            <select aria-label="字号" value={fontValue} disabled={disabled}
              onChange={event => {
                const size = event.target.value;
                if (size) run(chain => chain.setFontSize(size));
                else run(chain => chain.unsetFontSize());
              }}>
              <option value="">默认</option>
              {FONT_SIZES.map(size => <option key={size} value={size}>{size.replace('px', '')}</option>)}
            </select>
          </label>
          <ToolbarButton label="高亮" active={editor?.isActive('highlight')} disabled={disabled} onClick={() => run(chain => chain.toggleHighlight())}>{icons.highlight}</ToolbarButton>
        </div>
        <div className="rt-group">
          <ToolbarButton label="加粗" active={editor?.isActive('bold')} disabled={disabled} onClick={() => run(chain => chain.toggleBold())}><b>B</b></ToolbarButton>
          <ToolbarButton label="斜体" active={editor?.isActive('italic')} disabled={disabled} onClick={() => run(chain => chain.toggleItalic())}><i>I</i></ToolbarButton>
          <ToolbarButton label="下划线" active={editor?.isActive('underline')} disabled={disabled} onClick={() => run(chain => chain.toggleUnderline())}><u>U</u></ToolbarButton>
          <ToolbarButton label="删除线" active={editor?.isActive('strike')} disabled={disabled} onClick={() => run(chain => chain.toggleStrike())}><s>S</s></ToolbarButton>
        </div>
        <div className="rt-group">
          {alignments.map(item => <ToolbarButton key={item.value} label={item.label} active={editor?.isActive({ textAlign: item.value })}
            disabled={disabled} onClick={() => run(chain => chain.setTextAlign(item.value))}>{item.icon}</ToolbarButton>)}
        </div>
        <div className="rt-group">
          <ToolbarButton label="无序列表" active={editor?.isActive('bulletList')} disabled={disabled} onClick={() => run(chain => chain.toggleBulletList())}>{icons.bullet}</ToolbarButton>
          <ToolbarButton label="有序列表" active={editor?.isActive('orderedList')} disabled={disabled} onClick={() => run(chain => chain.toggleOrderedList())}>{icons.ordered}</ToolbarButton>
          <ToolbarButton label="引用" active={editor?.isActive('blockquote')} disabled={disabled} onClick={() => run(chain => chain.toggleBlockquote())}>{icons.quote}</ToolbarButton>
          <ToolbarButton label="链接" active={editor?.isActive('link')} disabled={disabled} onClick={openLinkForm}>{icons.link}</ToolbarButton>
        </div>
        <div className="rt-group rt-insert" ref={insertRef}>
          <ToolbarButton label="插入图片或表格" disabled={disabled} onClick={() => { setImageForm(null); setLinkForm(null); setInsertOpen(value => !value); }}>{icons.insert}</ToolbarButton>
          <Menu label="更多" trigger={icons.more} disabled={disabled}>{close => <>
            <MenuItem onClick={() => { run(chain => chain.setCodeBlock()); close(); }}>代码块</MenuItem>
            <MenuItem onClick={() => { run(chain => chain.setHorizontalRule()); close(); }}>分隔线</MenuItem>
            <MenuItem onClick={() => { run(chain => chain.clearNodes()); close(); }}>整段清除格式</MenuItem>
          </>}</Menu>
          {insertOpen && <div className="rt-insert-panel" role="menu" aria-label="插入">
            <button type="button" role="menuitem" aria-label="插入图片" onMouseDown={event => event.preventDefault()} onClick={openImageForm}>{icons.image}<span>图片</span></button>
            <button type="button" role="menuitem" aria-label="插入表格" onMouseDown={event => event.preventDefault()}
              onClick={() => { setInsertOpen(false); run(chain => chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true })); }}>{icons.table}<span>表格</span></button>
          </div>}
        </div>
      </div>

      {imageForm && <div className="rt-inline-form" role="group" aria-label="插入图片">
        <label>图片地址<input value={imageForm.url} placeholder="https://…" onChange={event => setImageForm({ ...imageForm, url: event.target.value })} /></label>
        <label>图片说明<input value={imageForm.alt} maxLength={300} placeholder="可留空" onChange={event => setImageForm({ ...imageForm, alt: event.target.value })} /></label>
        <div className="button-row">
          <button type="button" className="secondary" onClick={insertImage}>插入图片</button>
          <button type="button" className="quiet" onClick={() => setImageForm(null)}>取消</button>
        </div>
        {imageForm.error && <p className="form-error" role="alert">{imageForm.error}</p>}
      </div>}

      {linkForm && <div className="rt-inline-form" role="group" aria-label="添加链接">
        <label>链接地址<input value={linkForm.url} placeholder="https://…" onChange={event => setLinkForm({ ...linkForm, url: event.target.value })} /></label>
        <div className="button-row">
          <button type="button" className="secondary" onClick={applyLink}>应用链接</button>
          <button type="button" className="quiet" onClick={removeLink}>移除链接</button>
          <button type="button" className="quiet" onClick={() => setLinkForm(null)}>取消</button>
        </div>
        {linkForm.error && <p className="form-error" role="alert">{linkForm.error}</p>}
      </div>}

      <div className="rich-text-canvas" style={{ minHeight: `${rows * 24 + 24}px` }}>
        <EditorContent editor={editor} />
      </div>
    </div>
    <small className={`field-help rich-text-meta${overLimit ? ' over-limit' : ''}`}>
      {required ? '必填。' : ''}支持字号、高亮、下划线、删除线、对齐、表格与图片；{maxLength ? `最多 ${maxLength} 字，` : ''}
      <span aria-live="polite">已输入 {characters} 字。</span>{' '}
      {overLimit && <span className="over-limit-text">已超出 {characters - (maxLength ?? 0)} 字。</span>}
    </small>
  </div>;
});