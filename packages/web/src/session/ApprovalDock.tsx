import { useState, type Ref } from 'react';
import type { PendingPrompt } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { IconArrowDown, IconCheck, IconShieldCheck, IconX } from '../ui/Icons.tsx';

/** 原位留出按钮高度。滚动时只改变定位，保留同一组按钮和发送状态。 */
export function ApprovalDock({
  sid,
  pending,
  anchor,
  docked,
  onLocate,
}: {
  sid: string;
  pending: Extract<PendingPrompt, { kind: 'approval' }>;
  anchor: Ref<HTMLDivElement>;
  docked: boolean;
  onLocate: () => void;
}) {
  const [busy, setBusy] = useState<'allow' | 'always' | 'deny' | null>(null);

  const act = async (action: 'allow' | 'always' | 'deny') => {
    setBusy(action);
    try {
      await conn.approve(sid, pending.id, action);
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setBusy(null);
    }
  };

  return (
    <div className="apr-action-slot" ref={anchor}>
      <div className={docked ? 'apr-dock' : undefined} role="region" aria-label="权限审批操作">
        {docked && (
          <button type="button" className="apr-locate" onClick={onLocate}>
            <IconArrowDown size={15} />定位审批
            <span className="truncate">{pending.diff?.filePath || pending.title}</span>
          </button>
        )}
        <div className="apr-inline-actions">
          <button type="button" className="apr-btn" data-haptic="commit" disabled={!!busy} onClick={() => void act('deny')}>
            <span className="apr-ic-deny"><IconX size={13} /></span>
            {busy === 'deny' ? '处理中…' : '拒绝'}
          </button>
          {pending.allowAlways && (
            <button type="button" className="apr-btn" data-haptic="commit" disabled={!!busy} onClick={() => void act('always')}>
              <span className="apr-ic-always"><IconShieldCheck size={14} /></span>
              {busy === 'always' ? '处理中…' : '始终允许'}
            </button>
          )}
          <button type="button" className="apr-btn apr-btn-allow" data-haptic="commit" disabled={!!busy} onClick={() => void act('allow')}>
            <IconCheck size={14} />
            {busy === 'allow' ? '处理中…' : '允许一次'}
          </button>
        </div>
      </div>
    </div>
  );
}
