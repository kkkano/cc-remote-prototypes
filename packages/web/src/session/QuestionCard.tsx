// Kettu 风格结构化多步提问卡片（AskUserQuestion）：编号大卡片选项 + 选中态蓝底 + 暖狐橙主操作按钮。
import { useState, type Ref } from 'react';
import type { AgentKind, QuestionItem } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { AgentMark } from '../ui/Icons.tsx';

export function QuestionCard({
  sid,
  pendingId,
  anchor,
  disabled,
  agent,
  model,
  questions,
}: {
  sid: string;
  pendingId: string;
  anchor: Ref<HTMLDivElement>;
  disabled: boolean;
  agent: AgentKind;
  model?: string | null;
  questions: QuestionItem[];
}) {
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<number[][]>(() => questions.map(() => [0]));
  const [customs, setCustoms] = useState<string[]>(() => questions.map(() => ''));
  const [useCustom, setUseCustom] = useState<boolean[]>(() => questions.map(() => false));
  const [submitting, setBusy] = useState(false);
  const busy = submitting || disabled;

  const q = questions[step] ?? questions[0]!;
  const multi = !!q.multiSelect;
  const curPicked = picked[step] ?? [];
  const curCustom = customs[step] ?? '';
  const curUseCustom = !!useCustom[step];
  const isLast = step >= questions.length - 1;

  const toggleOption = (idx: number) => {
    setUseCustom((arr) => arr.map((v, i) => (i === step ? false : v)));
    setPicked((arr) =>
      arr.map((list, i) => {
        if (i !== step) return list;
        if (!multi) return [idx];
        return list.includes(idx) ? list.filter((x) => x !== idx) : [...list, idx].sort((a, b) => a - b);
      }),
    );
  };

  const canProceed = curUseCustom ? curCustom.trim().length > 0 : curPicked.length > 0;

  const submitAll = async () => {
    setBusy(true);
    try {
      const payload = questions.map((_, i) => ({
        indexes: useCustom[i] ? [] : (picked[i] ?? [0]),
        ...(useCustom[i] && customs[i]?.trim() ? { custom: customs[i]!.trim() } : {}),
      }));
      await conn.answer(sid, pendingId, payload);
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="q-card" role="region" aria-label="Agent 提问卡片">
      <div className="q-head">
        <AgentMark agent={agent} model={model} size={18} />
        <span className="q-title">{q.question}</span>
      </div>
      <div className="q-badge-row">
        <span className="q-badge">
          <span className="q-dot" />
          等待你的回答 · 第 {step + 1} / {questions.length} 题
        </span>
        {q.header && <span className="q-header-chip">{q.header}</span>}
      </div>

      <div className="q-options" role={multi ? 'group' : 'radiogroup'} aria-label={q.question}>
        {q.options.map((opt, idx) => {
          const selected = !curUseCustom && curPicked.includes(idx);
          return (
            <button
              key={idx}
              type="button"
              role={multi ? 'checkbox' : 'radio'}
              aria-checked={selected}
              className={`q-opt${selected ? ' selected' : ''}`}
              disabled={busy}
              onClick={() => toggleOption(idx)}
            >
              <span className="q-opt-title">
                {idx + 1}. {opt.label}
              </span>
              {opt.description && <span className="q-opt-desc">{opt.description}</span>}
            </button>
          );
        })}

        {!multi && (
          <div className={`q-opt q-opt-custom${curUseCustom ? ' selected' : ''}`}>
            <button
              type="button"
              className="q-custom-trigger"
              disabled={busy}
              onClick={() => setUseCustom((arr) => arr.map((v, i) => (i === step ? true : v)))}
            >
              <span className="q-opt-title">{q.options.length + 1}. 其他（自行输入）</span>
            </button>
            {curUseCustom && (
              <input
                type="text"
                className="q-custom-input"
                disabled={busy}
                value={curCustom}
                placeholder="输入你的想法…"
                autoFocus
                onChange={(e) => setCustoms((arr) => arr.map((v, i) => (i === step ? e.target.value : v)))}
              />
            )}
          </div>
        )}
      </div>

      <div className="q-foot" ref={anchor}>
        {step > 0 && (
          <button type="button" className="q-back-btn" disabled={busy} onClick={() => setStep((s) => s - 1)}>
            上一题
          </button>
        )}
        <button
          type="button"
          className="q-next-btn"
          data-haptic={isLast ? 'commit' : undefined}
          disabled={busy || !canProceed}
          onClick={() => {
            if (!isLast) setStep((s) => s + 1);
            else void submitAll();
          }}
        >
          {submitting ? '提交中…' : isLast ? '提交回答' : '下一题 →'}
        </button>
      </div>
    </div>
  );
}
