import React, { useEffect } from 'react';
import { AlertCircle, ArrowRight, CheckCircle2, Download, ExternalLink, Info, Loader2, RefreshCw, X } from 'lucide-react';
import type { AppLocale } from '../domain/i18n';
import {
  clampPercent,
  formatByteSize,
  formatVersionTag,
  resolveUpdateErrorRecoveryMode,
  sanitizePlainReleaseNotes,
  useDesktopUpdater,
  type DesktopUpdateState,
} from '../domain/desktopUpdater';

export interface DesktopUpdateModalProps {
  locale: AppLocale;
}

const CLS_PRIMARY =
  'h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap disabled:border disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';

const CLS_SECONDARY =
  'h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink-body)] hover:text-[var(--ink)] text-[12px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';

const CLS_LINK =
  'h-8 px-2 rounded-[6px] text-[12px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-tint)] inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap';

function formatReleaseDate(raw: string | null | undefined, isEn: boolean): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(isEn ? 'en-US' : 'zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
}

function resolveModalCopy(state: DesktopUpdateState, isEn: boolean): { title: string; subtitle: string } {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  switch (state.status) {
    case 'checking':
      return {
        title: t('正在检查更新', 'Checking for updates'),
        subtitle: t('正在连接发布页确认是否有新版本可用。', 'Checking releases for a newer desktop version.'),
      };
    case 'available':
      return {
        title: t('发现新版本', 'Update available'),
        subtitle: t('下载完成后重启即可升级，研究项目与本地数据会完整保留。', 'Restart after downloading to upgrade. Your projects and local data stay intact.'),
      };
    case 'downloading':
      return {
        title: t('正在下载更新', 'Downloading update'),
        subtitle: t('你可以关闭窗口让更新在后台继续下载。', 'You can close this dialog and continue working while it downloads.'),
      };
    case 'downloaded':
      return {
        title: t('更新已准备就绪', 'Update ready to install'),
        subtitle: t('重启 FieldNotes 即可完成安装并自动回到工作区。', 'Restart FieldNotes to install the update and reopen your workspace.'),
      };
    case 'not-available':
      return {
        title: t('已是最新版本', 'You are up to date'),
        subtitle: t('当前安装的桌面端已是最新发布版本。', 'Your installed desktop app is the latest release.'),
      };
    case 'unsupported':
      return {
        title: t('桌面更新说明', 'Desktop updates'),
        subtitle: t('自动更新仅在正式打包的桌面客户端中可用。', 'Automatic updates are only available in packaged desktop builds.'),
      };
    case 'error': {
      const recoveryMode = resolveUpdateErrorRecoveryMode(state);
      if (recoveryMode === 'relaunch') {
        return {
          title: t('安装未能完成', 'Update install failed'),
          subtitle: t(
            '本地服务已停止。请重启原版 FieldNotes 恢复工作，或前往发布页手动下载安装。',
            'The local service has already stopped. Relaunch FieldNotes to resume working, or download from the release page.',
          ),
        };
      }
      if (recoveryMode === 'retry_install') {
        return {
          title: t('未能安全关闭本地服务', 'Could not stop local service'),
          subtitle: t(
            '本地数据关闭失败，尚未开始安装更新。请重试安装或前往发布页下载。',
            'Local data did not close cleanly, so installation was not started. Retry install or visit the release page.',
          ),
        };
      }
      return {
        title: t('检查更新失败', 'Update check failed'),
        subtitle: t('请检查网络连接后重试，或直接打开版本发布页下载。', 'Check your network connection and retry, or download from the release page.'),
      };
    }
    default:
      return {
        title: t('软件更新', 'Software update'),
        subtitle: t('检查并管理 FieldNotes 桌面端版本。', 'Check and manage FieldNotes desktop releases.'),
      };
  }
}

