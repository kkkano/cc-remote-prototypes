// 无框架零依赖的 SVG / HTML 安全内联预览组件：
// - 三重隔离：DOMParser 白名单清洗 + iframe sandbox=""（不透明源、禁脚本/表单/弹窗）+ 严格内联 CSP 禁外联资源。
// - 成品无框融入正文，桌面 hover/focus 或移动端触控按需显露「⋯ 更多 / ⛶ 放大」操作条。
// - 支持源码切换、并排对比、复制源码、SVG 复制为图片、下载文件与全屏缩放拖拽弹窗；失败时自动退回源码与报错。
import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { IconCheck, IconCode, IconCopy, IconDownload, IconMaximize, IconMore, IconX } from '../ui/Icons.tsx';

export type PreviewKind = 'svg' | 'html';

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; img-src 'none'; media-src 'none'; font-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
const HTML_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; img-src data:; media-src 'none'; font-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

const SAFE_SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath', 'defs', 'marker', 'clippath', 'mask',
  'lineargradient', 'radialgradient', 'stop', 'title', 'desc', 'style',
  'pattern', 'symbol', 'use', 'filter', 'fegaussianblur', 'feoffset',
  'femerge', 'femergenode', 'fedropshadow', 'fecolormatrix',
]);

const SAFE_HTML_TAGS = new Set([
  'html', 'head', 'body', 'div', 'span', 'p', 'br', 'hr', 'pre', 'code', 'blockquote',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'caption', 'col', 'colgroup', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'b', 'i',
  'u', 's', 'small', 'sup', 'sub', 'section', 'article', 'header', 'footer', 'main', 'aside',
  'figure', 'figcaption', 'details', 'summary', 'style', 'a', 'img', 'label', 'mark', 'time',
  'kbd', 'abbr', 'nav', 'progress', 'meter', 'ins', 'del', 'cite', 'q', 'address', 'wbr', 'data',
]);

const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/=\s]+$/i;
const FORBIDDEN_URL = /(?:javascript|vbscript|file):/i;

export interface PreviewBuildResult {
  ok: true;
  srcDoc: string;
  sanitizedMarkup: string;
  aspectRatio?: number;
  width?: number;
  height?: number;
}

export interface PreviewBuildError {
  ok: false;
  message: string;
  line?: number;
}

function cleanStyleText(css: string): string {
  // 屏蔽 @import、表达式与外部资源 url()，仅放行本地片段 url(#id)
  let out = css.replace(/\/\*[\s\S]*?\*\//g, '');
  out = out.replace(/@(?:import|font-face|charset|namespace)\b[^;]*(?:;|$)/gi, '');
  out = out.replace(/expression\s*\([^)]*\)/gi, 'none');
  out = out.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, _q, target: string) => {
    const trimmed = target.trim();
    return /^#[\w:.-]+$/.test(trimmed) ? full : 'none';
  });
  out = out.replace(/(?:https?|data|file|javascript|vbscript):/gi, 'blocked:');
  return out.replace(/<\/style/gi, '<\\/style');
}

function sanitizeSvgSubtree(el: Element, doc: Document): void {
  const tag = el.localName.toLowerCase();
  if (!SAFE_SVG_TAGS.has(tag)) {
    el.remove();
    return;
  }
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const val = attr.value.trim();
    if (name.startsWith('on')) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'href' || name === 'xlink:href') {
      if (!/^#[\w:.-]+$/.test(val)) el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'style') {
      el.setAttribute(attr.name, cleanStyleText(val));
      continue;
    }
    if (FORBIDDEN_URL.test(val) || /url\((?!\s*['"]?#[\w:.-]+['"]?\s*\))/i.test(val)) {
      el.removeAttribute(attr.name);
    }
  }
  if (tag === 'style') {
    el.textContent = cleanStyleText(el.textContent ?? '');
    return;
  }
  for (const child of [...el.children]) sanitizeSvgSubtree(child, doc);
}

function sanitizeHtmlSubtree(el: Element, doc: Document): void {
  const tag = el.localName.toLowerCase();
  if (tag === 'svg') {
    sanitizeSvgSubtree(el, doc);
    return;
  }
  if (!SAFE_HTML_TAGS.has(tag)) {
    el.remove();
    return;
  }
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const val = attr.value.trim();
    if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
      el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'style') {
      el.setAttribute(attr.name, cleanStyleText(val));
      continue;
    }
    if (name === 'href') {
      if (tag === 'a' && (/^https?:\/\//i.test(val) || /^mailto:/i.test(val) || val.startsWith('#'))) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noreferrer noopener');
      } else {
        el.removeAttribute(attr.name);
      }
      continue;
    }
    if (name === 'src') {
      if (tag === 'img' && SAFE_DATA_IMAGE.test(val)) continue;
      el.removeAttribute(attr.name);
      continue;
    }
    if (FORBIDDEN_URL.test(val)) {
      el.removeAttribute(attr.name);
    }
  }
  if (tag === 'style') {
    el.textContent = cleanStyleText(el.textContent ?? '');
    return;
  }
  for (const child of [...el.children]) sanitizeHtmlSubtree(child, doc);
}

function parseSvgSize(svg: Element): { aspectRatio?: number; width?: number; height?: number } {
  const vb = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (vb && vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0) {
    return { aspectRatio: vb[2]! / vb[3]!, width: vb[2]!, height: vb[3]! };
  }
  const w = Number.parseFloat(svg.getAttribute('width') ?? '');
  const h = Number.parseFloat(svg.getAttribute('height') ?? '');
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { aspectRatio: w / h, width: w, height: h };
  }
  return {};
}

function detectDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

/** 校验并清洗 SVG / HTML，返回可安全装入 sandbox="" iframe 的 srcDoc */
export function buildSafePreview(source: string, kind: PreviewKind, dark = false): PreviewBuildResult | PreviewBuildError {
  if (new TextEncoder().encode(source).length > MAX_PREVIEW_BYTES) {
    return { ok: false, message: '预览内容超过 2 MiB，已保留源码展示。' };
  }
  const stripped = source.replace(/<!DOCTYPE[^>]*>/gi, '').replace(/<!ENTITY[^>]*>/gi, '');
  const parser = new DOMParser();

  if (kind === 'svg') {
    const doc = parser.parseFromString(stripped, 'image/svg+xml');
    const parseErr = doc.querySelector('parsererror');
    if (parseErr) {
      const rawMsg = parseErr.textContent?.replace(/\s+/g, ' ').trim() || 'SVG XML 语法无效';
      const lineMatch = /line\s+(\d+)/i.exec(rawMsg);
      const concise = rawMsg
        .replace(/^This page contains the following errors:\s*/i, '')
        .replace(/\s*Below is a rendering of the page up to the first error\.?$/i, '')
        .trim();
      return { ok: false, message: (concise || rawMsg).slice(0, 140), ...(lineMatch ? { line: Number(lineMatch[1]) } : {}) };
    }
    const root = doc.documentElement;
    if (!root || root.localName.toLowerCase() !== 'svg') {
      return { ok: false, message: '根节点必须是 <svg> 元素。' };
    }
    sanitizeSvgSubtree(root, doc);
    if (!root.hasAttribute('xmlns')) root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const size = parseSvgSize(root);
    const serialized = new XMLSerializer().serializeToString(root);
    const fg = dark ? '#f4f4f5' : '#141416';
    const scheme = dark ? 'dark' : 'light';
    // SVG 作为 <img> blob URL 渲染时无法继承宿主 currentColor，替换为当前主题前景色（零脚本/零外联隔离由浏览器原生保障）
    const imgMarkup = serialized.replace(/\bcurrentColor\b/g, fg);
    const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="${scheme}"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><style>:root{color-scheme:${scheme};background:transparent;}*{box-sizing:border-box;}html,body{margin:0;padding:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:transparent;color:${fg};overflow:hidden;font-family:system-ui,-apple-system,sans-serif;}svg{width:100%;height:100%;max-width:100%;max-height:100%;display:block;}</style></head><body>${serialized}</body></html>`;
    return { ok: true, srcDoc, sanitizedMarkup: imgMarkup, ...size };
  }

  const doc = parser.parseFromString(stripped, 'text/html');
  for (const child of [...doc.head.children]) sanitizeHtmlSubtree(child, doc);
  for (const child of [...doc.body.children]) sanitizeHtmlSubtree(child, doc);
  const headStyles = [...doc.head.querySelectorAll('style')].map((s) => s.outerHTML).join('\n');
  const bodyHtml = doc.body.innerHTML;
  const fg = dark ? '#f4f4f5' : '#141416';
  const muted = dark ? '#a1a1aa' : '#52525b';
  const scheme = dark ? 'dark' : 'light';
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="${scheme}"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"><style>:root{color-scheme:${scheme};background:transparent;}*{box-sizing:border-box;}html,body{margin:0;padding:4px 0;background:transparent;color:${fg};font:14px/1.55 system-ui,-apple-system,sans-serif;}a{color:${fg};}p,li{color:inherit;}small{color:${muted};}img{max-width:100%;height:auto;border-radius:8px;}</style>${headStyles}</head><body>${bodyHtml}</body></html>`;
  return { ok: true, srcDoc, sanitizedMarkup: bodyHtml };
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function copySvgAsPng(markup: string, width = 800, height = 500): Promise<void> {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    throw new Error('当前浏览器不支持直接复制图片，请使用下载功能');
  }
  const svgBlob = new Blob([markup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('SVG 渲染为图片失败'));
      img.src = url;
    });
    const scale = 2;
    const w = Math.max(200, Math.min(2400, Math.round(width)));
    const h = Math.max(120, Math.min(1800, Math.round(height)));
    const canvas = document.createElement('canvas');
    canvas.width = w * scale;
    canvas.height = h * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('画布不可用');
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, w, h);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('生成 PNG 失败'))), 'image/png');
    });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export const InlinePreview = memo(function InlinePreview({
  kind,
  code,
  lang,
  renderSource,
  onNotify,
}: {
  kind: PreviewKind;
  code: string;
  lang: string;
  renderSource: (highlightLine?: number) => ReactNode;
  onNotify?: (level: 'info' | 'warn' | 'error', text: string) => void;
}) {
  const [dark, setDark] = useState(detectDarkTheme);
  const [retryKey, setRetryKey] = useState(0);
  const [mode, setMode] = useState<'preview' | 'source' | 'split'>('preview');
  const [menuOpen, setMenuOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'preview' | 'source' | 'split'>('preview');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [copied, setCopied] = useState(false);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);

  // 跟随宿主浅色 / 深色主题切换
  useEffect(() => {
    const mo = new MutationObserver(() => setDark(detectDarkTheme()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onMq = () => setDark(detectDarkTheme());
    mq?.addEventListener?.('change', onMq);
    return () => {
      mo.disconnect();
      mq?.removeEventListener?.('change', onMq);
    };
  }, []);

  // 点击外部或按 Escape 关闭「⋯」菜单并恢复焦点
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenuOpen(false);
        moreBtnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen]);

  // 按 Escape 关闭全屏预览弹窗并恢复焦点
  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setModalOpen(false);
        expandBtnRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [modalOpen]);

  const built = useMemo(() => buildSafePreview(code, kind, dark), [code, kind, dark, retryKey]);

  // SVG 通过 <img> 加载清洗后的 blob URL：原生禁脚本/禁外联，且避免移动端高 DPR 下 sandbox OOPIF 缩放错位
  const svgBlobUrl = useMemo(() => {
    if (kind !== 'svg' || !built.ok || typeof URL === 'undefined' || typeof Blob === 'undefined') return null;
    return URL.createObjectURL(new Blob([built.sanitizedMarkup], { type: 'image/svg+xml;charset=utf-8' }));
  }, [kind, built]);

  useEffect(() => {
    if (!svgBlobUrl) return;
    return () => URL.revokeObjectURL(svgBlobUrl);
  }, [svgBlobUrl]);

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      setMenuOpen(false);
    } catch {
      onNotify?.('warn', '无法直接访问剪贴板，请切到源码长按复制');
    }
  };

  const handleCopyImage = async () => {
    if (!built.ok || kind !== 'svg') return;
    setMenuOpen(false);
    try {
      await copySvgAsPng(built.sanitizedMarkup, built.width, built.height);
      onNotify?.('info', '已复制图片到剪贴板');
    } catch (e) {
      onNotify?.('warn', (e as Error).message);
    }
  };

  const handleDownload = () => {
    setMenuOpen(false);
    const mime = kind === 'svg' ? 'image/svg+xml;charset=utf-8' : 'text/html;charset=utf-8';
    const ext = kind === 'svg' ? 'svg' : 'html';
    const content = built.ok ? (kind === 'svg' ? built.sanitizedMarkup : code) : code;
    downloadBlob(new Blob([content], { type: mime }), `preview.${ext}`);
  };

  const openModal = (initialMode: 'preview' | 'source' | 'split' = 'preview') => {
    setMenuOpen(false);
    setModalMode(initialMode);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setModalOpen(true);
  };

  const onStageDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || zoom <= 1) return;
    dragRef.current = { x: e.clientX, y: e.clientY, ox: pan.x, oy: pan.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onStageMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    setPan({ x: d.ox + (e.clientX - d.x), y: d.oy + (e.clientY - d.y) });
  };
  const onStageUp = () => {
    dragRef.current = null;
  };

  // 解析失败：保留原始源码 + 清晰错误提示 + 重试入口
  if (!built.ok) {
    return (
      <div className="pv-fallback">
        <div className="pv-err-bar" role="alert">
          <span className="truncate">
            {lang.toUpperCase()} 预览失败{built.line ? `（第 ${built.line} 行）` : ''}：{built.message}
          </span>
          <button type="button" className="pv-err-retry" onClick={() => setRetryKey((k) => k + 1)}>
            重试
          </button>
        </div>
        {renderSource(built.line)}
      </div>
    );
  }

  const inlineHeight =
    kind === 'svg'
      ? built.aspectRatio
        ? `${Math.max(110, Math.min(300, Math.round(350 / built.aspectRatio)))}px`
        : '200px'
      : '150px';

  const visualEl = (height: string) =>
    kind === 'svg' && svgBlobUrl ? (
      <img
        className="pv-svg-img"
        src={svgBlobUrl}
        alt="SVG 内联预览"
        draggable={false}
        style={{ maxHeight: height }}
      />
    ) : (
      <iframe
        key={dark ? 'dark' : 'light'}
        className="pv-frame"
        sandbox=""
        referrerPolicy="no-referrer"
        title={`${kind.toUpperCase()} 内联预览`}
        srcDoc={built.srcDoc}
        style={{ height, colorScheme: dark ? 'dark' : 'light' }}
      />
    );

  return (
    <>
      <div
        className={`pv-wrap pv-mode-${mode}`}
        data-menu-open={menuOpen ? '' : undefined}
        data-preview-kind={kind}
      >
        <div className="pv-bar" ref={menuWrapRef}>
          <button
            ref={moreBtnRef}
            type="button"
            className="pv-btn"
            aria-label="预览选项"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <IconMore size={15} />
          </button>
          <button
            ref={expandBtnRef}
            type="button"
            className="pv-btn"
            aria-label="放大预览"
            onClick={() => openModal(mode)}
          >
            <IconMaximize size={13} />
          </button>
          {menuOpen && (
            <div className="pv-menu" role="menu" aria-label="预览操作菜单">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setMode((m) => (m === 'source' ? 'preview' : 'source'));
                }}
              >
                <IconCode size={14} />
                <span>{mode === 'source' ? '返回预览' : '查看源码'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setMode((m) => (m === 'split' ? 'preview' : 'split'));
                }}
              >
                <IconMaximize size={13} />
                <span>{mode === 'split' ? '仅看预览' : '并排对比'}</span>
              </button>
              <button type="button" role="menuitem" onClick={() => void copySource()}>
                {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                <span>{copied ? '已复制源码' : '复制源码'}</span>
              </button>
              {kind === 'svg' && (
                <button type="button" role="menuitem" onClick={() => void handleCopyImage()}>
                  <IconCopy size={14} />
                  <span>复制为图片</span>
                </button>
              )}
              <button type="button" role="menuitem" onClick={handleDownload}>
                <IconDownload size={14} />
                <span>下载 .{kind}</span>
              </button>
            </div>
          )}
        </div>

        {mode === 'preview' && <div className="pv-stage">{visualEl(inlineHeight)}</div>}
        {mode === 'source' && <div className="pv-source-only">{renderSource()}</div>}
        {mode === 'split' && (
          <div className="pv-split">
            <div className="pv-stage">{visualEl(inlineHeight)}</div>
            <div className="pv-split-src">{renderSource()}</div>
          </div>
        )}
      </div>

      {modalOpen && (
        <div
          className="pv-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`${kind.toUpperCase()} 全屏预览`}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setModalOpen(false);
              expandBtnRef.current?.focus();
            }
          }}
        >
          <div className="pv-modal">
            <header className="pv-modal-head">
              <div className="pv-modal-tabs" role="tablist" aria-label="视图模式">
                {(['preview', 'source', 'split'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={modalMode === tab}
                    className={modalMode === tab ? 'active' : undefined}
                    onClick={() => setModalMode(tab)}
                  >
                    {tab === 'preview' ? '预览' : tab === 'source' ? '源码' : '并排'}
                  </button>
                ))}
              </div>
              {modalMode !== 'source' && (
                <div className="pv-zoom-bar">
                  <button type="button" aria-label="缩小" onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}>
                    −
                  </button>
                  <button
                    type="button"
                    className="pv-zoom-val mono"
                    aria-label="适应窗口"
                    onClick={() => {
                      setZoom(1);
                      setPan({ x: 0, y: 0 });
                    }}
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button type="button" aria-label="放大" onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}>
                    +
                  </button>
                </div>
              )}
              <button
                type="button"
                className="pv-modal-close"
                aria-label="关闭全屏预览"
                onClick={() => {
                  setModalOpen(false);
                  expandBtnRef.current?.focus();
                }}
              >
                <IconX size={16} />
              </button>
            </header>

            <div className={`pv-modal-body mode-${modalMode}`}>
              {modalMode !== 'source' && (
                <div
                  className="pv-modal-stage"
                  onPointerDown={onStageDown}
                  onPointerMove={onStageMove}
                  onPointerUp={onStageUp}
                  onPointerCancel={onStageUp}
                >
                  <div
                    className="pv-modal-canvas"
                    style={{
                      transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                      width: kind === 'svg' ? 'min(92vw, 760px)' : 'min(92vw, 860px)',
                    }}
                  >
                    {visualEl(kind === 'svg' ? '62vh' : '66vh')}
                  </div>
                </div>
              )}
              {modalMode !== 'preview' && <div className="pv-modal-source">{renderSource()}</div>}
            </div>
          </div>
        </div>
      )}
    </>
  );
});
