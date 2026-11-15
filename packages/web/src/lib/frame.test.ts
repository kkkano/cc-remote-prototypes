import { describe, expect, it } from 'vitest';
import { contentEnd, findInputFrame } from './frame.ts';

const RULE = '─'.repeat(48);

describe('识别 Claude 自己的输入框', () => {
  it('等你回复：上边框、❯、下边框，加下面的状态栏', () => {
    const lines = ['● 好的，已经改完了。', '', '✻ Cooked for 5s', '', RULE, '❯', RULE, '  Opus 5.5 · high │ ctx 12%', '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '', ''];
    expect(findInputFrame(lines)).toBe(4);
    expect(contentEnd(lines)).toBe(9);
  });

  it('输入框里有多行字', () => {
    expect(findInputFrame(['x', RULE, '❯ 第一行', '  第二行', RULE, '  status'])).toBe(1);
  });

  it('内容很短、下面是空行（新会话）', () => {
    expect(findInputFrame(['logo', RULE, '> ', RULE, ...Array(30).fill('')])).toBe(1);
  });

  it('权限确认、选择列表：不是输入框的样子，不挡', () => {
    const ask = ['● Bash(rm -rf build)', RULE, ' Bash command', '   rm -rf build', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'];
    expect(findInputFrame(ask)).toBeNull();
    const menu = [RULE, ' Select model', ' ❯ 1. Opus', '   2. Sonnet', RULE];
    expect(findInputFrame(menu)).toBeNull();
  });

  it('下边框之后行太多（比如命令补全列表）就不认', () => {
    expect(findInputFrame([RULE, '❯ /c', RULE, ...Array(12).fill('  /compact   Clear conversation')])).toBeNull();
  });

  it('没有边框、或者 Codex 之类别的界面', () => {
    expect(findInputFrame(['FAKE CLAUDE', '❯ '])).toBeNull();
    expect(findInputFrame([])).toBeNull();
    expect(contentEnd([])).toBe(0);
  });
});
