import React from 'react';
import { Loader2 } from 'lucide-react';

export interface GoogleSignInButtonProps {
  onClick: () => void;
  loading?: boolean;
  disabled?: boolean;
  label?: string;
  testId?: string;
}

/**
 * Official "Sign in with Google" Material button styling (standard 4-color Google G mark,
 * white/neutral surface, subtle border, medium weight label) implemented with Tailwind classes.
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
      className="gsi-material-button inline-flex items-center justify-center h-10 px-4 rounded-full border border-[#747775] dark:border-[#8E918F] bg-white dark:bg-[#131314] hover:bg-[#F8FAFD] dark:hover:bg-[#1F1F22] active:bg-[#ECF2FC] text-[#1F1F1F] dark:text-[#E3E3E3] text-[14px] font-medium tracking-[0.15px] shadow-xs transition-colors disabled:opacity-55 cursor-pointer select-none"
    >
      <span className="inline-flex items-center gap-2.5">
        <span className="w-[18px] h-[18px] shrink-0 flex items-center justify-center">
          {loading ? (
            <Loader2
              className="w-4 h-4 animate-spin text-[#4285F4]"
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
