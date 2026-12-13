import React, { useLayoutEffect, useRef } from 'react';
import { AlertTriangle, Trash2, X } from 'lucide-react';
import { CASE_04_PROJECT_ID } from '../domain/data';
import { formatEditorialProjectTitle, useLocale } from '../domain/i18n';

export interface DeleteProjectConfirmModalProps {
  open: boolean;
  projectId?: string;
  projectTitle: string;
  isLastProject?: boolean;
  failed?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteProjectConfirmModal({
  open,
  projectId,
  projectTitle,
  isLastProject = false,
  busy = false,
  failed = false,
  onCancel,
  onConfirm,
}: DeleteProjectConfirmModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    cancelBtnRef.current?.focus();

    return () => {
      dialog.close();
      // The workbench removes the project menu, including its delete button.
      const returnTo = trigger instanceof HTMLElement && trigger !== document.body && trigger.isConnected
        ? trigger
        : document.querySelector<HTMLElement>('[data-testid="project-switcher-trigger"]');
      returnTo?.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  const cleanTitle = formatEditorialProjectTitle(
    projectTitle,
    isEn,
    projectId === undefined ? undefined : projectId === CASE_04_PROJECT_ID,
  );

  return (
    <dialog
      ref={dialogRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="delete-project-confirm-title"
      aria-describedby="delete-project-confirm-name delete-project-confirm-desc"
      data-testid="delete-project-confirm-modal"
      className="m-auto w-[calc(100%-2rem)] max-w-[440px] rounded-[8px] border-0 bg-transparent p-0 shadow-[0_16px_40px_rgba(17,19,24,0.14)] backdrop:bg-[#111318]/35"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled');
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (!first) {
          event.preventDefault();
        } else if (event.shiftKey && event.target === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && event.target === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      <div className="w-full bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-[6px] bg-[#FDF2F4] border border-[#E8EAEE] flex items-center justify-center shrink-0 text-[#A63446]">
              <AlertTriangle className="w-4.5 h-4.5" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-1">
              <h2
                id="delete-project-confirm-title"
                className="text-[15px] font-semibold text-[#111318] leading-snug"
              >
                {isEn ? 'Delete Research Project?' : '确认删除研究项目？'}
              </h2>
              <p
                id="delete-project-confirm-name"
                className="text-[13px] font-medium text-[#111318] break-words"
              >
                {isEn ? `"${cleanTitle}"` : `「${cleanTitle}」`}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
            disabled={busy}
            onClick={onCancel}
            className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-[#5A606D] hover:text-[#111318] hover:bg-[#F4F5F7] transition-colors shrink-0 cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <p
          id="delete-project-confirm-desc"
          className="text-[13px] leading-relaxed text-[#5A606D]"
        >
          {isLastProject
            ? isEn
              ? 'This cannot be undone and will return to the welcome page.'
              : '删除后无法恢复，并将返回欢迎页。'
            : isEn
              ? 'This action cannot be undone.'
              : '删除后无法恢复。'}
        </p>

        {failed && !busy && (
          <p role="alert" className="text-sm text-[#AD2C22]">
            {isEn ? 'Could not delete the project. Please try again.' : '项目删除失败，请重试。'}
          </p>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={cancelBtnRef}
            type="button"
            data-testid="delete-project-cancel-btn"
            disabled={busy}
            onClick={onCancel}
            className="h-[36px] px-4 rounded-[6px] bg-[#FFFFFF] hover:bg-[#F4F5F7] border border-[#E8EAEE] text-[13px] font-medium text-[#232730] transition-colors cursor-pointer disabled:opacity-50"
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            data-testid="delete-project-confirm-btn"
            disabled={busy}
            onClick={onConfirm}
            className="h-[36px] px-4 rounded-[6px] bg-[#A63446] hover:bg-[#8E2A3A] border border-[#A63446] hover:border-[#8E2A3A] text-[13px] font-semibold text-[#FFFFFF] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {busy
                ? isEn
                  ? 'Deleting…'
                  : '删除中…'
                : isEn
                  ? 'Delete Project'
                  : '确认删除'}
            </span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
