import { getViewPrefs } from './viewPrefs.ts';

function controlAt(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const control = target.closest<HTMLElement>('button, a[href], summary, label.switch');
  if (!control || control.matches(':disabled, [aria-disabled="true"]')) return null;
  if (control instanceof HTMLLabelElement && control.control?.matches(':disabled')) return null;
  return control;
}

/** 按下立刻着色，浏览器确认是点击后才震动。滚动、长按菜单和取消手势不触发点击。 */
export function trackTouchFeedback(): void {
  let pressed: HTMLElement | null = null;
  let pendingTap: HTMLElement | null = null;
  let releaseTimer: number | undefined;
  let started = 0;

  const release = () => {
    clearTimeout(releaseTimer);
    pressed?.removeAttribute('data-pressed');
    pressed = null;
  };

  const cancel = () => {
    pendingTap = null;
    release();
  };

  document.addEventListener('pointerdown', (event) => {
    cancel();
    if (!event.isPrimary || event.pointerType !== 'touch') return;
    pressed = controlAt(event.target);
    pendingTap = pressed;
    pressed?.setAttribute('data-pressed', '');
    started = event.timeStamp;
  }, true);
  document.addEventListener('pointerup', (event) => {
    if (!pressed) return;
    // 很快的轻点也留出几帧可见反馈，不延迟业务事件。
    releaseTimer = window.setTimeout(release, Math.max(0, 80 - (event.timeStamp - started)));
  }, true);
  document.addEventListener('pointercancel', cancel, true);
  window.addEventListener('blur', cancel);

  document.addEventListener('click', (event) => {
    if (!event.isTrusted || event.pointerType !== 'touch' || !pendingTap) return;
    // 点文字时，label 和 checkbox 可能各收到一次触摸 click。每次按下只响应一次。
    const control = pendingTap;
    pendingTap = null;
    if (control !== controlAt(event.target)) return;
    if (!getViewPrefs().haptics && control.dataset.haptic !== 'preview') return;
    const commit = control.matches('button[type="submit"], [data-haptic="commit"]');
    navigator.vibrate?.(commit ? 15 : 9);
  }, true);
}
