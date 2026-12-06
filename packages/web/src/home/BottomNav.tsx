// Kettu 风格底部浮动毛玻璃胶囊导航栏 + 右侧独立新建会话按钮。
import { IconCompose, IconInbox, IconPie, IconSettings } from '../ui/Icons.tsx';

export type NavTab = 'home' | 'quotas' | 'settings';

export function BottomNav({
  active,
  attentionCount,
  canLaunch,
  onNew,
}: {
  active: NavTab;
  attentionCount: number;
  canLaunch: boolean;
  onNew: () => void;
}) {
  return (
    <nav className="dock-nav-wrap" aria-label="主导航">
      <div className="dock-nav-pill">
        <a href="#/" className={`dock-nav-item${active === 'home' ? ' active' : ''}`} aria-current={active === 'home' ? 'page' : undefined} aria-label="会话">
          <span className="dock-nav-icon">
            <IconInbox />
            {attentionCount > 0 && <span className="dock-badge" aria-label={`${attentionCount} 个待处理`}>{attentionCount > 9 ? '9+' : attentionCount}</span>}
          </span>
          <span className="dock-nav-label">会话</span>
        </a>
        <a href="#/quotas" className={`dock-nav-item${active === 'quotas' ? ' active' : ''}`} aria-current={active === 'quotas' ? 'page' : undefined} aria-label="额度">
          <span className="dock-nav-icon">
            <IconPie />
          </span>
          <span className="dock-nav-label">额度</span>
        </a>
        <a href="#/settings" className={`dock-nav-item${active === 'settings' ? ' active' : ''}`} aria-current={active === 'settings' ? 'page' : undefined} aria-label="设置">
          <span className="dock-nav-icon">
            <IconSettings />
          </span>
          <span className="dock-nav-label">设置</span>
        </a>
      </div>
      <button type="button" className="dock-compose-btn" aria-label="新会话" title="新会话" disabled={!canLaunch} onClick={onNew}>
        <IconCompose />
      </button>
    </nav>
  );
}
