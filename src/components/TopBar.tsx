import React from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ComputerTerminal01Icon, Home01Icon, Search01Icon } from '@hugeicons/core-free-icons';
import { GlassButton } from './liquid-glass/glass-button';
import { GlassTabs } from './liquid-glass/glass-tabs';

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
      className={`pointer-events-none fixed top-0 left-0 right-0 z-40 px-4 pt-3.5 stage-blur-transition ${
        blurredForCreatePanel ? 'creating-panel-stage-blur' : ''
      }`}
    >
      <div className="relative flex w-full items-center justify-between gap-2">
        {/* Left: Home rail toggle */}
        <div className="pointer-events-auto flex items-center gap-2">
          <GlassButton
            type="button"
            size="lg"
            material={homeActive ? 'tinted' : 'clear'}
            tint={homeActive ? 0.25 : 0.08}
            className={`w-12 !px-0 ${
              homeActive
                ? 'bg-white/85 text-neutral-900 dark:bg-white/25 dark:text-white'
                : ''
            }`}
            icon={<HugeiconsIcon icon={Home01Icon} />}
            onClick={onToggleHome}
            aria-label={homeActive ? 'Collapse Home' : 'Open Home'}
            data-testid="home-toggle-btn"
          />
        </div>

        {/* Center: Chat / Projects segmented lens */}
        <div
          className={`pointer-events-auto transition-all duration-300 ${
            homeActive ? 'lg:ml-[180px] xl:ml-[210px]' : ''
          }`}
        >
          <GlassTabs<'chat' | 'projects'>
            aria-label="Primary views"
            size="lg"
            value={isProjects ? 'projects' : 'chat'}
            onValueChange={(next) => onSwitchTab(next)}
            options={[
              { value: 'chat', label: 'Chat', 'aria-label': 'Chat' },
              { value: 'projects', label: 'Projects', 'aria-label': 'Projects' },
            ]}
          />
        </div>

        {/* Right: Sovereign workspace, Search, Settings avatar */}
        <div className="pointer-events-auto flex items-center gap-2">
          {onOpenWorkspace && (
            <GlassButton
              type="button"
              size="lg"
              material="clear"
              className="w-12 !px-0"
              icon={<HugeiconsIcon icon={ComputerTerminal01Icon} />}
              onClick={onOpenWorkspace}
              aria-label="Open Sovereign Terminal & Browser"
              title="Sovereign Terminal, Browser & Blind Vault"
              data-testid="top-workspace-btn"
            />
          )}

          <GlassButton
            type="button"
            size="lg"
            material="clear"
            icon={<HugeiconsIcon icon={Search01Icon} />}
            onClick={onOpenSearch}
            data-testid="top-search-btn"
          >
            Search
          </GlassButton>

          <GlassButton
            type="button"
            size="lg"
            material="tinted"
            className="w-12 !px-0 overflow-hidden bg-gradient-to-br from-[#FF6B35] via-[#C84B31] to-[#2B59C3] text-white font-semibold"
            onClick={onOpenSettings}
            data-testid="top-avatar-btn"
            aria-label="Open Settings"
          >
            <span className="truncate px-1">{(avatarText || 'V').slice(0, 2)}</span>
          </GlassButton>
        </div>
      </div>
    </header>
  );
};
