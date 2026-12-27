// Kettu 风格内联 Diff 代码卡片：路径头 + 绿增红删统计 + 可折叠展开完整 Diff。
import { memo, useState } from 'react';
import type { DiffBlock } from '@ccremote/protocol';
import { IconFileEdit } from '../ui/Icons.tsx';

const PREVIEW_LINES = 8;

export const DiffView = memo(function DiffView({
  diff,
  defaultExpanded = false,
  hideHeader = false,
}: {
  diff: DiffBlock;
  defaultExpanded?: boolean;
  hideHeader?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const canFold = diff.lines.length > PREVIEW_LINES;
  const shown = expanded || !canFold ? diff.lines : diff.lines.slice(0, PREVIEW_LINES);

  return (
    <div className="diff-box">
      {!hideHeader && (
        <div className="diff-head">
          <IconFileEdit size={14} />
          <span className="diff-path mono">{diff.filePath}</span>
          <span className="diff-stats mono">
            {diff.added > 0 && <span className="diff-add-num">+{diff.added}</span>}
            {diff.removed > 0 && <span className="diff-del-num">-{diff.removed}</span>}
          </span>
        </div>
      )}
      <div className="diff-code mono">
        {shown.map((line, i) => (
          <div key={i} className={`diff-line diff-${line.type}`}>
            <span className="diff-sign" aria-hidden="true">
              {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
            </span>
            <span className="diff-text">{line.text || ' '}</span>
          </div>
        ))}
      </div>
      {(canFold || diff.truncated) && (
        <button type="button" className="diff-toggle" onClick={() => setExpanded((e) => !e)}>
          {expanded ? '收起 diff' : `展开完整 diff（共 ${diff.lines.length} 行${diff.truncated ? '+' : ''}）`}
        </button>
      )}
    </div>
  );
});
