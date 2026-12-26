// 浏览电脑上的文件夹（手机的系统文件选择器看不到电脑磁盘，由后台程序列目录）。
import { useEffect, useState } from 'react';
import type { DirListing } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';

export function DirBrowser({ start, onPick, onCancel }: { start: string; onPick: (path: string) => void; onCancel: () => void }) {
  const [at, setAt] = useState(start);
  const [list, setList] = useState<DirListing | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setList(null);
    setError(null);
    conn
      .api<DirListing>(`/api/fs?path=${encodeURIComponent(at)}`)
      .then((r) => live && setList(r))
      .catch((e: Error) => {
        if (!live) return;
        // 起点不存在（比如最近用过的目录被删了）就退回到用户目录
        if (at && at !== '~' && at === start) setAt('~');
        else setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [at, start]);

  const here = list?.path ?? '';
  return (
    <div className="dir-browser">
      <div className="dir-path">
        <button type="button" className="cmd" disabled={list?.parent == null} onClick={() => list?.parent != null && setAt(list.parent)} aria-label="上一级">
          ↑ 上一级
        </button>
        <span className="mono" title={here}>
          {here || '此电脑'}
        </span>
        <button type="button" className="cmd" onClick={() => setAt(list?.home ?? '~')}>
          主目录
        </button>
      </div>
      {error && <p className="empty err-text">{error}</p>}
      {!list && !error && <p className="field-note" role="status">正在读取文件夹…</p>}
      <div className="dir-list" role="list" aria-label="子文件夹">
        {list?.dirs.map((d) => (
          <button key={d.path} type="button" role="listitem" className="row" onClick={() => setAt(d.path)}>
            <span className="t">{d.name}</span>
            <span className="meta">›</span>
          </button>
        ))}
        {list && !list.dirs.length && <p className="empty">没有子文件夹</p>}
      </div>
      <div className="dir-actions">
        <button type="button" className="cmd" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="primary" disabled={!here} onClick={() => onPick(here)}>
          选这个文件夹
        </button>
      </div>
    </div>
  );
}
