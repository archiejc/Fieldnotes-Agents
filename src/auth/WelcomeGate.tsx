import React, { useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { LOCALE_STORAGE_KEY, resolveInitialLocale, type AppLocale } from '../domain/i18n';
import type { GuestNoticeKind } from './guestSession';

export interface WelcomeGateProps {
  guestEntryEnabled?: boolean;
  signingIn?: boolean;
  startingGuest?: boolean;
  popupBlockedOrEmbedded?: boolean;
  authError?: string | null;
  guestNotice?: GuestNoticeKind | null;
  guestErrorCode?: string | null;
  guestErrorMessage?: string | null;
  standaloneAuthUrl?: string;
  onSignInWithGoogle: () => void;
  onStartGuest: () => void;
  locale?: AppLocale;
  onLocaleChange?: (next: AppLocale) => void;
}

function persistLocale(next: AppLocale): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    }
  } catch { /* ignore storage errors */ }
}

function resolveGuestNoticeText(
  guestNotice: GuestNoticeKind | null | undefined,
  guestErrorCode: string | null | undefined,
  guestErrorMessage: string | null | undefined,
  isEn: boolean,
): { text: string; tone: 'neutral' | 'accent' | 'danger' } | null {
  if (guestErrorCode === 'GUEST_RATE_LIMITED') {
    return {
      tone: 'danger',
      text: isEn
        ? 'Too many guest visits from this network. Try again later, or sign in with Google.'
        : '当前网络的游客体验次数较多，请稍后再试，或使用 Google 账号登录。',
    };
  }
  if (guestErrorCode === 'GUEST_AT_CAPACITY') {
    return {
      tone: 'danger',
      text: isEn
        ? 'Guest visits are currently at capacity. Try again later, or sign in with Google.'
        : '当前游客体验人数较多，请稍后再试，或使用 Google 账号登录。',
    };
  }
  if (guestErrorCode === 'GUEST_DISABLED') {
    return {
      tone: 'neutral',
      text: isEn
        ? 'Guest visits are currently unavailable. Please sign in with Google.'
        : '游客体验当前未开放，请使用 Google 账号登录。',
    };
  }
  if (guestErrorMessage) {
    return { tone: 'danger', text: guestErrorMessage };
  }
  if (guestNotice === 'cleared') {
    return {
      tone: 'accent',
      text: isEn ? 'Your guest work has been cleared.' : '本次游客成果已清空。',
    };
  }
  if (guestNotice === 'ended') {
    return {
      tone: 'neutral',
      text: isEn
        ? 'This guest visit has ended and its content was cleared.'
        : '这次游客体验已结束，内容已清除。',
    };
  }
  return null;
}

