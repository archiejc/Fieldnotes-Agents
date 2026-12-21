import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

export type DesktopUpdateStatus =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export type DesktopUpdateErrorSource = 'auto' | 'manual' | null;

export type DesktopUpdateErrorPhase = 'check' | 'download' | 'shutdown' | 'install' | null;

export type DesktopUpdateErrorRecoveryMode = 'relaunch' | 'retry_install' | 'retry_check' | 'none';

export interface DesktopUpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  releaseDate: string | null;
  releaseNotes: string | null;
  releaseUrl: string;
  dismissedVersion: string | null;
  progress: DesktopUpdateProgress | null;
  lastCheckedAt: string | null;
  errorMessage: string | null;
  errorSource: DesktopUpdateErrorSource;
  errorPhase?: DesktopUpdateErrorPhase;
  canRelaunchApp?: boolean;
  isPackaged: boolean;
  menuRequestId: number;
}

export type DesktopQuitAndInstallResult = {
  ok: boolean;
  action?: 'install' | 'relaunch';
  reason?: string;
  errorMessage?: string;
};

export interface DesktopUpdaterBridge {
  getState: () => Promise<DesktopUpdateState>;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  quitAndInstall: () => Promise<DesktopQuitAndInstallResult>;
  dismissVersion: (version: string | null) => Promise<DesktopUpdateState>;
  openReleasePage: (url?: string) => Promise<{ ok: boolean; url?: string; reason?: string }>;
  onStateChange: (listener: (state: DesktopUpdateState) => void) => () => void;
}

export interface DesktopUpdaterContextValue {
  isAvailable: boolean;
  state: DesktopUpdateState | null;
  modalOpen: boolean;
  installing: boolean;
  openModal: () => void;
  closeModal: () => void;
  checkForUpdates: () => Promise<DesktopUpdateState | null>;
  downloadUpdate: () => Promise<DesktopUpdateState | null>;
  quitAndInstall: () => Promise<DesktopQuitAndInstallResult>;
  dismissCurrentVersion: () => Promise<DesktopUpdateState | null>;
  openReleasePage: (url?: string) => Promise<{ ok: boolean; url?: string; reason?: string }>;
}

const noop = () => {};
const noopState = async () => null;
const noopResult = async () => ({ ok: false, reason: 'unavailable' });

const UNAVAILABLE_CONTEXT: DesktopUpdaterContextValue = {
  isAvailable: false,
  state: null,
  modalOpen: false,
  installing: false,
  openModal: noop,
  closeModal: noop,
  checkForUpdates: noopState,
  downloadUpdate: noopState,
  quitAndInstall: noopResult,
  dismissCurrentVersion: noopState,
  openReleasePage: noopResult,
};

const DesktopUpdaterContext = createContext<DesktopUpdaterContextValue | null>(null);

export function getDesktopUpdaterBridge(win?: unknown): DesktopUpdaterBridge | null {
  const target = win !== undefined ? win : typeof window !== 'undefined' ? window : null;
  if (!target || typeof target !== 'object') return null;
  const updater = (target as Window & { fieldnotesDesktop?: { updater?: DesktopUpdaterBridge } }).fieldnotesDesktop?.updater;
  if (!updater || typeof updater !== 'object') return null;
  if (typeof updater.getState !== 'function' || typeof updater.onStateChange !== 'function') {
    return null;
  }
  return updater;
}

export function shouldShowTopBarUpdateButton(state: DesktopUpdateState | null | undefined): boolean {
  if (!state) return false;
  if (state.status === 'downloading' || state.status === 'downloaded') return true;
  if (state.status === 'available' && Boolean(state.availableVersion)) {
    return state.dismissedVersion !== state.availableVersion;
  }
  return false;
}

export function resolveUpdateErrorRecoveryMode(
  state: DesktopUpdateState | null | undefined,
): DesktopUpdateErrorRecoveryMode {
  if (!state || state.status !== 'error') return 'none';
  if (state.errorPhase === 'install' && state.canRelaunchApp === true) return 'relaunch';
  if (state.errorPhase === 'shutdown') return 'retry_install';
  return 'retry_check';
}

export function clampPercent(percent: number): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

