// 轻量零重型依赖的代码语法高亮分词器（纯 Token 输出，供 React 安全渲染）。
// 适配浅色/深色黑白极简主题的低饱和高可读语法着色。

export type SyntaxKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'type' | 'fn' | 'prop' | 'op' | 'diff-add' | 'diff-del' | 'diff-hunk';

export interface SyntaxToken {
  kind: SyntaxKind;
  text: string;
}

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements',
  'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'private', 'protected', 'public',
  'readonly', 'return', 'satisfies', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type',
  'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'as', 'keyof', 'infer', 'namespace',
]);

const PY_KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
  'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None',
  'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield', 'match', 'case',
]);

const SH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'function',
  'return', 'local', 'export', 'unset', 'readonly', 'set', 'echo', 'printf', 'cd', 'pwd', 'exit', 'true', 'false',
  'sudo', 'npm', 'pnpm', 'yarn', 'npx', 'git', 'node', 'python', 'python3', 'docker', 'curl', 'rg', 'grep', 'sed', 'awk',
]);

const RUST_GO_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'chan', 'const', 'continue', 'crate', 'default', 'defer', 'else', 'enum',
  'extern', 'fallthrough', 'false', 'fn', 'for', 'func', 'go', 'goto', 'if', 'impl', 'import', 'in', 'interface',
  'let', 'loop', 'map', 'match', 'mod', 'move', 'mut', 'nil', 'package', 'pub', 'range', 'ref', 'return', 'select',
  'self', 'Self', 'static', 'struct', 'super', 'switch', 'trait', 'true', 'type', 'unsafe', 'use', 'var', 'where', 'while',
]);

const SQL_KEYWORDS = new Set([
  'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'alter',
  'drop', 'index', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group', 'by', 'order', 'asc', 'desc', 'limit',
  'offset', 'and', 'or', 'not', 'null', 'is', 'in', 'as', 'distinct', 'having', 'union', 'all', 'case', 'when', 'then', 'else', 'end', 'true', 'false',
]);

function normalizeLang(raw: string): string {
  const l = raw.trim().toLowerCase();
  if (['ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs'].includes(l)) return 'js';
  if (['py', 'python'].includes(l)) return 'py';
  if (['sh', 'bash', 'zsh', 'shell', 'console', 'ps1', 'powershell', 'pwsh', 'cmd', 'bat'].includes(l)) return 'sh';
  if (['json', 'jsonc', 'jsonl'].includes(l)) return 'json';
  if (['yml', 'yaml', 'toml', 'ini'].includes(l)) return 'yaml';
  if (['go', 'golang', 'rs', 'rust', 'c', 'cpp', 'cc', 'h', 'hpp', 'java', 'kt', 'cs', 'swift'].includes(l)) return 'cfamily';
  if (['sql', 'postgres', 'postgresql', 'sqlite', 'mysql'].includes(l)) return 'sql';
  if (['css', 'scss', 'less'].includes(l)) return 'css';
  if (['html', 'htm', 'xml', 'svg', 'vue', 'svelte'].includes(l)) return 'xml';
  if (['diff', 'patch'].includes(l)) return 'diff';
  return 'plain';
}

function highlightDiff(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = code.split('\n');
  lines.forEach((line, idx) => {
    const suffix = idx < lines.length - 1 ? '\n' : '';
    if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('+++') || line.startsWith('---')) {
      tokens.push({ kind: 'diff-hunk', text: line + suffix });
    } else if (line.startsWith('+')) {
      tokens.push({ kind: 'diff-add', text: line + suffix });
    } else if (line.startsWith('-')) {
      tokens.push({ kind: 'diff-del', text: line + suffix });
    } else {
      tokens.push({ kind: 'plain', text: line + suffix });
    }
  });
  return tokens;
}

function highlightJson(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\/\/[^\n]*)/g;
  let last = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m.index > last) out.push({ kind: 'plain', text: code.slice(last, m.index) });
    if (m[1]) {
      out.push({ kind: m[2] ? 'prop' : 'string', text: m[1] });
      if (m[2]) out.push({ kind: 'plain', text: m[2] });
    } else if (m[3]) {
      out.push({ kind: 'keyword', text: m[3] });
    } else if (m[4]) {
      out.push({ kind: 'number', text: m[4] });
    } else if (m[5]) {
      out.push({ kind: 'comment', text: m[5] });
    }
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push({ kind: 'plain', text: code.slice(last) });
  return out;
}

function highlightYaml(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const re = /(#[^\n]*)|^(\s*[\w.-]+)(\s*:)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b(?:true|false|null|yes|no)\b)|(-?\b\d+(?:\.\d+)?\b)/gm;
  let last = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m.index > last) out.push({ kind: 'plain', text: code.slice(last, m.index) });
    if (m[1]) out.push({ kind: 'comment', text: m[1] });
    else if (m[2]) {
      out.push({ kind: 'prop', text: m[2] });
      out.push({ kind: 'plain', text: m[3] ?? '' });
    } else if (m[4]) out.push({ kind: 'string', text: m[4] });
    else if (m[5]) out.push({ kind: 'keyword', text: m[5] });
    else if (m[6]) out.push({ kind: 'number', text: m[6] });
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push({ kind: 'plain', text: code.slice(last) });
  return out;
}

