import React, { useState } from 'react';
import { KeyRound, Monitor, Moon, Settings, Sun } from 'lucide-react';
import type { ModelOnboardingStatus } from '../domain/apiTypes';
import { resolveActiveConversationEngine } from '../domain/aiReadiness';
import type { AppLocale } from '../domain/i18n';
import { useTheme, type ThemeMode } from '../domain/theme';
import { useCloudAuth } from '../auth/CloudAuthContext';
import { CloudAccountModal } from './CloudAccountModal';

export interface TopBarControlsProps {
  locale: AppLocale;
  onToggleLocale: () => void;
  modelConfigured: boolean;
  modelStatus?: ModelOnboardingStatus | null;
  offline?: boolean;
  onOpenModelSetup: () => void;
  langTestId: string;
  settingsTestId: string;
  settingsDotTestId: string;
}

const THEME_OPTIONS: ReadonlyArray<{
  mode: ThemeMode;
  zhLabel: string;
  enLabel: string;
  Icon: React.ComponentType<{ className?: string }>;
}> = [
  { mode: 'light', zhLabel: '浅色', enLabel: 'Light', Icon: Sun },
  { mode: 'dark', zhLabel: '深色', enLabel: 'Dark', Icon: Moon },
  { mode: 'system', zhLabel: '跟随系统', enLabel: 'System', Icon: Monitor },
];

export function TopBarControls({
  locale,
  onToggleLocale,
  modelConfigured,
  modelStatus,
  offline = false,
  onOpenModelSetup,
  langTestId,
  settingsTestId,
  settingsDotTestId,
}: TopBarControlsProps) {
  const isEn = locale === 'en';
  const { mode, setMode } = useTheme();
  const cloudAuth = useCloudAuth();
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const activeEngine = resolveActiveConversationEngine(
    offline ? null : modelStatus,
    offline ? false : modelConfigured,
    locale,
  );
  const readiness = offline
    ? {
        engineLabel: isEn ? 'Offline' : '离线模式',
        isReady: false,
        title: isEn ? 'AI Settings · Offline' : 'AI 设置 · 离线模式',
      }
    : {
        engineLabel: activeEngine.serviceLabel,
        isReady: activeEngine.isReady,
        title: activeEngine.title,
      };
  const activeOption = THEME_OPTIONS.find((opt) => opt.mode === mode) ?? THEME_OPTIONS[2]!;
  const nextMode: ThemeMode =
    mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light';
  const ActiveIcon = activeOption.Icon;
  const activeMobileLabel = isEn ? activeOption.enLabel : activeOption.zhLabel;
  const nextOption = THEME_OPTIONS.find((opt) => opt.mode === nextMode)!;
  const nextMobileLabel = isEn ? nextOption.enLabel : nextOption.zhLabel;

  return (
    <div className="inline-flex items-center gap-1 lg:gap-1.5 shrink-0">
      <button
        type="button"
        data-testid={langTestId}
        aria-label={isEn ? 'Switch language to Chinese' : '切换界面语言为英文'}
        title={isEn ? 'Switch to 中文' : '切换为 English'}
        onClick={onToggleLocale}
        className="fn-hub-ctrl-btn"
      >
        <span className="lg:hidden">{isEn ? '中' : 'EN'}</span>
        <span className="hidden lg:inline">中 / EN</span>
      </button>

      <button
        type="button"
        data-testid="theme-cycle-mobile-btn"
        aria-label={
          isEn
            ? `Theme: ${activeMobileLabel}. Switch to ${nextMobileLabel}`
            : `当前外观：${activeMobileLabel}，点击切换为${nextMobileLabel}`
        }
        title={
          isEn
            ? `Theme: ${activeMobileLabel} (switch to ${nextMobileLabel})`
            : `外观：${activeMobileLabel}（切换为${nextMobileLabel}）`
        }
        onClick={() => setMode(nextMode)}
        className="sm:hidden h-7 w-[26px] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink-body)] hover:text-[var(--ink)] inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors"
      >
        <ActiveIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      </button>

      <div
        role="radiogroup"
        aria-label={isEn ? 'Theme mode' : '外观主题'}
        data-testid="theme-switcher"
        className="hidden sm:inline-flex items-center h-7 lg:h-8 p-0.5 gap-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] shrink-0"
      >
        {THEME_OPTIONS.map((opt) => {
          const active = mode === opt.mode;
          const label = isEn ? opt.enLabel : opt.zhLabel;
          const Icon = opt.Icon;
          return (
            <button
              key={opt.mode}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={label}
              title={label}
              data-testid={`theme-option-${opt.mode}`}
              onClick={() => setMode(opt.mode)}
              className={`h-[22px] lg:h-[26px] w-[20px] lg:w-[22px] xl:w-[26px] rounded-[4px] inline-flex items-center justify-center cursor-pointer transition-colors ${
                active
                  ? 'bg-[var(--surface)] text-[var(--ink)] shadow-[var(--sort-pill-shadow)]'
                  : 'bg-transparent text-[var(--ink-muted)] hover:text-[var(--ink)]'
              }`}
            >
              <Icon className="w-3 h-3 lg:w-3.5 lg:h-3.5 shrink-0" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      <button
        type="button"
        data-testid={settingsTestId}
        aria-label={readiness.title}
        title={readiness.title}
        onClick={onOpenModelSetup}
        className="fn-hub-ctrl-btn"
      >
        <Settings className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" aria-hidden="true" />
        <span className="whitespace-nowrap">
          {isEn ? 'AI Settings' : 'AI 设置'}
        </span>
        <span
          data-testid={settingsDotTestId}
          className={readiness.isReady ? 'fn-hub-dot-ready' : 'fn-hub-dot-idle'}
          style={{
            backgroundColor: readiness.isReady ? '#16A34A' : '#9AA1AE',
          }}
          title={readiness.title}
          aria-hidden="true"
        />
      </button>

      {cloudAuth.enabled && cloudAuth.user && (
        <>
          <button
            type="button"
            data-testid="cloud-account-btn"
            aria-label={
              isEn
                ? `Account & Personal MCP Key (${cloudAuth.user.email ?? 'Signed in'})`
                : `账号与个人 MCP Key（${cloudAuth.user.email ?? '已登录'}）`
            }
            title={cloudAuth.user.email ?? (isEn ? 'Account & MCP Key' : '账号与 MCP Key')}
            onClick={() => setAccountModalOpen(true)}
            className="fn-hub-ctrl-btn"
          >
            <KeyRound className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
            <span className="hidden md:inline whitespace-nowrap max-w-[110px] truncate">
              {cloudAuth.user.displayName || cloudAuth.user.email?.split('@')[0] || (isEn ? 'Account' : '账号')}
            </span>
          </button>
          <CloudAccountModal
            open={accountModalOpen}
            locale={locale}
            onClose={() => setAccountModalOpen(false)}
          />
        </>
      )}
    </div>
  );
}