export const WelcomeGate: React.FC<WelcomeGateProps> = ({
  guestEntryEnabled = true,
  signingIn = false,
  startingGuest = false,
  popupBlockedOrEmbedded = false,
  authError = null,
  guestNotice = null,
  guestErrorCode = null,
  guestErrorMessage = null,
  standaloneAuthUrl,
  onSignInWithGoogle,
  onStartGuest,
  locale: controlledLocale,
  onLocaleChange,
}) => {
  const [localLocale, setLocalLocale] = useState<AppLocale>(() => resolveInitialLocale());
  const locale = controlledLocale ?? localLocale;
  const isEn = locale === 'en';
  const busy = signingIn || startingGuest;

  const handleToggleLocale = () => {
    const next: AppLocale = isEn ? 'zh' : 'en';
    persistLocale(next);
    if (onLocaleChange) onLocaleChange(next);
    else setLocalLocale(next);
  };

  const notice = resolveGuestNoticeText(guestNotice, guestErrorCode, guestErrorMessage, isEn);

  return (
    <div className="fn-welcome-page" data-testid="welcome-gate">
      <main className="fn-welcome-card">
        <div className="fn-welcome-header">
          <span className="fn-welcome-brand">FieldNotes</span>
          <button
            type="button"
            data-testid="welcome-language-toggle-btn"
            onClick={handleToggleLocale}
            className="fn-welcome-lang-btn"
            aria-label={isEn ? 'Switch language to Chinese' : '切换界面语言为英文'}
          >
            中 / EN
          </button>
        </div>

        <div className="fn-welcome-copy">
          <h1 className="fn-welcome-title">
            {isEn ? 'Start your research' : '开始你的研究'}
          </h1>
          <p className="fn-welcome-subtitle">
            {isEn
              ? 'Organize papers, interviews, and field notes into a traceable research archive.'
              : '把文献、访谈和田野记录整理成可溯源的研究档案。'}
          </p>
        </div>

        {notice && (
          <div
            role={notice.tone === 'danger' ? 'alert' : 'status'}
            data-testid="welcome-notice"
            className={`fn-welcome-notice${
              notice.tone === 'accent'
                ? ' fn-welcome-notice--accent'
                : notice.tone === 'danger'
                  ? ' fn-welcome-notice--danger'
                  : ''
            }`}
          >
            {notice.text}
          </div>
        )}

        {authError && (
          <div role="alert" data-testid="welcome-auth-error" className="fn-welcome-notice fn-welcome-notice--danger">
            {authError}
          </div>
        )}

        <div className="fn-welcome-group">
          <button
            type="button"
            data-testid="welcome-google-signin-btn"
            disabled={busy}
            onClick={onSignInWithGoogle}
            className="fn-welcome-btn-primary"
          >
            {signingIn ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>{isEn ? 'Opening Google Sign-In…' : '正在打开 Google 登录…'}</span>
              </>
            ) : (
              <span>{isEn ? 'Sign in with Google' : '使用 Google 账号登录'}</span>
            )}
          </button>
          <p className="fn-welcome-caption">
            {isEn
              ? 'Your work is saved, so you can pick up where you left off.'
              : '成果长期保存，下次登录可以接着做。'}
          </p>

          {popupBlockedOrEmbedded && standaloneAuthUrl && (
            <a
              href={standaloneAuthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="fn-welcome-link-btn"
            >
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isEn ? 'Open in Browser to Sign In' : '在新标签页打开以登录'}</span>
            </a>
          )}
        </div>

        {guestEntryEnabled && (
          <>
            <hr className="fn-welcome-divider" />
            <div className="fn-welcome-group" data-testid="welcome-guest-section">
              <button
                type="button"
                data-testid="welcome-guest-signin-btn"
                disabled={busy}
                onClick={onStartGuest}
                className="fn-welcome-btn-secondary"
              >
                {startingGuest ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>{isEn ? 'Starting guest visit…' : '正在进入游客体验…'}</span>
                  </>
                ) : (
                  <span>{isEn ? 'Try as a guest' : '以游客身份体验'}</span>
                )}
              </button>
              <p className="fn-welcome-caption" data-testid="welcome-guest-caption">
                {isEn ? (
                  <>
                    No account needed. When you exit, everything from this visit is{' '}
                    <strong>permanently deleted and cannot be recovered</strong>.
                  </>
                ) : (
                  <>
                    不需要账号。退出后，本次所有成果会被<strong>永久删除，无法恢复</strong>。
                  </>
                )}
              </p>
            </div>
          </>
        )}
      </main>
    </div>
  );
};

export type GuestClearErrorKind = 'confirmed_retained' | 'unknown_status';

export interface GuestClearingScreenProps {
  error?: string | null;
  errorKind?: GuestClearErrorKind | null;
  onRetry: () => void;
  onReturnToWorkspace: () => void;
  locale?: AppLocale;
}

