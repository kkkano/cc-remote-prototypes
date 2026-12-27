import { useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { taskGroup } from '../lib/tasks.ts';
import { EndSessionButton } from '../session/EndSessionButton.tsx';
import { IconBell, IconChat, IconEye, IconRefresh, IconTrash } from '../ui/Icons.tsx';
import { Sheet } from '../ui/Sheet.tsx';

export function TaskMenu({ s, title, onClose }: { s: SessionInfo; title: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const { sid } = s;
  const managed = s.agent !== 'antigravity';
  const exited = s.state === 'exited';
  const resume = async () => {
    setBusy(true);
    try {
      const next = await conn.request('resume', { sid });
      if (next && (location.hash === '#/' || !location.hash)) location.hash = `#/s/${next}`;
    } catch (err) {
      conn.notify('error', (err as Error).message);
    } finally { setBusy(false); }
  };
  const clean = () => {
    if (!confirm(`清理「${title}」的托管记录与附件？\n\n电脑将删除这次托管的登记、运行目录和上传附件，所有设备都会移除这条记录。引擎保存的历史对话仍会保留。此操作无法撤销。`)) return;
    if (conn.send('dismiss', { sid })) onClose();
  };

  return (
    <Sheet title={title} onClose={onClose}>
      <fieldset className="task-menu" disabled={busy}>
        {managed && exited && s.agentSessionId && (
          <button type="button" className="row" disabled={!conn.ready(sid)} onClick={() => void resume()}>
            <IconRefresh size={20} />{busy ? '恢复中…' : '恢复会话'}
          </button>
        )}
        {!s.interrupted && (
          <a className="row" href={`#/s/${sid}`}><IconChat size={20} />{s.state === 'running' ? '查看进度' : '打开会话'}</a>
        )}
        {managed && !exited && (
          <button type="button" className="row" disabled={!conn.ready(sid)} onClick={() => {
            if (conn.send('mute', { sid, muted: !s.muted })) onClose();
          }}>
            <IconBell />{s.muted ? '恢复会话通知' : '静音会话通知'}
          </button>
        )}
        {taskGroup(s) !== 0 && (
          <button type="button" className="row" onClick={() => { conn.hideSessions([s]); onClose(); }}>
            <IconEye hidden />
            <span className="stack">
              <span className="t">从当前列表隐藏</span>
              <span className="d">{exited ? '仅在此设备隐藏，可从「其他会话」找回' : '仅在此设备隐藏，有新消息时自动显示'}</span>
            </span>
          </button>
        )}
        <EndSessionButton session={s} onClose={onClose} />
        {managed && exited && (
          <button type="button" className="row danger-row" disabled={!conn.ready(sid)} onClick={clean}>
            <IconTrash />清理托管记录与附件
          </button>
        )}
      </fieldset>
    </Sheet>
  );
}

export function OtherMenu({ rows, hidden, onShow, onClose }: {
  rows: SessionInfo[]; hidden: string[]; onShow: () => void; onClose: () => void;
}) {
  const exited = rows.filter((s) => s.state === 'exited');
  const idle = rows.filter((s) => s.state === 'idle');
  const hide = (sessions: SessionInfo[]) => {
    conn.hideSessions(sessions);
    onClose();
  };
  return (
    <Sheet title="管理其他会话" note="仅影响此设备的当前列表" onClose={onClose}>
      <div className="task-menu">
        {exited.length > 0 && <button type="button" className="row" onClick={() => hide(exited)}>
          <IconEye hidden />隐藏所有已退出会话<span className="meta">{exited.length} 条</span>
        </button>}
        {idle.length > 0 && <button type="button" className="row" onClick={() => hide(idle)}>
          <IconEye hidden />隐藏所有空闲会话<span className="meta">{idle.length} 条</span>
        </button>}
        {hidden.length > 0 && <button type="button" className="row" onClick={() => { conn.showSessions(hidden); onShow(); onClose(); }}>
          <IconEye />显示已隐藏会话<span className="meta">{hidden.length} 条</span>
        </button>}
      </div>
    </Sheet>
  );
}
