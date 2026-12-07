import { describe, expect, it } from 'vitest';
import { composeCmd, effortCmd, isInteractiveSlashCommand, modelCmd, modelMatches, rankCommands } from './commands.ts';
import { settle, shown, type Pending } from './optimistic.ts';

describe('输入框发送的内容', () => {
  it('普通提示词走 bracketed paste，多行保留，只去掉末尾空白', () => {
    expect(composeCmd('第一行\n第二行\n', 'prompt')).toEqual({ kind: 'paste', value: '第一行\n第二行', submit: true });
  });

  it('单行斜杠命令直接发命令；多行或像路径的不算', () => {
    expect(composeCmd(' /context ', 'prompt')).toEqual({ kind: 'slash', value: '/context' });
    expect(composeCmd('/review\n顺便看看测试', 'prompt')?.kind).toBe('paste');
    expect(composeCmd('//注释', 'prompt')?.kind).toBe('paste');
    expect(composeCmd('/ 空格开头', 'prompt')?.kind).toBe('paste');
  });

  it('侧边模式：按 Agent 官方命令拼装（Claude /btw，Codex /side），多行合成一行', () => {
    expect(composeCmd('这个函数\n  为什么慢？', 'side', 'claude')).toEqual({ kind: 'slash', value: '/btw 这个函数 为什么慢？' });
    expect(composeCmd('检查一下\n  这个接口', 'side', 'codex')).toEqual({ kind: 'slash', value: '/side 检查一下 这个接口' });
    expect((composeCmd('x'.repeat(5000), 'side', 'claude') as { value: string }).value).toHaveLength(2000);
  });

  it('空输入不发送', () => {
    expect(composeCmd('  \n ', 'prompt')).toBeNull();
    expect(composeCmd('', 'side')).toBeNull();
  });

  it('effort 和模型命令', () => {
    expect(effortCmd('high')).toBe('/effort high');
    expect(effortCmd('high', 'codex', 'gpt-6-luna')).toBe('/model gpt-6-luna --reasoning=high');
    expect(modelCmd(' sonnet ')).toBe('/model sonnet');
  });
});

describe('模型名匹配', () => {
  it('别名对完整 id，大小写无关', () => {
    expect(modelMatches('sonnet', 'claude-sonnet-5-5')).toBe(true);
    expect(modelMatches('Opus', 'claude-opus-5-5')).toBe(true);
    expect(modelMatches('claude-opus-5-5[1m]', 'claude-opus-5-5')).toBe(true);
    expect(modelMatches('haiku', 'claude-sonnet-5-5')).toBe(false);
    expect(modelMatches('haiku', null)).toBe(false);
  });
});

describe('乐观更新', () => {
  const p: Pending = { value: 'high', since: 1000, timeoutMs: 5000 };

  it('回报一致就确认', () => {
    expect(settle(p, 'high', 2000)).toBe('confirmed');
  });

  it('超时前继续等，超时后回滚', () => {
    expect(settle(p, 'medium', 5999)).toBe('waiting');
    expect(settle(p, 'medium', 6000)).toBe('expired');
    expect(settle(p, null, 9000)).toBe('expired');
  });

  it('自定义匹配（模型别名）', () => {
    expect(settle({ value: 'sonnet', since: 0, timeoutMs: 1 }, 'claude-sonnet-5-5', 99, modelMatches)).toBe('confirmed');
  });

  it('等待时显示新值，否则显示实际值', () => {
    expect(shown(p, 'medium')).toBe('high');
    expect(shown(null, 'medium')).toBe('medium');
  });
});

describe('更多命令排序', () => {
  const history = [
    { name: 'model', count: 654 },
    { name: 'review', count: 3 },
    { name: 'fufu:daily', count: 40 },
    { name: 'compact', count: 465 },
  ];

  it('用过的按次数在前，命令坞上已有的不列，没用过的内置命令接在后面', () => {
    const rows = rankCommands(history);
    expect(rows.slice(0, 2).map((r) => r.name)).toEqual(['fufu:daily', 'review']);
    expect(rows.find((r) => r.name === 'model')).toBeUndefined();
    expect(rows.find((r) => r.name === 'clear')?.count).toBe(0);
    expect(rows.filter((r) => r.name === 'review')).toHaveLength(1);
  });

  it('按名字或说明搜索，忽略开头的 /', () => {
    expect(rankCommands(history, '/fufu').map((r) => r.name)).toEqual(['fufu:daily']);
    expect(rankCommands(history, '额度').map((r) => r.name)).toEqual(['usage']);
    // codex：不混入 claude 的历史，只列 codex 的内置命令
    const cx = rankCommands(history, '', 'codex').map((r) => r.name);
    expect(cx[0]).toBe('status');
    expect(cx).not.toContain('fufu:daily');
    expect(cx).not.toContain('rewind');
  });

  it('区分交互式终端命令与纯输出/参数命令', () => {
    expect(isInteractiveSlashCommand('/diff')).toBe(true);
    expect(isInteractiveSlashCommand('/review')).toBe(true);
    expect(isInteractiveSlashCommand('/resume')).toBe(true);
    expect(isInteractiveSlashCommand('/model')).toBe(true);
    expect(isInteractiveSlashCommand('/status')).toBe(false);
    expect(isInteractiveSlashCommand('/mcp')).toBe(false);
    expect(isInteractiveSlashCommand('/new')).toBe(false);
    expect(isInteractiveSlashCommand('/model gpt-6')).toBe(false);
    expect(isInteractiveSlashCommand('/review 检查鉴权逻辑')).toBe(false);
  });
});