function highlightXml(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const re = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][\w:-]*)|(\s+[A-Za-z_:][\w:.-]*)(=)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\/?>)/g;
  let last = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m.index > last) out.push({ kind: 'plain', text: code.slice(last, m.index) });
    if (m[1]) out.push({ kind: 'comment', text: m[1] });
    else if (m[2]) out.push({ kind: 'keyword', text: m[2] });
    else if (m[3]) {
      out.push({ kind: 'prop', text: m[3] });
      out.push({ kind: 'op', text: m[4] ?? '=' });
    } else if (m[5]) out.push({ kind: 'string', text: m[5] });
    else if (m[6]) out.push({ kind: 'keyword', text: m[6] });
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push({ kind: 'plain', text: code.slice(last) });
  return out;
}

function highlightCss(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const re = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-z-]+)|(--[\w-]+)|([a-z-]+)(\s*:)|(#(?:[0-9a-fA-F]{3,8})\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|dvh|ms|s|deg)?\b)/g;
  let last = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m.index > last) out.push({ kind: 'plain', text: code.slice(last, m.index) });
    if (m[1]) out.push({ kind: 'comment', text: m[1] });
    else if (m[2]) out.push({ kind: 'string', text: m[2] });
    else if (m[3]) out.push({ kind: 'keyword', text: m[3] });
    else if (m[4]) out.push({ kind: 'type', text: m[4] });
    else if (m[5]) {
      out.push({ kind: 'prop', text: m[5] });
      out.push({ kind: 'plain', text: m[6] ?? ':' });
    } else if (m[7]) out.push({ kind: 'number', text: m[7] });
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push({ kind: 'plain', text: code.slice(last) });
  return out;
}

function highlightGeneric(code: string, lang: 'js' | 'py' | 'sh' | 'cfamily' | 'sql'): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const hashComments = lang === 'py' || lang === 'sh';
  const sqlComments = lang === 'sql';
  const commentPattern = hashComments
    ? '#[^\\n]*'
    : sqlComments
      ? '--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/'
      : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/';
  const stringPattern = lang === 'py'
    ? '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\''
    : '`(?:\\\\.|[^`\\\\])*`|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'';
  const varPattern = lang === 'sh' ? '\\$\\{?[A-Za-z_][\\w]*\\}?|--?[A-Za-z][\\w-]*' : '@[A-Za-z_][\\w]*';

  const re = new RegExp(
    `(${commentPattern})|(${stringPattern})|(${varPattern})|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_][\\w]*)\\b(?=(\\s*\\())?`,
    'g',
  );

  const kwSet =
    lang === 'js' ? JS_KEYWORDS : lang === 'py' ? PY_KEYWORDS : lang === 'sh' ? SH_KEYWORDS : lang === 'sql' ? SQL_KEYWORDS : RUST_GO_KEYWORDS;

  let last = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m.index > last) out.push({ kind: 'plain', text: code.slice(last, m.index) });
    if (m[1]) {
      out.push({ kind: 'comment', text: m[1] });
    } else if (m[2]) {
      out.push({ kind: 'string', text: m[2] });
    } else if (m[3]) {
      out.push({ kind: 'prop', text: m[3] });
    } else if (m[4]) {
      out.push({ kind: 'number', text: m[4] });
    } else if (m[5]) {
      const word = m[5];
      const lookup = lang === 'sql' ? word.toLowerCase() : word;
      if (kwSet.has(lookup)) {
        out.push({ kind: 'keyword', text: word });
      } else if (m[6]) {
        out.push({ kind: 'fn', text: word });
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        out.push({ kind: 'type', text: word });
      } else {
        out.push({ kind: 'plain', text: word });
      }
    }
    last = m.index + m[0].length;
  }
  if (last < code.length) out.push({ kind: 'plain', text: code.slice(last) });
  return out;
}

const HIGHLIGHT_CACHE_MAX = 160;
const highlightCache = new Map<string, SyntaxToken[]>();

/** 对代码块分词（超大块降级纯文本，并缓存近期结果以保持移动端 60fps 流畅） */
export function highlightCode(code: string, lang: string): SyntaxToken[] {
  if (!code || code.length > 16_000) return [{ kind: 'plain', text: code }];
  const norm = normalizeLang(lang);
  if (norm === 'plain') return [{ kind: 'plain', text: code }];
  const key = `${norm}\0${code}`;
  const cached = highlightCache.get(key);
  if (cached) {
    highlightCache.delete(key);
    highlightCache.set(key, cached);
    return cached;
  }
  let tokens: SyntaxToken[];
  if (norm === 'diff') tokens = highlightDiff(code);
  else if (norm === 'json') tokens = highlightJson(code);
  else if (norm === 'yaml') tokens = highlightYaml(code);
  else if (norm === 'xml') tokens = highlightXml(code);
  else if (norm === 'css') tokens = highlightCss(code);
  else tokens = highlightGeneric(code, norm as 'js' | 'py' | 'sh' | 'cfamily' | 'sql');
  if (highlightCache.size >= HIGHLIGHT_CACHE_MAX) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, tokens);
  return tokens;
}
