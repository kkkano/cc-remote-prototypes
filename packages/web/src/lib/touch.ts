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
  let holdTimer: number | undefined;
  let held = false;
  let x = 0;
  let y = 0;
  let started = 0;

  const release = () => {
    clearTimeout(holdTimer);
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
    held = false;
    if (!event.isPrimary || event.pointerType !== 'touch') return;
    pressed = controlAt(event.target);
    pendingTap = pressed;
    pressed?.setAttribute('data-pressed', '');
    started = event.timeStamp;
    const action = pressed?.dataset.longPress;
    if (!action) return;
    x = event.clientX;
    y = event.clientY;
    holdTimer = window.setTimeout(() => {
      if (!pressed?.isConnected) return;
      const button = document.getElementById(action);
      if (!button) return;
      held = true;
      cancel();
      if (getViewPrefs().haptics) navigator.vibrate?.(9);
      button.click();
    }, 450);
  }, { capture: true, passive: true });
  document.addEventListener('pointermove', (event) => {
    if (pressed?.dataset.longPress && Math.hypot(event.clientX - x, event.clientY - y) > 10) cancel();
  }, { capture: true, passive: true });
  document.addEventListener('scroll', () => { if (pressed?.dataset.longPress) cancel(); }, { capture: true, passive: true });
  document.addEventListener('pointerup', (event) => {
    clearTimeout(holdTimer);
    if (!pressed) return;
    // 很快的轻点也留出几帧可见反馈，不延迟业务事件。
    releaseTimer = window.setTimeout(release, Math.max(0, 80 - (event.timeStamp - started)));
  }, { capture: true, passive: true });
  document.addEventListener('pointercancel', cancel, { capture: true, passive: true });
  window.addEventListener('blur', cancel);

  document.addEventListener('click', (event) => {
    // 长按打开面板后，松手的合成点击可能落在原链接或刚弹出的面板上。
    if (held && event.isTrusted && event.detail > 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      held = false;
      return;
    }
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
