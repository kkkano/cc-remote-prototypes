import { useId, useState } from 'react';
import { validDesktopModel } from '@ccremote/protocol/antigravity';
import { desktopEffortLabels, desktopModelInfo, desktopModels } from '../lib/antigravity.ts';
import { BrandMark, IconCheck, IconCode, IconSignal } from './Icons.tsx';
import { Sheet } from './Sheet.tsx';

type ModelProps = {
  value?: string;
  onChange: (id?: string) => void;
};

export function DesktopModelMark({ id, size = 20 }: { id?: string; size?: number }) {
  if (!id) return <BrandMark brand="Antigravity" size={size} />;
  if (id.startsWith('claude-')) return <BrandMark brand="Claude" size={size} />;
  if (id.startsWith('gemini-') || id === 'flash' || id === 'flash_lite' || id === 'pro') return <BrandMark brand="Gemini" size={size} />;
  return <IconCode size={size} />;
}

/** 单独打开强度面板时，点选即应用。新建和切换型号时只修改本地选择。 */
export function DesktopEffort({ value, onChange, disabled, quick }: ModelProps & { disabled?: boolean; quick?: boolean }) {
  const { model, effort } = desktopModelInfo(value);
  if (!model || !effort) return null;
  return (
    <div className="desktop-depth">
      {quick ? (
        <div className="desktop-current"><DesktopModelMark id={model.id} />{model.label}</div>
      ) : <span className="launch-sec-title">推理强度</span>}
      <div className="k-seg" role="group" aria-label="推理强度">
        {model.levels.map((level) => (
          <button key={level} type="button" aria-pressed={level === effort} disabled={disabled}
            aria-label={`${desktopEffortLabels[level]}（${level}）`} onClick={() => onChange(`${model.id}-${level}`)}>
            <IconSignal size={15} level={level} />{desktopEffortLabels[level]}
          </button>
        ))}
      </div>
    </div>
  );
}

type SheetProps = ModelProps & { onClose: () => void; recent?: string; effort?: boolean; creating?: boolean };

export function DesktopModelSheet({ value, recent, onChange, onClose, effort, creating }: SheetProps) {
  const [draft, setDraft] = useState(value);
  const [custom, setCustom] = useState(!effort && value !== undefined && !desktopModelInfo(value).model);
  const name = useId();
  const current = desktopModelInfo(draft ?? recent);
  if (effort && desktopModelInfo(value ?? recent).effort) {
    return (
      <Sheet title="推理强度" onClose={onClose}>
        <DesktopEffort quick value={value ?? recent} onChange={onChange} />
      </Sheet>
    );
  }

  const selected = custom ? 'custom' : draft ? current.model?.id : creating ? 'flash' : undefined;
  const choose = (id?: string) => {
    setCustom(id === 'custom');
    if (id === 'custom') return setDraft('');
    const next = desktopModels.find((m) => m.id === id);
    if (!next?.levels.length) return setDraft(id);
    const level = current.effort && next.levels.includes(current.effort) ? current.effort : next.defaultLevel ?? 'medium';
    setDraft(`${id}-${level}`);
  };
  const option = (id: string | undefined, label: string, note?: string) => (
    <label key={id} className="desktop-option">
      <input type="radio" name={name} value={id ?? ''} checked={selected === id} data-autofocus={selected === id || undefined} onChange={() => choose(id)} />
      <DesktopModelMark id={id} />
      <span className="stack">
        <span className="truncate">{label}</span>
        {note && <small className="truncate">{note}</small>}
      </span>
      {selected === id && <IconCheck size={17} />}
    </label>
  );
  const allowed = validDesktopModel(draft) && (!effort || !!current.effort);
  return (
    <Sheet title={effort ? '选择支持调节强度的模型' : '选择模型'} onClose={onClose} footer={(
      <form className="launch-sticky-foot desktop-model-foot" onSubmit={(e) => {
        e.preventDefault();
        if (allowed) onChange(draft);
      }}>
        {custom ? (
          <label className="field">
            <span>自定义模型 ID</span>
            <input value={draft ?? ''} onChange={(e) => setDraft(e.target.value.trim())} spellCheck={false}
              autoCapitalize="off" autoCorrect="off" maxLength={128} placeholder="gemini-helium-xhigh" aria-invalid={!validDesktopModel(draft)} />
            {!!draft && !allowed && <span className="field-err">请填写有效的模型 ID</span>}
          </label>
        ) : <DesktopEffort value={draft ?? recent} onChange={setDraft} />}
        <button className="primary" type="submit" disabled={!allowed}>确定</button>
      </form>
    )}>
      <div className="desktop-models" role="radiogroup" aria-label="Antigravity 模型">
        {!creating && !effort && option(undefined, '跟随桌面', recent ? `最近使用 ${desktopModelInfo(recent).label}` : undefined)}
        <div className="desktop-model-list">
          {desktopModels.filter((m) => m.levels.length).map((m) => option(m.id, m.label))}
        </div>
        {!effort && (
          <div className="desktop-model-list desktop-aliases">
            {desktopModels.filter((m) => !m.levels.length).map((m) => option(m.id, m.label))}
            {option('custom', '自定义模型 ID')}
          </div>
        )}
      </div>
    </Sheet>
  );
}
