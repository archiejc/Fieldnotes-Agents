import React, { useLayoutEffect, useRef, useState } from 'react';
import { LogOut, X } from 'lucide-react';
import type { AppLocale } from '../domain/i18n';
import { useCloudAuth } from '../auth/CloudAuthContext';

export interface GuestExitConfirmModalProps {
  open: boolean;
  locale: AppLocale;
  busy?: boolean;
  onKeepWorking: () => void;
  onConfirmExit: () => void;
  onSwitchToGoogle: () => void;
}

export const GuestExitConfirmModal: React.FC<GuestExitConfirmModalProps> = ({
  open,
  locale,
  busy = false,
  onKeepWorking,
  onConfirmExit,
  onSwitchToGoogle,
}) => {
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDialogElement>(null);
  const keepWorkingBtnRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement;
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    }
    keepWorkingBtnRef.current?.focus();
    return () => {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
      }
      if (trigger instanceof HTMLElement && trigger !== document.body && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const onKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Tab') return;
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled');
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (!first || !last) {
      event.preventDefault();
    } else if (event.shiftKey && event.target === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="guest-exit-confirm-title"
      aria-describedby="guest-exit-confirm-desc"
      data-testid="guest-exit-confirm-modal"
      className="m-auto w-[calc(100%-2rem)] max-w-[440px] rounded-[8px] border-0 bg-transparent p-0 shadow-[var(--shadow-modal)] backdrop:bg-[var(--scrim)]"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onKeepWorking();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onKeepWorking();
      }}
      onKeyDown={onKeyDown}
    >
      <div className="w-full bg-[var(--surface)] border border-[var(--border)] rounded-[8px] p-5 space-y-4 text-left">
        <div className="flex items-start justify-between gap-3">
          <h2 id="guest-exit-confirm-title" className="text-[15px] font-semibold text-[var(--ink)] leading-snug">
            {isEn ? 'Exit and clear your guest work?' : '退出并清空本次成果？'}
          </h2>
          <button
            type="button"
            aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
            disabled={busy}
            onClick={onKeepWorking}
            className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] transition-colors shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <p id="guest-exit-confirm-desc" className="text-[13px] leading-relaxed text-[var(--ink-secondary)]">
          {isEn
            ? 'Your sources, excerpts, graph, and reports will be permanently deleted right away and cannot be recovered. Export anything you want to keep first.'
            : '你添加的资料、摘录、图谱和报告会立即永久删除，无法恢复。需要留存的内容，请先导出备份。'}
        </p>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={keepWorkingBtnRef}
            type="button"
            data-testid="guest-exit-keep-btn"
            disabled={busy}
            onClick={onKeepWorking}
            className="h-[36px] px-4 rounded-[6px] bg-[var(--surface)] hover:bg-[var(--subtle)] border border-[var(--border)] text-[13px] font-medium text-[var(--ink-body)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isEn ? 'Keep working' : '继续使用'}
          </button>
          <button
            type="button"
            data-testid="guest-exit-confirm-btn"
            disabled={busy}
            onClick={onConfirmExit}
            className="h-[36px] px-4 rounded-[6px] bg-[var(--danger)] hover:bg-[var(--danger-hover)] border border-[var(--danger)] hover:border-[var(--danger-hover)] text-[13px] font-semibold text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{isEn ? 'Exit & clear' : '退出并清空'}</span>
          </button>
        </div>

        <button
          type="button"
          data-testid="guest-switch-google-btn"
          disabled={busy}
          onClick={onSwitchToGoogle}
          className="fn-guest-switch-link"
        >
          {isEn
            ? "Sign in with Google instead (this guest work will also be deleted and won't transfer)"
            : '改用 Google 账号登录（本次游客成果同样会删除，不会转入账号）'}
        </button>
      </div>
    </dialog>
  );
};

export interface GuestSessionControlProps {
  locale: AppLocale;
}

export function GuestSessionControl({ locale }: GuestSessionControlProps) {
  const isEn = locale === 'en';
  const cloudAuth = useCloudAuth();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const handleConfirmExit = () => {
    setConfirmOpen(false);
    void cloudAuth.requestGuestExit();
  };

  // CRITICAL (Spec §C5): Call signInWithGoogle() synchronously inside the click handler
  // with NO preceding await network call, so Safari does not block the Google popup.
  const handleSwitchToGoogle = () => {
    setConfirmOpen(false);
    void cloudAuth.signInWithGoogle();
  };

  const ariaLabel = isEn ? 'Guest · Exit & clear' : '游客体验 · 退出并清空';

  return (
    <>
      <button
        type="button"
        data-testid="guest-session-control-btn"
        onClick={() => setConfirmOpen(true)}
        className="fn-hub-ctrl-btn fn-guest-topbar-btn"
        aria-label={ariaLabel}
        title={ariaLabel}
      >
        <LogOut className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" aria-hidden="true" />
        <span className="hidden lg:inline whitespace-nowrap">
          {isEn ? 'Guest · Exit & clear' : '游客体验 · 退出并清空'}
        </span>
        <span className="lg:hidden whitespace-nowrap">
          {isEn ? 'Exit' : '退出'}
        </span>
      </button>
      <GuestExitConfirmModal
        open={confirmOpen}
        locale={locale}
        busy={cloudAuth.clearingGuest}
        onKeepWorking={() => setConfirmOpen(false)}
        onConfirmExit={handleConfirmExit}
        onSwitchToGoogle={handleSwitchToGoogle}
      />
    </>
  );
}
