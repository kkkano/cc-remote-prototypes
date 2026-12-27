// 参考 Kettu 的高质量安全 Markdown 渲染器（基于 marked GFM AST 纯 React 渲染，零 dangerouslySetInnerHTML）：
// 支持流式未闭合语法补全、语法高亮代码块（含自动换行/复制）、现代无竖线表格（含对齐与复制）、
// GitHub Alerts（[!NOTE]/[!TIP]/[!IMPORTANT]/[!WARNING]/[!CAUTION]）、GFM 任务列表、嵌套列表与 <kbd> 按键胶囊。
import { Lexer, type Token, type Tokens } from 'marked';
import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import {
  IconAlertOctagon,
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconInfo,
  IconLightbulb,
  IconWrap,
} from '../ui/Icons.tsx';
import { highlightCode } from './codeHighlight.ts';
import { InlinePreview, type PreviewKind } from './InlinePreview.tsx';

type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const ALERT_META: Record<AlertKind, { label: string; icon: () => ReactNode }> = {
  note: { label: '说明', icon: () => <IconInfo size={14} /> },
  tip: { label: '提示', icon: () => <IconLightbulb size={14} /> },
  important: { label: '重要', icon: () => <IconInfo size={14} /> },
  warning: { label: '注意', icon: () => <IconAlertTriangle size={14} /> },
  caution: { label: '警告', icon: () => <IconAlertOctagon size={14} /> },
};

const SHELL_LANGS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat']);