export function DesktopUpdateModal({ locale }: DesktopUpdateModalProps) {
  const updater = useDesktopUpdater();
  const isEn = locale === 'en';
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const { isAvailable, modalOpen, state, installing, closeModal } = updater;

  useEffect(() => {
    if (!isAvailable || !modalOpen || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !installing) {
        event.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isAvailable, modalOpen, installing, closeModal]);

  if (!isAvailable || !modalOpen || !state) return null;

  const { title, subtitle } = resolveModalCopy(state, isEn);
  const recoveryMode = resolveUpdateErrorRecoveryMode(state);
  const currentTag = formatVersionTag(state.currentVersion) || state.currentVersion;
  const availableTag = formatVersionTag(state.availableVersion);
  const showTargetVersion =
    Boolean(availableTag) &&
    (state.status === 'available' || state.status === 'downloading' || state.status === 'downloaded');
  const releaseDateLabel = formatReleaseDate(state.releaseDate, isEn);
  const plainNotes = sanitizePlainReleaseNotes(state.releaseNotes);
  const pct = clampPercent(state.progress?.percent ?? 0);
  const transferredBytes = state.progress?.transferred ?? 0;
  const totalBytes = state.progress?.total ?? 0;
  const bytesPerSecond = state.progress?.bytesPerSecond ?? 0;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-[var(--scrim)] p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget && !installing) {
          closeModal();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="desktop-update-modal-title"
        data-testid="desktop-update-modal"
        className="w-full max-w-[460px] rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-modal)] overflow-hidden text-[var(--ink)]"
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-[var(--border-subtle)]">
          <div className="min-w-0 space-y-1">
            <h2 id="desktop-update-modal-title" className="text-[15px] font-semibold leading-snug text-[var(--ink)]">
              {title}
            </h2>
            <p className="text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            data-testid="desktop-update-close-btn"
            aria-label={t('关闭更新窗口', 'Close update dialog')}
            disabled={installing}
            onClick={closeModal}
            className="h-7 w-7 shrink-0 rounded-[6px] border border-transparent hover:border-[var(--border)] hover:bg-[var(--subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center justify-center cursor-pointer transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3.5">
          <div
            data-testid="desktop-update-version-compare"
            className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 tabular-nums"
          >
            <div className="inline-flex items-center gap-2 text-[13px]">
              <span className="font-medium text-[var(--ink-body)]">{currentTag}</span>
              {showTargetVersion && (
                <>
                  <ArrowRight className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0" aria-hidden="true" />
                  <span className="font-semibold text-[var(--accent-text)]">{availableTag}</span>
                </>
              )}
            </div>
            {releaseDateLabel && (
              <span className="text-[11.5px] text-[var(--ink-secondary)]">
                {t(`发布于 ${releaseDateLabel}`, `Released ${releaseDateLabel}`)}
              </span>
            )}
          </div>

          {state.status === 'checking' && (
            <div className="flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)] py-1">
              <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span>{t('正在获取最新版本信息…', 'Fetching the latest release details…')}</span>
            </div>
          )}

          {state.status === 'not-available' && (
            <div className="rounded-[6px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3.5 py-2.5 flex items-center gap-2 text-[12.5px] text-[var(--success-text)]">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{t(`FieldNotes ${currentTag} 已是最新版本。`, `FieldNotes ${currentTag} is up to date.`)}</span>
            </div>
          )}

          {state.status === 'downloading' && (
            <div data-testid="desktop-update-progress" className="space-y-2">
              <div className="h-2 w-full rounded-[4px] bg-[var(--subtle)] border border-[var(--border-subtle)] overflow-hidden">
                <div
                  className="h-full rounded-[4px] bg-[var(--accent)] transition-[width] duration-200"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                <span className="font-medium text-[var(--ink-body)]">
                  {t(`已下载 ${pct}%`, `${pct}% downloaded`)}
                </span>
                <span>
                  {totalBytes > 0
                    ? `${formatByteSize(transferredBytes)} / ${formatByteSize(totalBytes)}`
                    : formatByteSize(transferredBytes)}
                  {bytesPerSecond > 0 ? ` · ${formatByteSize(bytesPerSecond)}/s` : ''}
                </span>
              </div>
            </div>
          )}

          {state.status === 'downloaded' && (
            <div className="rounded-[6px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3.5 py-2.5 flex items-center gap-2 text-[12.5px] text-[var(--success-text)]">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                {availableTag
                  ? t(`${availableTag} 已下载完成，重启后即可生效。`, `${availableTag} is downloaded and ready to install on restart.`)
                  : t('新版本已下载完成，重启后即可生效。', 'The update is downloaded and ready to install on restart.')}
              </span>
            </div>
          )}

          {state.status === 'unsupported' && (
            <div
              data-testid="desktop-update-unsupported"
              className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 flex items-start gap-2 text-[12px] leading-relaxed text-[var(--ink-secondary)]"
            >
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-[var(--ink-secondary)]" aria-hidden="true" />
              <span>
                {t(
                  '当前运行的是本地开发或未签名构建，无法自动覆盖安装。你可以前往发布页查看正式安装包。',
                  'This is a local development or unpackaged build, so in-app updates are disabled. Visit the release page to download packaged builds.',
                )}
              </span>
            </div>
          )}

          {state.status === 'error' && (
            <div
              data-testid="desktop-update-error"
              role="alert"
              className="rounded-[6px] border border-[var(--danger-border)] bg-[var(--danger-tint)] px-3.5 py-2.5 flex items-start gap-2 text-[12px] leading-relaxed text-[var(--danger-text)]"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {state.errorMessage?.trim() ||
                  (recoveryMode === 'relaunch'
                    ? t('安装更新时发生异常，请重启原应用恢复工作。', 'An error occurred while installing the update. Relaunch FieldNotes to resume working.')
                    : recoveryMode === 'retry_install'
                      ? t('关闭本地服务时发生异常，尚未开始安装。', 'An error occurred while stopping the local service. Installation was not started.')
                      : t('暂时无法获取更新信息，请稍后重试。', 'Unable to fetch update information right now. Please try again later.'))}
              </span>
            </div>
          )}

          {plainNotes && (state.status === 'available' || state.status === 'downloading' || state.status === 'downloaded' || state.status === 'not-available') && (
            <div className="space-y-1.5">
              <p className="text-[11.5px] font-medium text-[var(--ink-secondary)]">
                {t('更新说明', 'Release notes')}
              </p>
              <div
                data-testid="desktop-update-release-notes"
                className="max-h-[168px] overflow-y-auto fn-scroll rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--ink-body)] whitespace-pre-line break-words"
              >
                {plainNotes}
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--rail-bg)] flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {state.status !== 'checking' && (
              <button
                type="button"
                data-testid="desktop-update-release-page-btn"
                onClick={() => void updater.openReleasePage(state.releaseUrl)}
                className={CLS_LINK}
              >
                <span>{t('查看发布页', 'View release page')}</span>
                <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {state.status === 'available' && (
              <>
                <button
                  type="button"
                  data-testid="desktop-update-skip-btn"
                  onClick={() => void updater.dismissCurrentVersion()}
                  className={CLS_SECONDARY}
                >
                  {t('跳过此版本', 'Skip this version')}
                </button>
                <button
                  type="button"
                  data-testid="desktop-update-later-btn"
                  onClick={closeModal}
                  className={CLS_SECONDARY}
                >
                  {t('稍后提醒', 'Remind me later')}
                </button>
                <button
                  type="button"
                  data-testid="desktop-update-download-btn"
                  onClick={() => void updater.downloadUpdate()}
                  className={CLS_PRIMARY}
                >
                  <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('下载更新', 'Download update')}</span>
                </button>
              </>
            )}

            {state.status === 'downloading' && (
              <>
                <button
                  type="button"
                  data-testid="desktop-update-background-btn"
                  onClick={closeModal}
                  className={CLS_SECONDARY}
                >
                  {t('后台下载', 'Continue in background')}
                </button>
                <button
                  type="button"
                  data-testid="desktop-update-downloading-btn"
                  disabled
                  className={CLS_PRIMARY}
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                  <span>{t('正在下载…', 'Downloading…')}</span>
                </button>
              </>
            )}

            {state.status === 'downloaded' && (
              <>
                <button
                  type="button"
                  data-testid="desktop-update-later-btn"
                  disabled={installing}
                  onClick={closeModal}
                  className={CLS_SECONDARY}
                >
                  {t('稍后提醒', 'Remind me later')}
                </button>
                <button
                  type="button"
                  data-testid="desktop-update-install-btn"
                  disabled={installing}
                  onClick={() => void updater.quitAndInstall()}
                  className={CLS_PRIMARY}
                >
                  {installing ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                      <span>{t('正在重启…', 'Restarting…')}</span>
                    </>
                  ) : (
                    <span>{t('重启并安装', 'Restart & install')}</span>
                  )}
                </button>
              </>
            )}

            {state.status === 'checking' && (
              <>
                <button
                  type="button"
                  data-testid="desktop-update-footer-close-btn"
                  onClick={closeModal}
                  className={CLS_SECONDARY}
                >
                  {t('关闭', 'Close')}
                </button>
                <button
                  type="button"
                  data-testid="desktop-update-checking-btn"
                  disabled
                  className={CLS_PRIMARY}
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                  <span>{t('正在检查…', 'Checking…')}</span>
                </button>
              </>
            )}

            {(state.status === 'not-available' || state.status === 'idle') && (
              <>
                <button
                  type="button"
                  data-testid="desktop-update-footer-close-btn"
                  onClick={closeModal}
                  className={CLS_SECONDARY}
                >
                  {t('关闭', 'Close')}
                </button>
                <button
                  type="button"
                  data-testid="desktop-update-recheck-btn"
                  onClick={() => void updater.checkForUpdates()}
                  className={CLS_PRIMARY}
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('重新检查', 'Check again')}</span>
                </button>
              </>
            )}

            {state.status === 'error' && (
              <>
                <button
                  type="button"
                  data-testid="desktop-update-footer-close-btn"
                  disabled={installing}
                  onClick={closeModal}
                  className={CLS_SECONDARY}
                >
                  {t('关闭', 'Close')}
                </button>
                {recoveryMode === 'relaunch' ? (
                  <button
                    type="button"
                    data-testid="desktop-update-relaunch-btn"
                    disabled={installing}
                    onClick={() => void updater.quitAndInstall()}
                    className={CLS_PRIMARY}
                  >
                    {installing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                        <span>{t('正在重启…', 'Relaunching…')}</span>
                      </>
                    ) : (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('重启原应用', 'Relaunch FieldNotes')}</span>
                      </>
                    )}
                  </button>
                ) : recoveryMode === 'retry_install' ? (
                  <button
                    type="button"
                    data-testid="desktop-update-retry-install-btn"
                    disabled={installing}
                    onClick={() => void updater.quitAndInstall()}
                    className={CLS_PRIMARY}
                  >
                    {installing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                        <span>{t('正在重启…', 'Restarting…')}</span>
                      </>
                    ) : (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('重试安装', 'Retry install')}</span>
                      </>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="desktop-update-retry-btn"
                    onClick={() => void updater.checkForUpdates()}
                    className={CLS_PRIMARY}
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('重试', 'Retry')}</span>
                  </button>
                )}
              </>
            )}

            {state.status === 'unsupported' && (
              <button
                type="button"
                data-testid="desktop-update-footer-close-btn"
                onClick={closeModal}
                className={CLS_SECONDARY}
              >
                {t('关闭', 'Close')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
