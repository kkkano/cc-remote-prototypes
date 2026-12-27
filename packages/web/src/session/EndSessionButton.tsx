import type { SessionInfo } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { IconStop } from '../ui/Icons.tsx';

export function EndSessionButton({ session, onClose }: { session: SessionInfo; onClose: () => void }) {
  if (session.agent === 'antigravity' || session.state === 'exited') return null;
  const end = () => {
    const note = session.agentSessionId ? '稍后仍可从首页恢复。' : '尚无可恢复的引擎记录。';
    if (confirm(`结束会话「${session.taskTitle || session.title}」？${note}`) && conn.send('stop', { sid: session.sid })) onClose();
  };
  return (
    <button type="button" className="row danger-row" disabled={!conn.ready(session.sid)} onClick={end}>
      <IconStop size={20} />
      <span className="stack">
        <span className="t">结束此会话</span>
        <span className="d">停止后台进程，保留对话记录</span>
      </span>
    </button>
  );
}