export const GuestClearingScreen: React.FC<GuestClearingScreenProps> = ({
  error = null,
  errorKind = null,
  onRetry,
  onReturnToWorkspace,
  locale: controlledLocale,
}) => {
  const locale = controlledLocale ?? resolveInitialLocale();
  const isEn = locale === 'en';
  const confirmedRetained = errorKind === 'confirmed_retained' || (errorKind === null && Boolean(error));

  return (
    <div className="fn-guest-clearing-page" data-testid="guest-clearing-screen">
      <div className="fn-guest-clearing-card">
        {error ? (
          <>
            <div className="space-y-1.5">
              <h1 className="text-[17px] font-semibold text-[var(--ink)] leading-snug">
                {confirmedRetained
                  ? (isEn ? 'Could not clear yet' : '尚未清空完成')
                  : (isEn ? 'Could not confirm clearing' : '暂时无法确认是否已清空')}
              </h1>
              <p role="alert" data-testid="guest-clear-error-message" className="text-[13.5px] leading-relaxed text-[var(--ink-secondary)]">
                {confirmedRetained
                  ? (isEn
                      ? 'Not cleared yet. Your work is still here. Please try again.'
                      : '还没有清空成功，内容仍然保留。请重试。')
                  : (isEn
                      ? 'Could not confirm whether your work was cleared. Please try again.'
                      : '暂时无法确认是否已清空，请重试。')}
              </p>
            </div>
            <div className="fn-guest-clearing-actions">
              {confirmedRetained && (
                <button
                  type="button"
                  data-testid="guest-clear-return-btn"
                  onClick={onReturnToWorkspace}
                  className="h-[36px] px-4 rounded-[6px] bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[13px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                >
                  {isEn ? 'Return to workspace' : '回到工作区'}
                </button>
              )}
              <button
                type="button"
                data-testid="guest-clear-retry-btn"
                onClick={onRetry}
                className="h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] border border-[var(--accent-hover)] text-[13px] font-semibold text-white cursor-pointer transition-colors"
              >
                {isEn ? 'Retry' : '重试'}
              </button>
            </div>
          </>
        ) : (
          <div className="inline-flex items-center justify-center gap-2.5 text-[14px] font-medium text-[var(--ink-secondary)]" role="status" aria-live="polite">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
            <span>{isEn ? 'Clearing…' : '正在清空…'}</span>
          </div>
        )}
      </div>
    </div>
  );
};

export interface AuthRetryGateScreenProps {
  mode: 'config_unavailable' | 'guest_restore_unavailable';
  retrying?: boolean;
  onRetry: () => void;
  locale?: AppLocale;
}

export const AuthRetryGateScreen: React.FC<AuthRetryGateScreenProps> = ({
  mode,
  retrying = false,
  onRetry,
  locale: controlledLocale,
}) => {
  const [localLocale, setLocalLocale] = useState<AppLocale>(() => resolveInitialLocale());
  const locale = controlledLocale ?? localLocale;
  const isEn = locale === 'en';
  const isGuestRestore = mode === 'guest_restore_unavailable';

  const handleToggleLocale = () => {
    const next: AppLocale = isEn ? 'zh' : 'en';
    persistLocale(next);
    setLocalLocale(next);
  };

  return (
    <div
      className="fn-welcome-page"
      data-testid={isGuestRestore ? 'guest-restore-retry-gate' : 'auth-config-retry-gate'}
    >
      <main className="fn-welcome-card">
        <div className="fn-welcome-header">
          <span className="fn-welcome-brand">FieldNotes</span>
          <button
            type="button"
            onClick={handleToggleLocale}
            className="fn-welcome-lang-btn"
            aria-label={isEn ? 'Switch language to Chinese' : '切换界面语言为英文'}
          >
            中 / EN
          </button>
        </div>
        <div className="fn-welcome-copy">
          <h1 className="fn-welcome-title">
            {isGuestRestore
              ? (isEn ? 'Unable to verify your guest visit' : '暂时无法恢复游客体验')
              : (isEn ? 'Unable to reach FieldNotes' : '暂时无法连接 FieldNotes 服务')}
          </h1>
          <p role="alert" className="fn-welcome-subtitle">
            {isGuestRestore
              ? (isEn
                  ? 'A temporary server or network error prevented verifying your guest visit. Your session and unsent drafts have been kept. Please retry.'
                  : '因网络或服务暂时不可用，未能确认当前游客会话状态。你的游客令牌与未发送草稿已完整保留，请重试。')
              : (isEn
                  ? 'The sign-in service is temporarily unavailable. Please check your connection and retry.'
                  : '登录配置服务暂时不可用，请检查网络连接后重试。')}
          </p>
        </div>
        <div className="fn-welcome-group">
          <button
            type="button"
            data-testid={isGuestRestore ? 'guest-restore-retry-btn' : 'auth-config-retry-btn'}
            disabled={retrying}
            onClick={onRetry}
            className="fn-welcome-btn-primary"
          >
            {retrying ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>{isEn ? 'Retrying…' : '正在重试…'}</span>
              </>
            ) : (
              <span>{isEn ? 'Retry' : '重试'}</span>
            )}
          </button>
        </div>
      </main>
    </div>
  );
};
