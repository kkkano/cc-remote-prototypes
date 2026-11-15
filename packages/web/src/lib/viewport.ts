// 软键盘弹出时让整个界面缩到可见区域里（终端随之变矮，输入框不被挡住）。
// 安卓 Chrome 靠 viewport 的 interactive-widget=resizes-content 就够了；iOS Safari 不支持，
// 要用 visualViewport 的高度和偏移手动对齐。
export function trackViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  const apply = () => {
    root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    root.style.setProperty('--vvt', `${Math.round(vv.offsetTop)}px`);
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
}
