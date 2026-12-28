import { useRef, useState, type KeyboardEvent } from 'react';
import type { AntigravityUsage, SessionInfo } from '@ccremote/protocol';
import { DESKTOP_TEXT_LIMIT, validDesktopModel } from '@ccremote/protocol/antigravity';
import { NewSessionSheet } from '../home/NewSessionSheet.tsx';
import { desktopEffortLabels, desktopModelInfo, desktopOperationId, saveDesktopModel, selectedDesktopModel } from '../lib/antigravity.ts';
import { conn, shallowEqual, useConnSelector } from '../lib/conn.ts';
import { DesktopModelSheet } from '../ui/DesktopModel.tsx';

const commands = [
  { name: 'model', label: '选择模型' },
  { name: 'effort', label: '推理强度' },
  { name: 'usage', label: '本会话 Token 用量' },
  { name: 'context', label: '上下文与统计' },
  { name: 'new', label: '新建会话' },
  { name: 'resume', label: '打开历史会话' },
];

// 只处理独占一行的 /命令 [参数]；保留多行提示词、URL 和绝对文件路径。
function parseCommand(text: string) {
  const value = text.trim();
  if (value === '/') return { name: '', argument: '' };
  const match = /^\/([^/\s]+)(?:[ \t]+([^\r\n]+))?$/.exec(value);
  if (match) return { name: match[1]!.toLowerCase(), argument: match[2]?.trim() ?? '' };
}

type Panel = 'model' | 'effort' | 'new';

