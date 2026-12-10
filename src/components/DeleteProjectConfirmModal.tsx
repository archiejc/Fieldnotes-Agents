import React, { useEffect, useRef } from 'react';
import { AlertTriangle, Trash2, X } from 'lucide-react';
import { useLocale } from '../domain/i18n';

export interface DeleteProjectConfirmModalProps {
  open: boolean;
  projectTitle: string;
  isLastProject?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteProjectConfirmModal({
  open,
  projectTitle,
  isLastProject = false,
  busy = false,
  onCancel,
  onConfirm,
}: DeleteProjectConfirmModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    cancelBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#111318]/35 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-project-confirm-title"
        aria-describedby="delete-project-confirm-desc"
        data-testid="delete-project-confirm-modal"
        className="w-full max-w-[440px] bg-[#FFFFFF] border border-[#E8EAEE] rounded-[8px] shadow-[0_16px_40px_rgba(17,19,24,0.14)] p-5 space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-[6px] bg-[#FAECEE] border border-[#E8EAEE] flex items-center justify-center shrink-0 text-[#A63446]">
              <AlertTriangle className="w-4.5 h-4.5" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-1">
              <h2
                id="delete-project-confirm-title"
                className="text-[15px] font-semibold text-[#111318] leading-snug"
              >
                {isEn ? 'Delete Research Project?' : '确认删除研究项目？'}
              </h2>
              <p className="text-[13px] font-medium text-[#111318] break-words">
                {isEn ? `"${projectTitle}"` : `「${projectTitle}」`}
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
          {isEn
            ? 'This action permanently deletes all sources, evidence slices, ontology lenses, knowledge graph entities/relations, and synthesis artifacts in this project. This cannot be undone.'
            : '此操作将永久删除该项目下的全部原始素材、证据切片、本体透镜、知识图谱实体关系及综合成果，删除后无法恢复。'}
          {isLastProject && (
            <span className="block mt-1.5 text-[#232730] font-medium">
              {isEn
                ? 'This is your last project — deleting it will return you to the Welcome page.'
                : '这是当前最后一个项目，删除后将自然进入零项目欢迎页。'}
            </span>
          )}
        </p>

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
    </div>
  );
}
