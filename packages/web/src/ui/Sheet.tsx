// 底部面板：遮罩点击、Esc 关闭；打开时把焦点移进面板，关闭后还给触发按钮。
import { useEffect, useRef, type ReactNode } from 'react';

export function Sheet({ title, onClose, children, note }: { title: string; onClose: () => void; children: ReactNode; note?: string }) {
  const ref = useRef<HTMLElement>(null);
  // 父组件每秒重渲染（倒计时），onClose 每次都是新函数；放进 ref，焦点处理只在打开时做一次
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    // 焦点落在内容里的第一个控件上（而不是右上角的关闭）
    const body = ref.current?.querySelector('.sheet-body');
    (body?.querySelector<HTMLElement>('[data-autofocus], button, input, select') ?? ref.current?.querySelector<HTMLElement>('button'))?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      prev?.focus?.();
    };
  }, []);

  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <section ref={ref} className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-handle" />
        <header className="sheet-head">
          <h2>{title}</h2>
          <button type="button" className="sheet-x" onClick={onClose}>
            关闭
          </button>
        </header>
        {note && <p className="sheet-note">{note}</p>}
        <div className="sheet-body">{children}</div>
      </section>
    </>
  );
}
