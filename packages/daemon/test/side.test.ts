// 侧边对话屏幕解析单元测试：Claude Code /btw 浮层与 Codex CLI /side 分屏/整屏状态提取。
import { describe, expect, it } from 'vitest';
import {
  extractClaudeBtwOverlay,
  hasClaudeBtwOverlay,
  mergeCodexSideMessages,
  parseCodexSideViewport,
  type ViewportState,
} from '../src/ingest/side.ts';

describe('Claude Code /btw 浮层提取', () => {
  it('提取圆角框线浮层正文并去掉问题回显与底部快捷键提示', () => {
    const before = ['❯ 请帮我重构 server.ts', '● 正在读取文件…'];
    const after = [
      '❯ 请帮我重构 server.ts',
      '╭─ /btw 这个端口默认是多少？ ───────────────────────╮',
      '│                                                   │',
      '│ 默认监听在 `18765` 端口，可在 `config.yaml` 修改。│',
      '│                                                   │',
      '│ Press Space, Enter, or Esc to dismiss · c to copy │',
      '╰───────────────────────────────────────────────────╯',
    ];
    const scan = extractClaudeBtwOverlay(before, after, '这个端口默认是多少？');
    expect(scan.text).toBe('默认监听在 `18765` 端口，可在 `config.yaml` 修改。');
    expect(scan.hasDismissHint).toBe(true);
    expect(scan.loading).toBe(false);
    expect(hasClaudeBtwOverlay(after)).toBe(true);
  });

  it('兼容无框缩进式 /btw 浮层（含 fake-claude 格式）', () => {
    const before = ['FAKE CLAUDE', '❯ '];
    const after = ['FAKE CLAUDE', '❯ ', '  /btw 顺便问一句', '    btw: 顺便问一句', '    Esc to close'];
    const scan = extractClaudeBtwOverlay(before, after, '顺便问一句');
    expect(scan.text).toBe('顺便问一句');
    expect(scan.hasDismissHint).toBe(true);
    expect(hasClaudeBtwOverlay(after)).toBe(true);
    expect(hasClaudeBtwOverlay([...after, '[btw closed]'])).toBe(false);
  });

  it('识别正在思考中的加载态而不把占位字误当成回答', () => {
    const before = ['❯ work'];
    const after = ['❯ work', '╭─ /btw 解释一下 ───────────╮', '│ ⠋ Thinking...             │', '╰───────────────────────────╯'];
    const scan = extractClaudeBtwOverlay(before, after, '解释一下');
    expect(scan.text).toBe('');
    expect(scan.loading).toBe(true);
    expect(scan.hasDismissHint).toBe(false);
  });
});

describe('Codex CLI /side 侧边分屏与焦点解析', () => {
  // 按真实终端显示列宽对齐左栏（中文双宽字符占 2 列），还原真实 ConPTY/xterm 渲染
  const visualLen = (s: string) =>
    [...s].reduce((acc, ch) => acc + (ch.codePointAt(0)! >= 0x2e80 ? 2 : 1), 0);
  const pad = (left: string, right: string, splitCol = 48) =>
    `${left}${' '.repeat(Math.max(0, splitCol - visualLen(left)))}│ ${right}`;

  it('准确识别含中文宽字符的左右分屏、硬件光标焦点与右侧多轮对话（对照 Codex 0.172 实屏）', () => {
    const lines = [
      pad('> hi', '• 哈哈，我在这儿。想聊点什么？        █'),
      pad('', '                                       █'),
      pad('• 你好呀，喵，这是一段较长的中文回复', 'Worked for 9s · 12:44 AM               █'),
      pad('', '                                       █'),
      pad('Worked for 14s · Dec 6 at 8:25 AM', '                                       █'),
      pad('', '                                       █'),
      pad('■ Conversation interrupted', '                                       █'),
      pad('', '› Ask a follow-up question             █'),
      ...Array.from({ length: 24 }, () => ''),
    ];
    const vpSide: ViewportState = { lines, cols: 90, rows: lines.length, cursorX: 52, cursorY: 7 };
    const scanSide = parseCodexSideViewport(vpSide);
    expect(scanSide.open).toBe(true);
    expect(scanSide.split).toBe(true);
    expect(scanSide.splitCol).toBe(48);
    expect(scanSide.focus).toBe('side');
    expect(scanSide.busy).toBe(false);
    expect(scanSide.turns).toEqual([{ role: 'assistant', text: '哈哈，我在这儿。想聊点什么？' }]);
    expect(scanSide.leftText).toContain('你好呀，喵');
    expect(scanSide.leftText).not.toContain('想聊点什么');

    const vpMain: ViewportState = { ...vpSide, cursorX: 4 };
    const scanMain = parseCodexSideViewport(vpMain);
    expect(scanMain.open).toBe(true);
    expect(scanMain.focus).toBe('main');
  });

  it('识别经典整屏侧边模式与生成中状态', () => {
    const lines = [
      'Side from main thread · Ctrl+C to return',
      '',
      '› 这个测试为什么挂了？',
      '• Working (2s • esc to interrupt)',
    ];
    const scan = parseCodexSideViewport({ lines, cols: 80, rows: 12, cursorX: 2, cursorY: 3 });
    expect(scan.open).toBe(true);
    expect(scan.split).toBe(false);
    expect(scan.focus).toBe('side');
    expect(scan.busy).toBe(true);
    expect(scan.turns).toEqual([{ role: 'user', text: '这个测试为什么挂了？' }]);
  });

  it('合并多轮侧边回复时保留历史并实时填充流式占位消息', () => {
    let seq = 0;
    const nextId = () => `s-${++seq}`;
    const existing = [
      { id: 'u1', role: 'user' as const, text: '第一问', ts: 1 },
      { id: 'a1', role: 'assistant' as const, text: '第一答', ts: 2 },
      { id: 'u2', role: 'user' as const, text: '第二问', ts: 3 },
      { id: 'a2', role: 'assistant' as const, text: '', ts: 3, streaming: true },
    ];
    // 模拟右侧窗格只显示第二轮（第一轮已滚出顶部）
    const merged1 = mergeCodexSideMessages(
      existing,
      [
        { role: 'user', text: '第二问' },
        { role: 'assistant', text: '第二答（生成中' },
      ],
      true,
      10,
      nextId,
    );
    expect(merged1).toHaveLength(4);
    expect(merged1[0]!.text).toBe('第一问');
    expect(merged1[3]!.text).toBe('第二答（生成中');
    expect(merged1[3]!.streaming).toBe(true);

    const merged2 = mergeCodexSideMessages(
      merged1,
      [
        { role: 'user', text: '第二问' },
        { role: 'assistant', text: '第二答（完整版）' },
      ],
      false,
      20,
      nextId,
    );
    expect(merged2[3]!.text).toBe('第二答（完整版）');
    expect(merged2[3]!.streaming).toBe(false);
  });
});
