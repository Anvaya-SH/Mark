import React from 'react';
import { motion } from 'framer-motion';
import { Home, Terminal } from 'lucide-react';

export type ActiveTab = 'chat' | 'projects' | 'settings' | 'plans' | 'site';

interface TopBarProps {
  homeOpen: boolean;
  onToggleHome: () => void;
  activeTab: ActiveTab;
  onSwitchTab: (tab: 'chat' | 'projects') => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onOpenWorkspace?: () => void;
  avatarText: string;
  blurredForCreatePanel?: boolean;
}

export const TopBar: React.FC<TopBarProps> = ({
  homeOpen,
  onToggleHome,
  activeTab,
  onSwitchTab,
  onOpenSearch,
  onOpenSettings,
  onOpenWorkspace,
  avatarText,
  blurredForCreatePanel = false,
}) => {
  const isProjects = activeTab === 'projects' || activeTab === 'site';
  const isChat = activeTab === 'chat';
  const homeActive = homeOpen && isChat;

  return (
    <header
      data-testid="top-bar"
      className={`pointer-events-none fixed top-0 left-0 right-0 z-40 h-[76px] px-4 pt-[14px] stage-blur-transition ${
        blurredForCreatePanel ? 'creating-panel-stage-blur' : ''
      }`}
    >
      <div className="relative flex h-[48px] w-full items-center justify-between">
        {/* Left Home circular button (48x48 exact) */}
        <div className="pointer-events-auto flex items-center">
          <button
            type="button"
            onClick={onToggleHome}
            aria-label={homeActive ? 'Collapse Home' : 'Open Home'}
            data-testid="home-toggle-btn"
            className={`press-scale modeT flex h-[48px] w-[48px] items-center justify-center rounded-full cursor-pointer border active:scale-[0.97] ${
              homeActive
                ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] border-transparent shadow-sm hover:opacity-90'
                : 'glass-regular hover-wash text-[var(--text-primary)] border-[var(--stroke-primary)]'
            }`}
          >
            <Home className="h-[18px] w-[18px]" strokeWidth={1.9} />
          </button>
        </div>

        {/* Center segmented capsule (48px tall, centered over chat area when Home rail open) */}
        <div
          className={`pointer-events-auto absolute top-0 left-1/2 -translate-x-1/2 flex h-[48px] items-center rounded-full glass-regular p-[2px] border border-[var(--stroke-primary)] transition-all duration-300 ${
            homeActive ? 'lg:ml-[180px] xl:ml-[210px]' : ''
          }`}
        >
          <button
            type="button"
            onClick={() => onSwitchTab('chat')}
            data-testid="nav-chat-btn"
            className={`press-scale relative h-[44px] rounded-full px-[20px] text-[14px] font-medium transition-colors duration-200 cursor-pointer active:scale-[0.97] ${
              isChat
                ? 'text-[var(--fill-primary-on)]'
                : 'text-[var(--text-primary)] opacity-85 hover:opacity-100 hover:bg-[var(--hover-wash)]'
            }`}
          >
            {isChat && (
              <motion.span
                layoutId="topbar-tab-pill"
                transition={{ type: 'spring', stiffness: 460, damping: 30, mass: 0.85 }}
                className="absolute inset-0 rounded-full bg-[var(--fill-primary)] shadow-xs"
              />
            )}
            <span className="relative z-10">Chat</span>
          </button>
          <button
            type="button"
            onClick={() => onSwitchTab('projects')}
            data-testid="nav-projects-btn"
            className={`press-scale relative h-[44px] rounded-full px-[20px] text-[14px] font-medium transition-colors duration-200 cursor-pointer active:scale-[0.97] ${
              isProjects
                ? 'text-[var(--fill-primary-on)]'
                : 'text-[var(--text-primary)] opacity-85 hover:opacity-100 hover:bg-[var(--hover-wash)]'
            }`}
          >
            {isProjects && (
              <motion.span
                layoutId="topbar-tab-pill"
                transition={{ type: 'spring', stiffness: 460, damping: 30, mass: 0.85 }}
                className="absolute inset-0 rounded-full bg-[var(--fill-primary)] shadow-xs"
              />
            )}
            <span className="relative z-10">Projects</span>
          </button>
        </div>

        {/* Right Terminal button, Search pill (height 48px) + Avatar (42x42) */}
        <div className="pointer-events-auto flex items-center gap-[12px]">
          {onOpenWorkspace && (
            <button
              type="button"
              onClick={onOpenWorkspace}
              data-testid="top-workspace-btn"
              title="Lark Terminal, Zen Browser & Vault"
              aria-label="Open Terminal, Browser & Vault"
              className="glass-regular press-scale hover-wash modeT flex h-[48px] w-[48px] items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] active:scale-[0.97] cursor-pointer"
            >
              <Terminal className="h-[17px] w-[17px]" strokeWidth={1.9} />
            </button>
          )}
          <button
            type="button"
            onClick={onOpenSearch}
            data-testid="top-search-btn"
            className="glass-regular press-scale hover-wash modeT flex h-[48px] items-center justify-center rounded-full border border-[var(--stroke-primary)] px-[22px] text-[14px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] active:scale-[0.97] cursor-pointer"
          >
            <span>Search</span>
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            data-testid="top-avatar-btn"
            aria-label="Open Settings"
            className="press-scale flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[var(--stroke-primary)] bg-gradient-to-br from-rose-500 via-indigo-500 to-cyan-500 text-[14px] font-semibold text-white shadow-sm hover:scale-105 hover:brightness-105 active:scale-[0.97] transition-[transform,filter] duration-150 cursor-pointer"
          >
            {avatarText || 'V'}
          </button>
        </div>
      </div>
    </header>
  );
};