/** 桌面命令由网页直接执行，只有显式发送的正文走 send-message。 */
export function useDesktopComposer(
  session: SessionInfo,
  text: string,
  setText: (value: string) => void,
  commandsOpen: boolean,
  show: (kind: 'quota' | 'context' | 'commands' | null) => void,
) {
  const { sid } = session;
  const isDesktop = session.agent === 'antigravity';
  const [selected, setSelected] = useState(() => isDesktop ? selectedDesktopModel(sid) : undefined);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [highlight, setHighlight] = useState(0);
  const menu = useRef<HTMLDivElement>(null);
  const desktopState = useConnSelector((s) => (isDesktop ? {
    usage: s.desktopUsage[sid],
    antigravity: s.antigravity,
    status: s.status,
    threadReady: s.threadReady.has(sid),
    profiles: s.profiles,
  } : null), shallowEqual);
  if (!isDesktop || !desktopState) return;

  const { usage, antigravity, status, threadReady, profiles } = desktopState;
  const current = desktopModelInfo(selected ?? usage?.model);
  const capabilities = antigravity?.capabilities;
  const synced = status === 'open' && threadReady && antigravity?.status === 'online';
  const command = parseCommand(text);
  const choices = command?.name === 'help'
    ? [{ name: 'help', label: '查看全部命令' }]
    : commands.filter((c) => !command || c.name.startsWith(command.name));
  const index = highlight < choices.length ? highlight : 0;

  const upgrade = !capabilities ? '请重启电脑上的 ccremote 后台以启用新功能'
    : !capabilities.includes('model') ? '请更新并重启 Antigravity 的 ccremote 组件' : '';
  const pickModel = (model?: string) => {
    setSelected(model);
    saveDesktopModel(sid, model);
    setPanel(null);
  };
  const openCommands = () => {
    setHighlight(0);
    show('commands');
  };
  const run = (name: string, argument = '', fromInput = false) => {
    show(null);
    if (argument && name !== 'model' && name !== 'effort') {
      if (name !== 'help' && !commands.some((c) => c.name === name)) return openCommands();
      conn.notify('warn', `/${name} 不接受参数`);
      return;
    }
    if ((name === 'model' || name === 'effort') && upgrade) {
      conn.notify('warn', upgrade);
      return;
    }
    switch (name) {
      case 'model':
        if (!argument) setPanel('model');
        else if (validDesktopModel(argument)) pickModel(argument === 'default' ? undefined : argument);
        else return conn.notify('warn', '用法为 /model 模型ID，或输入 /model 选择模型');
        break;
      case 'effort':
        if (!argument) setPanel('effort');
        else if (current.model?.levels.includes(argument)) pickModel(`${current.model.id}-${argument}`);
        else return conn.notify('warn', '此型号不支持该深度，请用 /effort 选择具体型号和深度');
        break;
      case 'usage': show('quota'); break;
      case 'context': show('context'); break;
      case 'new': setPanel('new'); break;
      case 'resume': location.hash = '#/history'; break;
      case 'help':
      case '': openCommands(); break;
      default: return openCommands();
    }
    if (fromInput) setText('');
  };
  const submitCommand = () => {
    if (command) run(command.name, command.argument, true);
  };
  const onInput = (value: string) => {
    const parsed = parseCommand(value);
    if (parsed && !parsed.argument) openCommands();
    else if (commandsOpen) show(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === '/' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      run('model');
    } else if (commandsOpen && choices.length && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const next = (index + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
      setHighlight(next);
      menu.current?.children[next]?.scrollIntoView({ block: 'nearest' });
    } else if ((commandsOpen || command) && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const choice = commandsOpen && choices[index];
      if (choice && !command?.argument) run(choice.name, '', !!command);
      else submitCommand();
    }
  };

  const tooLong = text.length > DESKTOP_TEXT_LIMIT ? `消息超过 ${DESKTOP_TEXT_LIMIT} 字符，请分开发送` : '';
  const waiting = !synced ? '正在同步桌面会话…' : session.state !== 'idle' ? '桌面执行中，可先输入下一条消息' : '';

  const family = (current.model?.label ?? current.label).replace(/^(?:Gemini (?:4 )?|Claude )/, '');
  return {
    waiting, feedback: tooLong || upgrade, sendBlocked: !!(waiting || tooLong || (selected && upgrade)),
    usage, command, onInput, onKeyDown, openCommands, run, submitCommand,
    canUpload: synced && capabilities?.includes('upload'),
    canStop: synced && capabilities?.includes('interrupt'),
    stopHint: !synced ? '正在同步桌面会话…' : !capabilities?.includes('interrupt')
      ? '请更新并重启 Antigravity 的 ccremote 组件后再停止任务' : '停止当前桌面任务',
    modelId: selected ?? usage?.model,
    modelName: family,
    modelDescription: selected ? `下一条使用 ${current.label}` : usage?.model ? `最近使用 ${current.label}` : current.label,
    effort: current.effort,
    effortLabel: current.effort ? desktopEffortLabels[current.effort] : '随模型',
    send: async () => {
      await conn.request('antigravity.send', { sid, text, model: selected, messageId: desktopOperationId() }, 32_000);
    },
    menu: (sendAsText: () => void, disabled: boolean) => (
      <div className="k-pop k-attach-menu desktop-commands" role="menu" aria-label="Antigravity 快捷命令" ref={menu}>
        {choices.map((c, i) => (
          <button type="button" role="menuitem" key={c.name} className={`k-attach-item${index === i ? ' active' : ''}`}
            onClick={() => run(c.name, '', !!command)}>
            <code>/{c.name}</code><span>{c.label}</span>
          </button>
        ))}
        {!choices.length && <p className="field-note">桌面会话暂不支持此命令。输入 / 查看可用命令。</p>}
        {command?.name && <button type="button" role="menuitem" className="k-attach-item" disabled={disabled} onClick={sendAsText}>按原文发送</button>}
      </div>
    ),
    sheet: panel === 'new'
      ? <NewSessionSheet profiles={profiles} desktopDefaults={{ projectId: session.desktopProjectId, model: selected }} onClose={() => setPanel(null)} />
      : panel && <DesktopModelSheet effort={panel === 'effort'} value={selected} recent={usage?.model} onChange={pickModel} onClose={() => setPanel(null)} />,
  };
}

export function DesktopUsageCard({ usage }: { usage?: AntigravityUsage }) {
  const tokens = usage?.tokens;
  return (
    <div className="k-pop k-ctx-card" role="dialog" aria-label="本会话用量">
      <div className="k-pop-head"><b>本会话用量</b><span>Token</span></div>
      {tokens ? (
        <div className="k-ctx-sec">
          <div className="k-ctx-kv"><span>输入</span><b className="mono">{tokens.input.toLocaleString()}</b></div>
          <div className="k-ctx-kv"><span>缓存读取</span><b className="mono">{tokens.cacheRead.toLocaleString()}</b></div>
          <div className="k-ctx-kv"><span>输出</span><b className="mono">{tokens.output.toLocaleString()}</b></div>
        </div>
      ) : <span className="field-note">桌面尚未记录 Token 用量</span>}
      <span className="field-note">账户额度请在 Antigravity 的 Settings → Usage 查看。</span>
    </div>
  );
}
