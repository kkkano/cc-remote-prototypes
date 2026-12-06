// Kettu 风格底部悬浮审批面板：通栏柔和蓝「允许一次」+ 「拒绝 / 始终允许」+ 切换「改为回复」。
import { useState } from 'react';
import type { PendingPrompt } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { IconCheck, IconFileEdit, IconReply, IconTerminal, IconX } from '../ui/Icons.tsx';

export function ApprovalDock({
  sid,
  pending,
  onReplyInstead,
}: {
  sid: string;
  pending: Extract<PendingPrompt, { kind: 'approval' }>;
  onReplyInstead: () => void;
}) {
  const [busy, setBusy] = useState<'allow' | 'always' | 'deny' | null>(null);

  const act = async (action: 'allow' | 'always' | 'deny') => {
    setBusy(action);
    try {
      await conn.approve(sid, action);
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setBusy(null);
    }
  };

  const label = pending.diff ? `编辑 ${pending.diff.filePath}` : pending.detail;

  return (
    <div className="approval-dock" role="region" aria-label="权限审批操作">
      <div className="approval-dock-head">
        <span className="approval-dock-summary">
          {pending.diff ? <IconFileEdit size={15} /> : <IconTerminal size={15} />}
          <span className="truncate">{label}</span>
        </span>
        <button type="button" className="approval-reply-btn" disabled={busy !== null} onClick={onReplyInstead}>
          <IconReply size={14} />
          改为回复
        </button>
      </div>

      <button type="button" className="btn-allow-lg" disabled={busy !== null} onClick={() => void act('allow')}>
        <IconCheck size={16} />
        {busy === 'allow' ? '处理中…' : '允许一次'}
      </button>

      <div className="approval-dock-row">
        <button type="button" className="btn-deny-lg" disabled={busy !== null} onClick={() => void act('deny')}>
          <IconX size={14} />
          {busy === 'deny' ? '已拒绝' : '拒绝'}
        </button>
        {pending.allowAlways && (
          <button type="button" className="btn-always-lg" disabled={busy !== null} onClick={() => void act('always')}>
            <IconCheck size={15} />
            {busy === 'always' ? '处理中…' : '始终允许'}
          </button>
        )}
      </div>
    </div>
  );
}
