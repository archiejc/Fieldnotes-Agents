import React, { useRef, useState } from 'react';
import { FileJson, KeyRound, Loader2 } from 'lucide-react';
import { useLocale } from '../domain/i18n';
import { saveGoogleDriveClientConfig } from '../lib/googleDriveAuth';

export interface GoogleSignInButtonProps {
  onClick: () => void;
  loading?: boolean;
  disabled?: boolean;
  label?: string;
  testId?: string;
}

/**
 * Official "Sign in with Google" Material button styling (standard 4-color Google G mark,
 * neutral surface, subtle border, medium weight label) adapted with Light/Dark CSS variables.
 */
export function GoogleSignInButton({
  onClick,
  loading = false,
  disabled = false,
  label = 'Sign in with Google',
  testId = 'google-signin-btn',
}: GoogleSignInButtonProps) {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled || loading}
      onClick={onClick}
      className="gsi-material-button inline-flex items-center justify-center h-10 px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] active:bg-[var(--accent-tint)] text-[var(--ink)] text-[14px] font-medium tracking-[0.15px] shadow-xs transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer select-none"
    >
      <span className="inline-flex items-center gap-2.5">
        <span className="w-[18px] h-[18px] shrink-0 flex items-center justify-center">
          {loading ? (
            <Loader2
              className="w-4 h-4 animate-spin text-[var(--accent-text)]"
              aria-hidden="true"
            />
          ) : (
            <svg
              version="1.1"
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 48 48"
              className="block w-[18px] h-[18px]"
              aria-hidden="true"
            >
              <path
                fill="#EA4335"
                d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
              />
              <path
                fill="#4285F4"
                d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
              />
              <path
                fill="#FBBC05"
                d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
              />
              <path
                fill="#34A853"
                d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
              />
              <path fill="none" d="M0 0h48v48H0z" />
            </svg>
          )}
        </span>
        <span className="gsi-material-button-contents whitespace-nowrap">
          {label}
        </span>
      </span>
    </button>
  );
}

export interface DriveAuthWaitingNoticeProps {
  authUrl: string;
  isEn: boolean;
}

export function DriveAuthWaitingNotice({
  authUrl,
  isEn,
}: DriveAuthWaitingNoticeProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="drive-auth-waiting-notice"
      className="rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] p-3 text-left space-y-1.5"
    >
      <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--accent-text)]">
        <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
        <span>
          {isEn
            ? 'Waiting for Google authorization in your browser…'
            : '正在等待你在浏览器中完成 Google 授权…'}
        </span>
      </div>
      <p className="text-[12px] leading-relaxed text-[var(--ink-muted)] pl-6">
        {isEn
          ? 'If the sign-in tab did not open automatically, '
          : '如果浏览器未自动弹出登录页，请'}
        <a
          href={authUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="drive-auth-fallback-link"
          className="font-semibold text-[var(--accent-text)] underline hover:opacity-85"
        >
          {isEn ? 'open Google Sign-In manually' : '点击此处手动打开授权页'}
        </a>
        {isEn ? '.' : '。'}
      </p>
    </div>
  );
}

export interface GoogleDriveClientSetupCardProps {
  disabled?: boolean;
  signingIn?: boolean;
  authInProgress?: boolean;
  authUrl?: string | null;
  externalError?: string | null;
  onConfiguredAndSignIn: () => Promise<void>;
  compact?: boolean;
}

