import { describe, expect, it } from 'vitest';
import { highlightCode } from './codeHighlight.ts';
import { stabilizeStreamingMarkdown } from './MarkdownView.tsx';

describe('Markdown 流式补全与代码高亮', () => {
  it('流式输出未闭合围栏代码块、行内代码与加粗时自动补全', () => {
    expect(stabilizeStreamingMarkdown('前文\n```ts\nconst a = 1;')).toBe('前文\n```ts\nconst a = 1;\n```');
    expect(stabilizeStreamingMarkdown('请查看 `src/app.ts')).toBe('请查看 `src/app.ts`');
    expect(stabilizeStreamingMarkdown('这是 **未闭合粗体')).toBe('这是 **未闭合粗体**');
    expect(stabilizeStreamingMarkdown('已完整 **粗体** 文本')).toBe('已完整 **粗体** 文本');
  });

  it('highlightCode 对常见语言输出结构化语法 Token', () => {
    const jsTokens = highlightCode('const n = 42; // 注释\nreturn "ok";', 'ts');
    expect(jsTokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(jsTokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
    expect(jsTokens.some((t) => t.kind === 'comment' && t.text.includes('注释'))).toBe(true);
    expect(jsTokens.some((t) => t.kind === 'string' && t.text === '"ok"')).toBe(true);

    const diffTokens = highlightCode('@@ -1,1 +1,1 @@\n-old\n+new', 'diff');
    expect(diffTokens.some((t) => t.kind === 'diff-hunk')).toBe(true);
    expect(diffTokens.some((t) => t.kind === 'diff-del')).toBe(true);
    expect(diffTokens.some((t) => t.kind === 'diff-add')).toBe(true);
  });
});
