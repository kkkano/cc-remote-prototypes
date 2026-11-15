// 快捷按钮设置：内置按钮的显示开关 + 自定义按钮。会话页的"按钮…"和设置页共用。
import { useState } from 'react';
import { DOCK_BUTTONS, KEY_BUTTONS, addCustom, buttonId, removeCustom, resetButtons, setHidden, useButtonPrefs } from '../lib/buttons.ts';

export function ButtonsEditor() {
  const prefs = useButtonPrefs();
  const hidden = new Set(prefs.hidden);
  const [label, setLabel] = useState('');
  const [value, setValue] = useState('');
  const valid = !!label.trim() && !!value.trim() && !/[\r\n]/.test(value) && (!value.trim().startsWith('/') || value.trim().length > 1);

  const toggle = (id: string, text: string, hint?: string) => (
    <label key={id} className="switch">
      <span>
        {text}
        {hint && <span className="field-note"> {hint}</span>}
      </span>
      <input type="checkbox" checked={!hidden.has(id)} onChange={(e) => setHidden(id, !e.target.checked)} />
    </label>
  );

  return (
    <div className="buttons-editor">
      <h3 className="sub-sec">命令按钮</h3>
      {DOCK_BUTTONS.map((b) => toggle(buttonId.dock(b.id), b.label))}
      <h3 className="sub-sec">按键</h3>
      {KEY_BUTTONS.map((k) => toggle(buttonId.key(k.key), `${k.label}（${k.key}）`, k.hint))}

      <h3 className="sub-sec">自定义按钮</h3>
      {prefs.custom.map((b) => (
        <div key={b.id} className="row custom-btn">
          <span className="stack">
            <span className="t">{b.label}</span>
            <span className="d mono">{b.value}</span>
          </span>
          <button type="button" className="cmd danger" onClick={() => removeCustom(b.id)}>
            删除
          </button>
        </div>
      ))}
      <form
        className="custom-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          addCustom(label, value);
          setLabel('');
          setValue('');
        }}
      >
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="按钮名，如 清屏" aria-label="按钮名" maxLength={16} />
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="/clear 或一句话，如 继续" aria-label="按钮内容" spellCheck={false} autoCapitalize="off" autoCorrect="off" maxLength={2000} />
        <button type="submit" className="cmd primary" disabled={!valid}>
          添加
        </button>
      </form>
      <p className="field-note">以 / 开头的按斜杠命令发送，其他内容当作一句话发送并回车。设置只保存在这台设备上。</p>
      <button type="button" className="cmd" onClick={() => confirm('恢复默认按钮？自定义按钮会被删除。') && resetButtons()}>
        恢复默认
      </button>
    </div>
  );
}