export function GoogleDriveClientSetupCard({
  disabled = false,
  signingIn = false,
  authInProgress = false,
  authUrl = null,
  externalError = null,
  onConfiguredAndSignIn,
  compact = false,
}: GoogleDriveClientSetupCardProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);

  const busy =
    disabled || savingConfig || signingIn || (authInProgress && Boolean(authUrl));

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedId = clientId.trim();
    const trimmedSecret = clientSecret.trim();
    if (!trimmedId) {
      setLocalError(
        isEn
          ? 'Enter a Google Desktop OAuth Client ID first.'
          : '请先填入 Google Desktop OAuth Client ID。',
      );
      return;
    }

    setSavingConfig(true);
    setLocalError(null);
    try {
      await saveGoogleDriveClientConfig({
        clientId: trimmedId,
        ...(trimmedSecret ? { clientSecret: trimmedSecret } : {}),
      });
      await onConfiguredAndSignIn();
    } catch (err) {
      setLocalError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save Google OAuth Client ID.'
            : '保存 Google OAuth Client ID 失败。',
      );
    } finally {
      setSavingConfig(false);
    }
  };

  const handleJsonImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setSavingConfig(true);
    setLocalError(null);
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText) as {
        installed?: { client_id?: string; client_secret?: string };
        web?: { client_id?: string; client_secret?: string };
        client_id?: string;
        client_secret?: string;
        clientId?: string;
        clientSecret?: string;
      };

      if (parsed?.installed?.client_id || parsed?.web?.client_id) {
        await saveGoogleDriveClientConfig({ credentialsJson: rawText });
      } else {
        const directId = (parsed?.client_id ?? parsed?.clientId ?? '').trim();
        const directSecret = (
          parsed?.client_secret ??
          parsed?.clientSecret ??
          ''
        ).trim();
        if (!directId) {
          throw new Error(
            isEn
              ? 'Invalid OAuth credentials JSON: missing installed/web client_id.'
              : '无效的 OAuth 凭据 JSON：未找到 installed/web 中的 client_id。',
          );
        }
        await saveGoogleDriveClientConfig({
          clientId: directId,
          ...(directSecret ? { clientSecret: directSecret } : {}),
        });
      }

      await onConfiguredAndSignIn();
    } catch (err) {
      setLocalError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to import OAuth credentials JSON.'
            : '导入 OAuth 凭据 JSON 文件失败。',
      );
    } finally {
      setSavingConfig(false);
    }
  };

  const activeError = localError || externalError;

  return (
    <div
      data-testid="google-drive-client-setup-card"
      className={`rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] ${
        compact ? 'p-4 space-y-3' : 'p-5 space-y-4'
      } text-left`}
    >
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-[8px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] flex items-center justify-center shrink-0">
          <KeyRound className="w-4 h-4" aria-hidden="true" />
        </div>
        <div className="space-y-1 min-w-0">
          <h3 className="text-[14.5px] font-semibold text-[var(--ink)]">
            {isEn
              ? 'One-step Google Drive sign-in setup'
              : '一步完成 Google Drive 登录配置'}
          </h3>
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            {isEn
              ? 'Enter a Google Desktop OAuth Client ID or import client_secret_*.json to sign in with one click in your browser.'
              : '填入 Google Desktop OAuth Client ID 或导入 client_secret_*.json 即可一键网页登录。'}
          </p>
        </div>
      </div>

      <input
        ref={jsonInputRef}
        type="file"
        accept=".json,application/json"
        data-testid="drive-client-json-input"
        onChange={(e) => void handleJsonImport(e)}
        className="sr-only"
      />

      <form onSubmit={(e) => void handleManualSubmit(e)} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <label
              htmlFor="drive-client-id-field"
              className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1"
            >
              {isEn ? 'Google Desktop OAuth Client ID' : 'Google Desktop OAuth Client ID'}
            </label>
            <input
              id="drive-client-id-field"
              data-testid="drive-client-id-input"
              type="text"
              value={clientId}
              disabled={busy}
              onChange={(e) => {
                setClientId(e.target.value);
                if (localError) setLocalError(null);
              }}
              placeholder="1234567890-xxxx.apps.googleusercontent.com"
              className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div>
            <label
              htmlFor="drive-client-secret-field"
              className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1"
            >
              {isEn ? 'Client Secret (Optional)' : 'Client Secret（可选）'}
            </label>
            <input
              id="drive-client-secret-field"
              data-testid="drive-client-secret-input"
              type="password"
              value={clientSecret}
              disabled={busy}
              onChange={(e) => {
                setClientSecret(e.target.value);
                if (localError) setLocalError(null);
              }}
              placeholder={isEn ? 'Optional for Desktop app' : 'Desktop 应用可选填'}
              className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            data-testid="drive-import-client-json-btn"
            disabled={busy}
            onClick={() => jsonInputRef.current?.click()}
            className="min-h-[34px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] hover:border-[var(--border-hover)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            <FileJson className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" />
            <span>
              {isEn ? 'Import client_secret_*.json' : '导入 client_secret_*.json'}
            </span>
          </button>

          <button
            type="submit"
            data-testid="drive-save-client-config-btn"
            disabled={busy || !clientId.trim()}
            className="min-h-[34px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>
              {isEn ? 'Save & Sign in with Google' : '保存并一键网页登录'}
            </span>
          </button>
        </div>
      </form>

      {authInProgress && authUrl && (
        <DriveAuthWaitingNotice authUrl={authUrl} isEn={isEn} />
      )}

      {activeError && (
        <p role="alert" className="text-[12px] text-[var(--danger-text,var(--danger))]">
          {activeError}
        </p>
      )}
    </div>
  );
}
