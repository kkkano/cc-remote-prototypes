import { IconChat, IconPie, IconPlus, IconSettings } from '../ui/Icons.tsx';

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
      <div className="dock-nav-items">
        <a href="#/" className={`dock-nav-item${active === 'home' ? ' active' : ''}`} aria-current={active === 'home' ? 'page' : undefined} aria-label="会话">
          <span className="dock-nav-icon">
            <IconChat size={22} />
            {attentionCount > 0 && <span className="dock-badge" aria-label={`${attentionCount} 个待处理`}>{attentionCount > 9 ? '9+' : attentionCount}</span>}
          </span>
          <span className="dock-nav-label">会话</span>
        </a>
        <a href="#/quotas" className={`dock-nav-item${active === 'quotas' ? ' active' : ''}`} aria-current={active === 'quotas' ? 'page' : undefined} aria-label="额度">
          <span className="dock-nav-icon">
            <IconPie size={23} />
          </span>
          <span className="dock-nav-label">额度</span>
        </a>
        <a href="#/settings" className={`dock-nav-item${active === 'settings' ? ' active' : ''}`} aria-current={active === 'settings' ? 'page' : undefined} aria-label="设置">
          <span className="dock-nav-icon">
            <IconSettings size={23} />
          </span>
          <span className="dock-nav-label">设置</span>
        </a>
      </div>
      <button type="button" className="dock-compose-btn" disabled={!canLaunch} onClick={onNew}>
        <IconPlus size={21} />新会话
      </button>
    </nav>
  );
}
