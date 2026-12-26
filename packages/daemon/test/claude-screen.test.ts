import { describe, expect, it } from 'vitest';
import { scanClaudeScreen } from '../src/state/claude-screen.ts';

const RULE = '──────────────────────────────────────────────';

describe('scanClaudeScreen', () => {
  it('识别 API Error 与 Retrying in Xs (attempt N/M) 重连态', () => {
    const screen = [
      '以前的历史输出内容',
      '  ⎿ API Error: Connection error · Retrying in 4 seconds (attempt 2/10)',
      RULE,
      '❯ ',
      RULE,
      '  esc to interrupt',
    ].join('\n');
    expect(scanClaudeScreen(screen)).toEqual({
      activity: { kind: 'reconnecting', label: '正在重连（第 2/10 次 · 4s 后重试）' },
      busy: true,
      idlePrompt: false,
    });
  });

  it('识别 Reconnecting... 态', () => {
    const screen = [
      '✻ Reconnecting... (3/5)',
      RULE,
      '❯ ',
      RULE,
    ].join('\n');
    expect(scanClaudeScreen(screen)).toEqual({
      activity: { kind: 'reconnecting', label: '正在重连（第 3/5 次）' },
      busy: true,
      idlePrompt: false,
    });
  });

  it('识别 Compacting conversation 与 Compacted 态', () => {
    const running = [
      '✻ Compacting conversation…',
      RULE,
      '❯ ',
      RULE,
      '  esc to interrupt',
    ].join('\n');
    expect(scanClaudeScreen(running)).toEqual({
      activity: { kind: 'compacting', label: '正在压缩上下文…' },
      busy: true,
      idlePrompt: false,
    });

    const done = [
      '  ⎿ Compacted (ctrl+o to see full summary)',
      RULE,
      '❯ ',
      RULE,
    ].join('\n');
    expect(scanClaudeScreen(done)).toEqual({
      activity: { kind: 'compacted', label: '上下文已压缩' },
      busy: false,
      idlePrompt: true,
    });
  });

  it('正常对话正文和空闲提示符不会误判为重连或压缩', () => {
    const screen = [
      '这里讨论了如何处理断网问题',
      '我们可以在客户端做提示。',
      RULE,
      '❯ ',
      RULE,
    ].join('\n');
    expect(scanClaudeScreen(screen)).toEqual({
      activity: null,
      busy: false,
      idlePrompt: true,
    });
  });
});