export function formatByteSize(bytes: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatVersionTag(version: string | null | undefined): string {
  const clean = typeof version === 'string' ? version.trim().replace(/^[vV]/, '') : '';
  return clean ? `v${clean}` : '';
}

export function resolveMenuRequestTransition(
  lastMenuRequestId: number,
  nextMenuRequestId: number | null | undefined,
): { nextLastId: number; shouldOpenModal: boolean } {
  const safeLast = Number.isFinite(lastMenuRequestId) ? lastMenuRequestId : 0;
  if (typeof nextMenuRequestId === 'number' && Number.isFinite(nextMenuRequestId) && nextMenuRequestId > safeLast) {
    return { nextLastId: nextMenuRequestId, shouldOpenModal: true };
  }
  return { nextLastId: safeLast, shouldOpenModal: false };
}

function decodeBasicEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&(apos|#39);/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/gi, '&');
}

export function sanitizePlainReleaseNotes(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let text = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');

  text = decodeBasicEntities(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

export interface DesktopUpdaterProviderProps {
  children: React.ReactNode;
  bridge?: DesktopUpdaterBridge | null;
  initialState?: DesktopUpdateState | null;
  initialModalOpen?: boolean;
}

export function DesktopUpdaterProvider({
  children,
  bridge,
  initialState,
  initialModalOpen = false,
}: DesktopUpdaterProviderProps) {
  const resolvedBridge = useMemo(
    () => (bridge !== undefined ? bridge : getDesktopUpdaterBridge()),
    [bridge],
  );
  const [state, setState] = useState<DesktopUpdateState | null>(initialState ?? null);
  const [modalOpen, setModalOpen] = useState<boolean>(Boolean(initialModalOpen));
  const [installing, setInstalling] = useState<boolean>(false);
  const lastMenuRequestIdRef = useRef<number>(initialState?.menuRequestId ?? 0);
  const isAvailable = Boolean(resolvedBridge || state !== null);

  const applyIncomingState = useCallback((nextState: DesktopUpdateState | null | undefined) => {
    if (!nextState || typeof nextState !== 'object') return;
    setState(nextState);
    if (nextState.status !== 'downloaded') {
      setInstalling(false);
    }
    const menuTx = resolveMenuRequestTransition(lastMenuRequestIdRef.current, nextState.menuRequestId);
    if (menuTx.shouldOpenModal) {
      lastMenuRequestIdRef.current = menuTx.nextLastId;
      setModalOpen(true);
    }
  }, []);

  useEffect(() => {
    if (!resolvedBridge) return undefined;
    let cancelled = false;
    let receivedPush = false;

    const unsubscribe = resolvedBridge.onStateChange((next) => {
      if (cancelled) return;
      receivedPush = true;
      applyIncomingState(next);
    });

    void resolvedBridge
      .getState()
      .then((initial) => {
        if (cancelled || receivedPush) return;
        applyIncomingState(initial);
      })
      .catch(() => {
        /* ignore preload getState failure */
      });

    return () => {
      cancelled = true;
      try {
        unsubscribe();
      } catch {
        /* ignore listener cleanup failure */
      }
    };
  }, [resolvedBridge, applyIncomingState]);

  const openModal = useCallback(() => {
    if (!isAvailable) return;
    setModalOpen(true);
  }, [isAvailable]);

  const closeModal = useCallback(() => {
    setModalOpen(false);
  }, []);

  const checkForUpdates = useCallback(async (): Promise<DesktopUpdateState | null> => {
    if (!resolvedBridge) return null;
    try {
      const next = await resolvedBridge.checkForUpdates();
      applyIncomingState(next);
      return next;
    } catch {
      return null;
    }
  }, [resolvedBridge, applyIncomingState]);

  const downloadUpdate = useCallback(async (): Promise<DesktopUpdateState | null> => {
    if (!resolvedBridge) return null;
    try {
      const next = await resolvedBridge.downloadUpdate();
      applyIncomingState(next);
      return next;
    } catch {
      return null;
    }
  }, [resolvedBridge, applyIncomingState]);

  const quitAndInstall = useCallback(async (): Promise<DesktopQuitAndInstallResult> => {
    if (!resolvedBridge) return { ok: false, reason: 'unavailable' };
    setInstalling(true);
    try {
      const res = await resolvedBridge.quitAndInstall();
      if (!res?.ok) setInstalling(false);
      return res ?? { ok: false };
    } catch (err) {
      setInstalling(false);
      return { ok: false, reason: err instanceof Error ? err.message : 'install_failed' };
    }
  }, [resolvedBridge]);

  const dismissCurrentVersion = useCallback(async (): Promise<DesktopUpdateState | null> => {
    const version = state?.availableVersion ?? null;
    setModalOpen(false);
    if (!resolvedBridge || !version) return null;
    try {
      const next = await resolvedBridge.dismissVersion(version);
      applyIncomingState(next);
      return next;
    } catch {
      return null;
    }
  }, [resolvedBridge, state?.availableVersion, applyIncomingState]);

  const openReleasePage = useCallback(async (url?: string): Promise<{ ok: boolean; url?: string; reason?: string }> => {
    if (!resolvedBridge) return { ok: false, reason: 'unavailable' };
    try {
      const target = url ?? state?.releaseUrl;
      return await resolvedBridge.openReleasePage(target);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : 'open_failed' };
    }
  }, [resolvedBridge, state?.releaseUrl]);

  const value = useMemo<DesktopUpdaterContextValue>(
    () => ({
      isAvailable,
      state,
      modalOpen,
      installing,
      openModal,
      closeModal,
      checkForUpdates,
      downloadUpdate,
      quitAndInstall,
      dismissCurrentVersion,
      openReleasePage,
    }),
    [
      isAvailable,
      state,
      modalOpen,
      installing,
      openModal,
      closeModal,
      checkForUpdates,
      downloadUpdate,
      quitAndInstall,
      dismissCurrentVersion,
      openReleasePage,
    ],
  );

  return React.createElement(DesktopUpdaterContext.Provider, { value }, children);
}

export const useDesktopUpdater = (): DesktopUpdaterContextValue =>
  useContext(DesktopUpdaterContext) ?? UNAVAILABLE_CONTEXT;