/** 流式输出时自动补全未闭合的围栏代码块、行内反引号与加粗/删除线，避免半截语法闪烁 */
export function stabilizeStreamingMarkdown(raw: string): string {
  const src = raw.replace(/\r\n/g, '\n');
  let out = src;

  // 检查是否处于未闭合的围栏代码块（``` 或 ~~~）
  let openFence: string | null = null;
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!openFence) {
      const m = /^(`{3,}|~{3,})/.exec(trimmed);
      if (m) openFence = m[1]!;
    } else if (trimmed.startsWith(openFence[0]!.repeat(openFence.length)) && /^[`~]+\s*$/.test(trimmed)) {
      openFence = null;
    }
  }
  if (openFence) {
    return `${out}\n${openFence}`;
  }

  // 检查最后一段非代码区中未闭合的行内反引号 / 粗体 / 删除线
  const tailIdx = out.lastIndexOf('\n\n');
  const tail = tailIdx >= 0 ? out.slice(tailIdx + 2) : out;
  const ticks = (tail.match(/`/g) ?? []).length;
  if (ticks % 2 === 1) {
    out += '`';
  } else {
    const cleaned = tail.replace(/`[^`]*`/g, '');
    const bolds = (cleaned.match(/\*\*/g) ?? []).length;
    if (bolds % 2 === 1) out += '**';
    const strikes = (cleaned.match(/~~/g) ?? []).length;
    if (strikes % 2 === 1) out += '~~';
  }
  return out;
}

function safeHref(href: string | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || trimmed.startsWith('#')) return trimmed;
  return null;
}

function safeImageSrc(src: string | undefined): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('blob:')) return trimmed;
  return null;
}

/** 将表格 token 转回 Markdown 源码，便于一键复制 */
function tableToMarkdown(token: Tokens.Table): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
  const header = `| ${token.header.map((c) => esc(c.text)).join(' | ')} |`;
  const sep = `| ${token.align.map((a) => (a === 'center' ? ':---:' : a === 'right' ? '---:' : '---')).join(' | ')} |`;
  const rows = token.rows.map((r) => `| ${r.map((c) => esc(c.text)).join(' | ')} |`);
  return [header, sep, ...rows].join('\n');
}

/** 判断流式文本尾部是否停留在未闭合围栏代码块内 */
export function hasUnclosedFence(raw: string): boolean {
  let openFence: string | null = null;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!openFence) {
      const m = /^(`{3,}|~{3,})/.exec(trimmed);
      if (m) openFence = m[1]!;
    } else if (trimmed.startsWith(openFence[0]!.repeat(openFence.length)) && /^[`~]+\s*$/.test(trimmed)) {
      openFence = null;
    }
  }
  return openFence !== null;
}

function previewKindOf(lang: string, code: string): PreviewKind | null {
  const norm = lang.trim().toLowerCase();
  if (norm === 'svg') return 'svg';
  if (norm === 'html' || norm === 'htm') return 'html';
  if (norm === 'xml' && /^\s*<svg[\s>]/i.test(code)) return 'svg';
  return null;
}

const CodeBlock = memo(function CodeBlock({
  lang,
  code,
  incomplete = false,
  onNotify,
}: {
  lang: string;
  code: string;
  incomplete?: boolean;
  onNotify?: (level: 'info' | 'warn' | 'error', text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const normLang = lang.trim().toLowerCase();
  const isSingleLineShell = SHELL_LANGS.has(normLang) && !code.includes('\n') && code.length <= 120;
  const tokens = useMemo(() => highlightCode(code, lang), [code, lang]);
  const previewKind = !incomplete ? previewKindOf(normLang, code) : null;

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 非安全上下文忽略
    }
  }, [code]);

  const renderSourceBlock = useCallback((errorLine?: number) => (
    <div className={`md-code-block${wrap ? ' is-wrap' : ''}`}>
      <div className="md-code-head">
        <span className="md-code-lang">{lang || 'text'}</span>
        <span className="md-code-acts">
          <button
            type="button"
            className={`md-copy-btn${wrap ? ' active' : ''}`}
            onClick={() => setWrap((w) => !w)}
            aria-label={wrap ? '取消自动换行' : '自动换行'}
            aria-pressed={wrap}
            title={wrap ? '取消自动换行' : '自动换行'}
          >
            <IconWrap size={13} />
          </button>
          <button type="button" className="md-copy-btn" onClick={() => void copy()} aria-label="复制代码">
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </span>
      </div>
      <pre>
        <code className="mono">
          {errorLine !== undefined
            ? code.split('\n').map((ln, idx) => (
                <span key={idx} className={idx === errorLine - 1 ? 'pv-err-line' : undefined}>
                  {ln}
                  {idx < code.split('\n').length - 1 ? '\n' : ''}
                </span>
              ))
            : tokens.map((t, i) => (
                <span key={i} className={t.kind === 'plain' ? undefined : `tok-${t.kind}`}>
                  {t.text}
                </span>
              ))}
        </code>
      </pre>
    </div>
  ), [wrap, lang, copy, copied, code, tokens]);

  if (isSingleLineShell) {
    return (
      <div className="md-cmd-bar">
        <span className="md-cmd-prompt" aria-hidden="true">$</span>
        <code className="md-cmd-code mono">
          {tokens.map((t, i) => (
            <span key={i} className={t.kind === 'plain' ? undefined : `tok-${t.kind}`}>
              {t.text}
            </span>
          ))}
        </code>
        <button type="button" className="md-icon-btn" onClick={() => void copy()} aria-label="复制命令" title="复制命令">
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        </button>
      </div>
    );
  }

  if (previewKind) {
    return <InlinePreview kind={previewKind} code={code} lang={lang} renderSource={renderSourceBlock} onNotify={onNotify} />;
  }

  return renderSourceBlock();
});

const TableBlock = memo(function TableBlock({ token }: { token: Tokens.Table }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(tableToMarkdown(token));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 忽略剪贴板受限场景
    }
  };
  return (
    <div className="md-table-frame">
      <div className="md-table-tools">
        <button type="button" className="md-copy-btn" onClick={() => void copy()} aria-label="复制表格">
          {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          <span>{copied ? '已复制' : '复制表格'}</span>
        </button>
      </div>
      <div className="md-table-wrap">
        <table>
          <thead>
            <tr>
              {token.header.map((cell, ci) => (
                <th key={ci} style={token.align[ci] ? { textAlign: token.align[ci]! } : undefined}>
                  {renderInlineTokens(cell.tokens)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {token.rows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => (
                  <td key={ci} style={token.align[ci] ? { textAlign: token.align[ci]! } : undefined}>
                    {renderInlineTokens(cell.tokens)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
});

/** 安全渲染极少量无害行内 HTML 标签（<kbd> / <br> / <sub> / <sup>），其余回退纯文本 */
function renderInlineHtml(raw: string, key: number): ReactNode {
  const kbd = /^<kbd>([\s\S]*?)<\/kbd>$/i.exec(raw.trim());
  if (kbd) return <kbd key={key} className="md-kbd">{kbd[1]}</kbd>;
  if (/^<br\s*\/?>$/i.test(raw.trim())) return <br key={key} />;
  return raw;
}

function renderInlineTokens(tokens: Token[] | undefined): ReactNode[] {
  if (!tokens?.length) return [];
  const out: ReactNode[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;

    // 合并被 lexer 拆开的 <kbd>...</kbd> 序列
    if (t.type === 'html' && /^<kbd>$/i.test(t.raw.trim())) {
      const inner: ReactNode[] = [];
      let closed = false;
      let j = i + 1;
      for (; j < tokens.length; j++) {
        const nt = tokens[j]!;
        if (nt.type === 'html' && /^<\/kbd>$/i.test(nt.raw.trim())) {
          closed = true;
          break;
        }
        inner.push(nt.raw);
      }
      if (closed) {
        out.push(<kbd key={i} className="md-kbd">{inner.join('')}</kbd>);
        i = j;
        continue;
      }
    }

    switch (t.type) {
      case 'text': {
        const tt = t as Tokens.Text;
        out.push(tt.tokens ? <Fragment key={i}>{renderInlineTokens(tt.tokens)}</Fragment> : tt.text);
        break;
      }
      case 'escape':
        out.push((t as Tokens.Escape).text);
        break;
      case 'codespan':
        out.push(
          <code key={i} className="md-inline-code">
            {(t as Tokens.Codespan).text}
          </code>,
        );
        break;
      case 'strong':
        out.push(<strong key={i}>{renderInlineTokens((t as Tokens.Strong).tokens)}</strong>);
        break;
      case 'em':
        out.push(<em key={i}>{renderInlineTokens((t as Tokens.Em).tokens)}</em>);
        break;
      case 'del':
        out.push(<del key={i}>{renderInlineTokens((t as Tokens.Del).tokens)}</del>);
        break;
      case 'br':
        out.push(<br key={i} />);
        break;
      case 'link': {
        const lt = t as Tokens.Link;
        const href = safeHref(lt.href);
        if (!href) {
          out.push(<span key={i}>{renderInlineTokens(lt.tokens)}</span>);
        } else {
          out.push(
            <a key={i} href={href} title={lt.title ?? undefined} target="_blank" rel="noreferrer noopener" className="md-link">
              {renderInlineTokens(lt.tokens)}
            </a>,
          );
        }
        break;
      }
      case 'image': {
        const it = t as Tokens.Image;
        const src = safeImageSrc(it.href);
        if (src) {
          out.push(<img key={i} src={src} alt={it.text} title={it.title ?? undefined} className="md-img" loading="lazy" />);
        } else if (it.text) {
          out.push(<span key={i} className="md-img-alt">[{it.text}]</span>);
        }
        break;
      }
      case 'html':
        out.push(renderInlineHtml(t.raw, i));
        break;
      default:
        out.push(t.raw);
        break;
    }
  }
  return out;
}

/** 识别 GitHub Alerts 语法（> [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION]） */
function extractAlert(bq: Tokens.Blockquote): { kind: AlertKind; bodyTokens: Token[] } | null {
  const first = bq.tokens[0];
  if (!first || first.type !== 'paragraph') return null;
  const p = first as Tokens.Paragraph;
  const m = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\n|$)/i.exec(p.text);
  if (!m) return null;
  const kind = m[1]!.toLowerCase() as AlertKind;
  const restText = p.text.slice(m[0].length);
  const restBlocks = bq.tokens.slice(1);
  if (!restText.trim()) return { kind, bodyTokens: restBlocks };
  const reparsed = Lexer.lex(restText, { gfm: true, breaks: true });
  return { kind, bodyTokens: [...reparsed, ...restBlocks] };
}

function renderBlockTokens(
  tokens: Token[],
  trailingUnclosed = false,
  onNotify?: (level: 'info' | 'warn' | 'error', text: string) => void,
): ReactNode[] {
  const out: ReactNode[] = [];
  let lastCodeIdx = -1;
  if (trailingUnclosed) {
    for (let k = tokens.length - 1; k >= 0; k--) {
      if (tokens[k]!.type === 'code') {
        lastCodeIdx = k;
        break;
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    switch (t.type) {
      case 'space':
        break;
      case 'heading': {
        const ht = t as Tokens.Heading;
        const inner = renderInlineTokens(ht.tokens);
        if (ht.depth === 1) out.push(<h1 key={i}>{inner}</h1>);
        else if (ht.depth === 2) out.push(<h2 key={i}>{inner}</h2>);
        else if (ht.depth === 3) out.push(<h3 key={i}>{inner}</h3>);
        else if (ht.depth === 4) out.push(<h4 key={i}>{inner}</h4>);
        else if (ht.depth === 5) out.push(<h5 key={i}>{inner}</h5>);
        else out.push(<h6 key={i}>{inner}</h6>);
        break;
      }
      case 'paragraph':
        out.push(<p key={i}>{renderInlineTokens((t as Tokens.Paragraph).tokens)}</p>);
        break;
      case 'text': {
        const tt = t as Tokens.Text;
        out.push(
          <span key={i} className="md-tight-text">
            {tt.tokens ? renderInlineTokens(tt.tokens) : tt.text}
          </span>,
        );
        break;
      }
      case 'code': {
        const ct = t as Tokens.Code;
        const lang = (ct.lang ?? '').trim().split(/\s+/)[0] ?? '';
        out.push(<CodeBlock key={i} lang={lang} code={ct.text} incomplete={i === lastCodeIdx} onNotify={onNotify} />);
        break;
      }
      case 'blockquote': {
        const bq = t as Tokens.Blockquote;
        const alert = extractAlert(bq);
        if (alert) {
          const meta = ALERT_META[alert.kind];
          out.push(
            <div key={i} className={`md-alert md-alert-${alert.kind}`} role="note">
              <div className="md-alert-title">
                {meta.icon()}
                <span>{meta.label}</span>
              </div>
              <div className="md-alert-body">{renderBlockTokens(alert.bodyTokens, false, onNotify)}</div>
            </div>,
          );
        } else {
          out.push(<blockquote key={i}>{renderBlockTokens(bq.tokens, false, onNotify)}</blockquote>);
        }
        break;
      }
      case 'hr':
        out.push(<hr key={i} />);
        break;
      case 'table':
        out.push(<TableBlock key={i} token={t as Tokens.Table} />);
        break;
      case 'list': {
        const lt = t as Tokens.List;
        const hasTask = lt.items.some((item) => item.task);
        const listItems = lt.items.map((item, idx) => (
          <li key={idx} className={item.task ? `md-task-item${item.checked ? ' checked' : ''}` : undefined}>
            {item.task && (
              <span className={`md-task-box${item.checked ? ' checked' : ''}`} aria-hidden="true">
                {item.checked && <IconCheck size={10} />}
              </span>
            )}
            <div className="md-li-body">{renderBlockTokens(item.tokens, false, onNotify)}</div>
          </li>
        ));
        if (lt.ordered) {
          out.push(
            <ol key={i} start={typeof lt.start === 'number' && lt.start !== 1 ? lt.start : undefined} className={hasTask ? 'md-task-list' : undefined}>
              {listItems}
            </ol>,
          );
        } else {
          out.push(
            <ul key={i} className={hasTask ? 'md-task-list' : undefined}>
              {listItems}
            </ul>,
          );
        }
        break;
      }
      case 'html': {
        const raw = t.raw.trim();
        if (raw) out.push(<p key={i}>{renderInlineHtml(raw, i)}</p>);
        break;
      }
      default:
        if ('raw' in t && typeof t.raw === 'string' && t.raw.trim()) {
          out.push(<p key={i}>{t.raw}</p>);
        }
        break;
    }
  }
  return out;
}

const MD_LEX_CACHE_MAX = 160;
const MD_LEX_CACHE_LIMIT = 65_536;
const mdLexCache = new Map<string, Token[]>();

function lexCached(text: string): Token[] {
  if (text.length > MD_LEX_CACHE_LIMIT) return Lexer.lex(text.replace(/\r\n/g, '\n'), { gfm: true, breaks: true });
  const hit = mdLexCache.get(text);
  if (hit) {
    mdLexCache.delete(text);
    mdLexCache.set(text, hit);
    return hit;
  }
  const tokens = Lexer.lex(text.replace(/\r\n/g, '\n'), { gfm: true, breaks: true });
  if (mdLexCache.size >= MD_LEX_CACHE_MAX) {
    const oldest = mdLexCache.keys().next().value;
    if (oldest !== undefined) mdLexCache.delete(oldest);
  }
  mdLexCache.set(text, tokens);
  return tokens;
}

export const MarkdownView = memo(function MarkdownView({
  text,
  streaming = false,
  className,
  onNotify,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
  onNotify?: (level: 'info' | 'warn' | 'error', text: string) => void;
}) {
  const { tokens, trailingUnclosed } = useMemo(() => {
    if (!streaming) return { tokens: lexCached(text), trailingUnclosed: false };
    const unclosed = hasUnclosedFence(text);
    const prepared = stabilizeStreamingMarkdown(text);
    return { tokens: Lexer.lex(prepared, { gfm: true, breaks: true }), trailingUnclosed: unclosed };
  }, [text, streaming]);

  const rendered = useMemo(
    () => renderBlockTokens(tokens, trailingUnclosed, onNotify),
    [tokens, trailingUnclosed, onNotify],
  );

  return (
    <div className={className ? `md ${className}` : 'md'} data-streaming={streaming ? '' : undefined}>
      {rendered}
    </div>
  );
});
