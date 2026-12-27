// 软键盘弹出时让整个界面缩到可见区域里（终端随之变矮，输入框不被挡住）。
// 安卓 Chrome 靠 viewport 的 interactive-widget=resizes-content 就够了；iOS Safari 不支持，
// 要用 visualViewport 的高度和偏移手动对齐。
export function trackViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let lastH = -1;
  let lastT = -1;
  const apply = () => {
    const h = Math.round(vv.height);
    const t = Math.round(vv.offsetTop);
    if (h !== lastH) {
      lastH = h;
      root.style.setProperty('--vvh', `${h}px`);
    }
    if (t !== lastT) {
      lastT = t;
      root.style.setProperty('--vvt', `${t}px`);
    }
  };
  vv.addEventListener('resize', apply, { passive: true });
  vv.addEventListener('scroll', apply, { passive: true });
  apply();
}
