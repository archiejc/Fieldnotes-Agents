import React, { useState } from 'react';
import { KeyRound, Monitor, Moon, Settings, Sun } from 'lucide-react';
import type { ModelOnboardingStatus } from '../domain/apiTypes';
import { resolveActiveConversationEngine } from '../domain/aiReadiness';
import type { AppLocale } from '../domain/i18n';
import { useTheme, type ThemeMode } from '../domain/theme';
import { clampPercent, formatVersionTag, shouldShowTopBarUpdateButton, useDesktopUpdater } from '../domain/desktopUpdater';
import { useCloudAuth } from '../auth/CloudAuthContext';
import { CloudAccountModal } from './CloudAccountModal';
import { GuestSessionControl } from './GuestSessionControl';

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

const THEME_OPTIONS: ReadonlyArray<{ mode: ThemeMode; label: readonly [string, string]; Icon: React.ComponentType<{ className?: string }> }> = [
  { mode: 'light', label: ['浅色', 'Light'], Icon: Sun },
  { mode: 'dark', label: ['深色', 'Dark'], Icon: Moon },
  { mode: 'system', label: ['跟随系统', 'System'], Icon: Monitor },
];

export function TopBarControls({
  locale, onToggleLocale, modelConfigured, modelStatus, offline = false,
  onOpenModelSetup, langTestId, settingsTestId, settingsDotTestId,
}: TopBarControlsProps) {
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const labelOf = (opt: (typeof THEME_OPTIONS)[number]) => opt.label[isEn ? 1 : 0];
  const { mode, setMode } = useTheme();
  const updater = useDesktopUpdater();
  const cloudAuth = useCloudAuth();
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  const showUpdateBtn = Boolean(updater.isAvailable && updater.state && shouldShowTopBarUpdateButton(updater.state));
  const updateLabel = showUpdateBtn && updater.state
    ? updater.state.status === 'available'
      ? t(`更新 ${formatVersionTag(updater.state.availableVersion)}`, `Update ${formatVersionTag(updater.state.availableVersion)}`)
      : updater.state.status === 'downloading'
        ? t(`下载中 ${clampPercent(updater.state.progress?.percent ?? 0)}%`, `Downloading ${clampPercent(updater.state.progress?.percent ?? 0)}%`)
        : t('重启更新', 'Restart to update')
    : '';

  const activeEngine = resolveActiveConversationEngine(offline ? null : modelStatus, offline ? false : modelConfigured, locale);
  const readiness = offline
    ? { isReady: false, title: t('AI 设置 · 离线模式', 'AI Settings · Offline') }
    : { isReady: activeEngine.isReady, title: activeEngine.title };

  const activeIdx = Math.max(0, THEME_OPTIONS.findIndex((o) => o.mode === mode));
  const activeOption = THEME_OPTIONS[activeIdx]!;
  const nextOption = THEME_OPTIONS[(activeIdx + 1) % THEME_OPTIONS.length]!;
  const ActiveIcon = activeOption.Icon;
  const activeLabel = labelOf(activeOption);
  const nextLabel = labelOf(nextOption);

  return (
    <div className="inline-flex items-center gap-1 lg:gap-1.5 shrink-0">
      {showUpdateBtn && updater.state && (
        <button
          type="button"
          data-testid="topbar-update-btn"
          data-update-status={updater.state.status}
          onClick={updater.openModal}
          aria-label={updateLabel}
          title={updateLabel}
          className="h-7 lg:h-8 px-1.5 sm:px-2 lg:px-2.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] hover:border-[var(--accent)] text-[10.5px] sm:text-[11.5px] lg:text-[12px] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors tabular-nums max-w-[116px] sm:max-w-none truncate inline-flex items-center"
        >
          {updateLabel}
        </button>
      )}
      <button type="button" data-testid={langTestId} onClick={onToggleLocale} className="fn-hub-ctrl-btn"
        aria-label={t('切换界面语言为英文', 'Switch language to Chinese')} title={t('切换为 English', 'Switch to 中文')}>
        <span className="lg:hidden">{t('EN', '中')}</span>
        <span className="hidden lg:inline">中 / EN</span>
      </button>

      <button type="button" data-testid="theme-cycle-mobile-btn" onClick={() => setMode(nextOption.mode)}
        aria-label={t(`当前外观：${activeLabel}，点击切换为${nextLabel}`, `Theme: ${activeLabel}. Switch to ${nextLabel}`)}
        title={t(`外观：${activeLabel}（切换为${nextLabel}）`, `Theme: ${activeLabel} (switch to ${nextLabel})`)}
        className="sm:hidden h-7 w-[26px] rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink-body)] hover:text-[var(--ink)] inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors">
        <ActiveIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      </button>

      <div role="radiogroup" aria-label={t('外观主题', 'Theme mode')} data-testid="theme-switcher"
        className="hidden sm:inline-flex items-center h-7 lg:h-8 p-0.5 gap-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] shrink-0">
        {THEME_OPTIONS.map((opt) => {
          const active = mode === opt.mode;
          const label = labelOf(opt);
          const Icon = opt.Icon;
          return (
            <button key={opt.mode} type="button" role="radio" aria-checked={active} aria-label={label} title={label}
              data-testid={`theme-option-${opt.mode}`} onClick={() => setMode(opt.mode)}
              className={`h-[22px] lg:h-[26px] w-[20px] lg:w-[22px] xl:w-[26px] rounded-[4px] inline-flex items-center justify-center cursor-pointer transition-colors ${
                active ? 'bg-[var(--surface)] text-[var(--ink)] shadow-[var(--sort-pill-shadow)]' : 'bg-transparent text-[var(--ink-muted)] hover:text-[var(--ink)]'
              }`}>
              <Icon className="w-3 h-3 lg:w-3.5 lg:h-3.5 shrink-0" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      <button type="button" data-testid={settingsTestId} aria-label={readiness.title} title={readiness.title}
        onClick={onOpenModelSetup} className="fn-hub-ctrl-btn">
        <Settings className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" aria-hidden="true" />
        <span className="whitespace-nowrap">{t('AI 设置', 'AI Settings')}</span>
        <span data-testid={settingsDotTestId} className={readiness.isReady ? 'fn-hub-dot-ready' : 'fn-hub-dot-idle'}
          style={{ backgroundColor: readiness.isReady ? '#16A34A' : '#9AA1AE' }} title={readiness.title} aria-hidden="true" />
      </button>

      {cloudAuth.enabled && cloudAuth.user?.isGuest && <GuestSessionControl locale={locale} />}
      {cloudAuth.enabled && cloudAuth.user && !cloudAuth.user.isGuest && (
        <>
          <button type="button" data-testid="cloud-account-btn" onClick={() => setAccountModalOpen(true)} className="fn-hub-ctrl-btn"
            aria-label={t(`账号与个人 MCP Key（${cloudAuth.user.email ?? '已登录'}）`, `Account & Personal MCP Key (${cloudAuth.user.email ?? 'Signed in'})`)}
            title={cloudAuth.user.email ?? t('账号与 MCP Key', 'Account & MCP Key')}>
            <KeyRound className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
            <span className="hidden md:inline whitespace-nowrap max-w-[110px] truncate">
              {cloudAuth.user.displayName || cloudAuth.user.email?.split('@')[0] || t('账号', 'Account')}
            </span>
          </button>
          <CloudAccountModal open={accountModalOpen} locale={locale} onClose={() => setAccountModalOpen(false)} />
        </>
      )}
    </div>
  );
}
