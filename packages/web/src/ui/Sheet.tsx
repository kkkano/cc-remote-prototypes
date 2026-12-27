// 底部面板：点击遮罩、下拉标题栏或按 Esc 关闭。
import { useEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { IconX } from './Icons.tsx';

export function Sheet({ title, onClose, children, note, footer }: { title: string; onClose: () => void; children: ReactNode; note?: string; footer?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const dragStart = useRef<number | null>(null);

  const startDrag = (event: PointerEvent<HTMLElement>) => {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStart.current = event.clientY;
  };
  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    if (dragStart.current === null || !event.isPrimary || !ref.current) return;
    const offset = Math.max(0, event.clientY - dragStart.current);
    ref.current.style.transition = 'none';
    ref.current.style.translate = `0 ${offset}px`;
  };
  const endDrag = (event: PointerEvent<HTMLElement>) => {
    const panel = ref.current;
    if (dragStart.current === null || !event.isPrimary || !panel) return;
    const offset = event.clientY - dragStart.current;
    dragStart.current = null;
    panel.style.transition = '';
    panel.style.translate = '';
    if (event.type === 'pointerup' && offset >= Math.min(96, panel.offsetHeight / 3)) onClose();
  };

  // 父组件每秒重渲染（倒计时），onClose 每次都是新函数；放进 ref，焦点处理只在打开时做一次
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    // 焦点落在内容里的第一个控件上（而不是右上角的关闭）
    const body = ref.current?.querySelector('.sheet-body');
    const target = body?.querySelector<HTMLElement>('[data-autofocus]') ?? body?.querySelector<HTMLElement>('button:enabled, input:enabled, select:enabled');
    (target ?? ref.current?.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
    if (target?.hasAttribute('data-autofocus')) target.scrollIntoView({ block: 'nearest' });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      prev?.focus?.({ preventScroll: true });
    };
  }, []);

  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <section ref={ref} className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <header className="sheet-head" onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onLostPointerCapture={endDrag}>
          <div className="sheet-handle" aria-hidden="true" />
          <h2>{title}</h2>
          <button type="button" className="sheet-x" onClick={onClose} aria-label="关闭">
            <IconX size={19} />
          </button>
        </header>
        {note && <p className="sheet-note">{note}</p>}
        <div className="sheet-body">{children}</div>
        {footer}
      </section>
    </>
  );
}
