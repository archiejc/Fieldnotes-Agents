import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { CloudAuthUserDTO, FirebaseWebConfigDTO, GuestSessionInfoDTO } from '../domain/apiTypes';
import {
  ApiHttpError,
  createCloudSession,
  endGuestSession,
  getCloudAuthConfig,
  logoutCloudAuthSession,
  setApiAuthTokenProvider,
  startGuestSession,
  subscribeGuestSessionEnded,
} from '../api/client';
import { isPdfPreviewAuthTransitioning, setPdfPreviewAuthTransitioning } from '../components/PdfAnchorPreview';
import { markProjectHubEnteredInSession } from '../domain/kineticReliefState';
import {
  clearGuestBrowserState,
  consumeGuestNotice,
  createGuestBroadcastBridge,
  isGuestToken,
  readGuestToken,
  setGuestDocumentAttribute,
  writeGuestToken,
  type GuestBroadcastBridge,
  type GuestNoticeKind,
} from './guestSession';
import { GuestClearingScreen, WelcomeGate } from './WelcomeGate';

export interface CloudAuthContextValue {
  ready: boolean;
  enabled: boolean;
  user: CloudAuthUserDTO | null;
  isGuest: boolean;
  guestEntryEnabled: boolean;
  guestInfo: GuestSessionInfoDTO | null;
  guestNotice: GuestNoticeKind | null;
  guestErrorCode: string | null;
  guestErrorMessage: string | null;
  authError: string | null;
  signingIn: boolean;
  startingGuest: boolean;
  clearingGuest: boolean;
  clearGuestError: string | null;
  popupBlockedOrEmbedded: boolean;
  signInWithGoogle: () => Promise<void>;
  startGuest: () => Promise<void>;
  requestGuestExit: () => Promise<void>;
  retryGuestExit: () => Promise<void>;
  cancelGuestExit: () => void;
  dismissGuestNotice: () => void;
  signOut: () => Promise<void>;
}

const DEFAULT_LOCAL_CONTEXT: CloudAuthContextValue = {
  ready: true,
  enabled: false,
  user: null,
  isGuest: false,
  guestEntryEnabled: false,
  guestInfo: null,
  guestNotice: null,
  guestErrorCode: null,
  guestErrorMessage: null,
  authError: null,
  signingIn: false,
  startingGuest: false,
  clearingGuest: false,
  clearGuestError: null,
  popupBlockedOrEmbedded: false,
  signInWithGoogle: async () => {},
  startGuest: async () => {},
  requestGuestExit: async () => {},
  retryGuestExit: async () => {},
  cancelGuestExit: () => {},
  dismissGuestNotice: () => {},
  signOut: async () => {},
};

const POPUP_FALLBACK_CODES = new Set([
  'auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/unauthorized-domain',
]);
const CloudAuthContext = createContext<CloudAuthContextValue>(DEFAULT_LOCAL_CONTEXT);
export function useCloudAuth(): CloudAuthContextValue { return useContext(CloudAuthContext); }

interface FirebaseAuthLike {
  currentUser: {
    uid: string; email: string | null; displayName: string | null; photoURL: string | null;
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  } | null;
}

interface FirebaseAuthModuleLike {
  GoogleAuthProvider: typeof import('firebase/auth').GoogleAuthProvider;
  signInWithPopup: typeof import('firebase/auth').signInWithPopup;
  signOut: typeof import('firebase/auth').signOut;
}

const getStandaloneAuthUrl = () => {
  if (typeof window === 'undefined') return 'https://fieldnotes-ai.cloud.run';
  const u = new URL(window.location.href);
  if (u.hostname === '127.0.0.1') u.hostname = 'localhost';
  return u.toString();
};

const navigateToWelcomeRoot = () => {
  if (typeof window !== 'undefined' && typeof window.location?.replace === 'function') {
    window.location.replace('/');
  }
};

export const CloudAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [user, setUser] = useState<CloudAuthUserDTO | null>(null);
  const [guestEntryEnabled, setGuestEntryEnabled] = useState(true);
  const [guestInfo, setGuestInfo] = useState<GuestSessionInfoDTO | null>(null);
  const [guestNotice, setGuestNotice] = useState<GuestNoticeKind | null>(() => consumeGuestNotice());
  const [guestErrorCode, setGuestErrorCode] = useState<string | null>(null);
  const [guestErrorMessage, setGuestErrorMessage] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [startingGuest, setStartingGuest] = useState(false);
  const [clearingGuest, setClearingGuest] = useState(false);
  const [clearGuestError, setClearGuestError] = useState<string | null>(null);
  const [popupBlockedOrEmbedded, setPopupBlockedOrEmbedded] = useState(false);

  const firebaseAuthRef = useRef<FirebaseAuthLike | null>(null);
  const firebaseAuthModRef = useRef<FirebaseAuthModuleLike | null>(null);
  const firebaseConfigRef = useRef<FirebaseWebConfigDTO | null>(null);
  const guestTokenRef = useRef<string | null>(null);
  const broadcastBridgeRef = useRef<GuestBroadcastBridge | null>(null);
  const isGuestRef = useRef(false);
  const authOpSeqRef = useRef(0);
  const sessionSyncAbortRef = useRef<AbortController | null>(null);
  const lastUidRef = useRef<string | null>(null);

  const isGuest = Boolean(user?.isGuest);
  isGuestRef.current = isGuest;

  useEffect(() => {
    setGuestDocumentAttribute(isGuest);
    return () => {
      if (isGuest) setGuestDocumentAttribute(false);
    };
  }, [isGuest]);

  const applyGuestSession = useCallback((token: string, guestUser: CloudAuthUserDTO, info: GuestSessionInfoDTO | null) => {
    guestTokenRef.current = token;
    writeGuestToken(token);
    lastUidRef.current = guestUser.uid;
    setGuestDocumentAttribute(true);
    const capturedToken = token;
    setApiAuthTokenProvider(() =>
      guestTokenRef.current !== capturedToken
        ? Promise.reject(new Error('Stale guest token provider invalidated.'))
        : Promise.resolve(capturedToken),
    );
    setAuthError(null);
    setGuestErrorCode(null);
    setGuestErrorMessage(null);
    setGuestNotice(null);
    setClearingGuest(false);
    setClearGuestError(null);
    setGuestInfo(info);
    setUser({ ...guestUser, isGuest: true });
  }, []);

  const handleForcedGuestEnd = useCallback((reason: GuestNoticeKind, shouldBroadcast: boolean, shouldReload: boolean) => {
    if (!guestTokenRef.current && !isGuestRef.current) return;
    authOpSeqRef.current += 1;
    sessionSyncAbortRef.current?.abort();
    guestTokenRef.current = null;
    lastUidRef.current = null;
    if (shouldBroadcast) {
      broadcastBridgeRef.current?.broadcastSessionEnded(reason);
    }
    clearGuestBrowserState({ keepNotice: reason });
    setGuestDocumentAttribute(false);
    setApiAuthTokenProvider(null);
    setGuestInfo(null);
    setClearingGuest(false);
    setClearGuestError(null);
    setGuestNotice(reason);
    setUser(null);
    setPdfPreviewAuthTransitioning(false);
    if (shouldReload) {
      navigateToWelcomeRoot();
    }
  }, []);

  useEffect(() => {
    const bridge = createGuestBroadcastBridge({
      getToken: () => guestTokenRef.current ?? readGuestToken(),
      onSessionEnded: (reason) => {
        if (!guestTokenRef.current && !readGuestToken() && !isGuestRef.current) return;
        handleForcedGuestEnd(reason, false, true);
      },
    });
    broadcastBridgeRef.current = bridge;

    const unsubscribeEnded = subscribeGuestSessionEnded(() => {
      handleForcedGuestEnd('ended', true, false);
    });

    return () => {
      unsubscribeEnded();
      bridge.close();
      broadcastBridgeRef.current = null;
    };
  }, [handleForcedGuestEnd]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribeAuth: (() => void) | null = null;
    const resetLocalMode = () => {
      if (cancelled) return;
      setEnabled(false);
      setGuestEntryEnabled(false);
      setGuestInfo(null);
      setUser(null);
      guestTokenRef.current = null;
      setGuestDocumentAttribute(false);
      setApiAuthTokenProvider(null);
      setReady(true);
    };
    try {
      if (typeof window !== 'undefined' && window.self !== window.top) setPopupBlockedOrEmbedded(true);
    } catch {
      setPopupBlockedOrEmbedded(true);
    }

    (async () => {
      try {
        const cfg = await getCloudAuthConfig();
        if (cancelled || cfg.mode !== 'firebase' || !cfg.firebaseConfig) return resetLocalMode();
        setEnabled(true);
        setGuestEntryEnabled(cfg.guestEntryEnabled !== false);
        firebaseConfigRef.current = cfg.firebaseConfig;
        const [{ getApps, initializeApp }, fbAuthMod] = await Promise.all([
          import('firebase/app'),
          import('firebase/auth'),
        ]);
        if (cancelled) return;
        firebaseAuthModRef.current = {
          GoogleAuthProvider: fbAuthMod.GoogleAuthProvider,
          signInWithPopup: fbAuthMod.signInWithPopup,
          signOut: fbAuthMod.signOut,
        };
        const app = getApps().length > 0 ? getApps()[0]! : initializeApp(cfg.firebaseConfig);
        const auth = fbAuthMod.getAuth(app);
        firebaseAuthRef.current = auth as unknown as FirebaseAuthLike;

        unsubscribeAuth = fbAuthMod.onAuthStateChanged(auth, async (fbUser) => {
          if (cancelled) return;
          const mySeq = ++authOpSeqRef.current;
          sessionSyncAbortRef.current?.abort();
          const syncController = new AbortController();
          sessionSyncAbortRef.current = syncController;

          if (!fbUser) {
            // Do NOT wipe an active guest session when Firebase reports null.
            let candidateToken = guestTokenRef.current ?? readGuestToken();
            if (!candidateToken && broadcastBridgeRef.current?.available) {
              const siblingToken = await broadcastBridgeRef.current.requestTokenFromSiblings(120);
              if (cancelled || authOpSeqRef.current !== mySeq) return;
              if (isGuestToken(siblingToken)) {
                candidateToken = siblingToken;
              }
            }

            if (candidateToken) {
              try {
                const guestCfg = await getCloudAuthConfig({ signal: syncController.signal, token: candidateToken });
                if (cancelled || authOpSeqRef.current !== mySeq) return;
                if (typeof guestCfg.guestEntryEnabled === 'boolean') {
                  setGuestEntryEnabled(guestCfg.guestEntryEnabled);
                }
                if (guestCfg.user?.isGuest) {
                  applyGuestSession(candidateToken, guestCfg.user, guestCfg.guest ?? null);
                  setPdfPreviewAuthTransitioning(false);
                  setReady(true);
                  return;
                }
              } catch (err) {
                if (cancelled || authOpSeqRef.current !== mySeq) return;
                if ((err as { name?: string } | null)?.name === 'AbortError') return;
              }
              // Stored/sibling guest token is no longer valid -> clear & show ended notice.
              guestTokenRef.current = null;
              clearGuestBrowserState({ keepNotice: 'ended' });
              setGuestDocumentAttribute(false);
              setGuestNotice('ended');
            }

            lastUidRef.current = null;
            setPdfPreviewAuthTransitioning(true);
            setApiAuthTokenProvider(null);
            setGuestInfo(null);
            setUser(null);
            setReady(true);
            if (authOpSeqRef.current === mySeq) setPdfPreviewAuthTransitioning(false);
            return;
          }

          if (isPdfPreviewAuthTransitioning() || (lastUidRef.current !== null && lastUidRef.current !== fbUser.uid)) {
            setPdfPreviewAuthTransitioning(true);
            setApiAuthTokenProvider(null);
          }
          lastUidRef.current = fbUser.uid;
          const previousGuestToken = guestTokenRef.current ?? readGuestToken();
          try {
            const token = await fbUser.getIdToken();
            if (cancelled || authOpSeqRef.current !== mySeq) return;
            await createCloudSession(token, previousGuestToken, { signal: syncController.signal });
            if (cancelled || authOpSeqRef.current !== mySeq) return;
            if (previousGuestToken) {
              broadcastBridgeRef.current?.broadcastSessionEnded('cleared');
              guestTokenRef.current = null;
              clearGuestBrowserState();
              setGuestDocumentAttribute(false);
              setGuestInfo(null);
              setGuestNotice(null);
            }
            setApiAuthTokenProvider(() =>
              authOpSeqRef.current !== mySeq ? Promise.reject(new Error('Stale auth token provider invalidated.')) : fbUser.getIdToken(),
            );
            setAuthError(null);
            setGuestErrorCode(null);
            setGuestErrorMessage(null);
            setUser({ uid: fbUser.uid, email: fbUser.email, displayName: fbUser.displayName, photoURL: fbUser.photoURL, isGuest: false });
          } catch (err) {
            if (cancelled || authOpSeqRef.current !== mySeq) return;
            setApiAuthTokenProvider(null);
            setAuthError(err instanceof Error ? err.message : 'Sign-in verification failed.');
            setUser(null);
          } finally {
            if (authOpSeqRef.current === mySeq) {
              setPdfPreviewAuthTransitioning(false);
              if (!cancelled) setReady(true);
            }
          }
        });
      } catch {
        resetLocalMode();
      }
    })();
    return () => {
      cancelled = true;
      authOpSeqRef.current += 1;
      sessionSyncAbortRef.current?.abort();
      unsubscribeAuth?.();
    };
  }, [applyGuestSession]);

  // Keep signInWithGoogle free of any preceding network await so Safari allows the popup
  // both from WelcomeGate and from GuestExitConfirmModal ("Sign in with Google instead").
  const signInWithGoogle = useCallback(async () => {
    if (typeof window !== 'undefined' && new URL(window.location.href).hostname === '127.0.0.1') {
      window.location.replace(getStandaloneAuthUrl());
      return;
    }
    const auth = firebaseAuthRef.current;
    if (!auth) return;
    setSigningIn(true);
    setAuthError(null);
    try {
      const mod = firebaseAuthModRef.current ?? (await import('firebase/auth'));
      const provider = new mod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await mod.signInWithPopup(auth as Parameters<typeof mod.signInWithPopup>[0], provider);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? '';
      if (POPUP_FALLBACK_CODES.has(code)) setPopupBlockedOrEmbedded(true);
      setAuthError(
        code === 'auth/unauthorized-domain'
          ? 'Domain authorization is propagating (~60s). Please reload and retry.'
          : err instanceof Error ? err.message : 'Google Sign-In failed.',
      );
    } finally {
      setSigningIn(false);
    }
  }, []);

  const startGuest = useCallback(async () => {
    setStartingGuest(true);
    setAuthError(null);
    setGuestErrorCode(null);
    setGuestErrorMessage(null);
    try {
      const res = await startGuestSession();
      markProjectHubEnteredInSession();
      applyGuestSession(res.token, res.user, res.guest);
    } catch (err) {
      if (err instanceof ApiHttpError) {
        setGuestErrorCode(err.errorCode ?? null);
        setGuestErrorMessage(err.message);
        if (err.errorCode === 'GUEST_DISABLED') {
          setGuestEntryEnabled(false);
        }
      } else {
        setGuestErrorMessage(err instanceof Error ? err.message : 'Unable to start guest visit.');
      }
    } finally {
      setStartingGuest(false);
    }
  }, [applyGuestSession]);

  const executeGuestExit = useCallback(async () => {
    const token = guestTokenRef.current ?? readGuestToken();
    if (!token) {
      clearGuestBrowserState({ keepNotice: 'cleared' });
      setGuestDocumentAttribute(false);
      setApiAuthTokenProvider(null);
      setGuestInfo(null);
      setClearingGuest(false);
      setClearGuestError(null);
      setGuestNotice('cleared');
      setUser(null);
      navigateToWelcomeRoot();
      return;
    }

    // Unmount workspace first (stops EventSource & avoids 401 console errors)
    // while keeping guest token untouched until server confirms clearing.
    setClearingGuest(true);
    setClearGuestError(null);
    try {
      const res = await endGuestSession(token);
      if (!res?.ok) {
        throw new Error('Guest session clearing was not confirmed.');
      }
      broadcastBridgeRef.current?.broadcastSessionEnded('cleared');
      guestTokenRef.current = null;
      lastUidRef.current = null;
      clearGuestBrowserState({ keepNotice: 'cleared' });
      setGuestDocumentAttribute(false);
      setApiAuthTokenProvider(null);
      setGuestInfo(null);
      setGuestNotice('cleared');
      setUser(null);
      navigateToWelcomeRoot();
    } catch (err) {
      // Keep guest token & data intact on failure so user can retry or return safely.
      setClearGuestError(err instanceof Error ? err.message : 'GUEST_END_FAILED');
    }
  }, []);

  const requestGuestExit = useCallback(() => executeGuestExit(), [executeGuestExit]);
  const retryGuestExit = useCallback(() => executeGuestExit(), [executeGuestExit]);

  const cancelGuestExit = useCallback(() => {
    setClearingGuest(false);
    setClearGuestError(null);
  }, []);

  const dismissGuestNotice = useCallback(() => {
    setGuestNotice(null);
    setGuestErrorCode(null);
    setGuestErrorMessage(null);
  }, []);

  const signOut = useCallback(async () => {
    if (isGuestRef.current || guestTokenRef.current) {
      await executeGuestExit();
      return;
    }
    const auth = firebaseAuthRef.current;
    const mySeq = ++authOpSeqRef.current;
    sessionSyncAbortRef.current?.abort();
    const logoutController = new AbortController();
    sessionSyncAbortRef.current = logoutController;
    lastUidRef.current = null;
    setPdfPreviewAuthTransitioning(true);
    setApiAuthTokenProvider(null);
    try {
      await logoutCloudAuthSession({ signal: logoutController.signal }).catch(() => {});
      if (authOpSeqRef.current !== mySeq || !auth) return;
      const mod = firebaseAuthModRef.current ?? (await import('firebase/auth'));
      await mod.signOut(auth as Parameters<typeof mod.signOut>[0]);
    } finally {
      if (authOpSeqRef.current === mySeq) {
        setUser(null);
        setPdfPreviewAuthTransitioning(false);
      }
    }
  }, [executeGuestExit]);

  const value = useMemo<CloudAuthContextValue>(
    () => ({
      ready,
      enabled,
      user,
      isGuest,
      guestEntryEnabled,
      guestInfo,
      guestNotice,
      guestErrorCode,
      guestErrorMessage,
      authError,
      signingIn,
      startingGuest,
      clearingGuest,
      clearGuestError,
      popupBlockedOrEmbedded,
      signInWithGoogle,
      startGuest,
      requestGuestExit,
      retryGuestExit,
      cancelGuestExit,
      dismissGuestNotice,
      signOut,
    }),
    [
      ready, enabled, user, isGuest, guestEntryEnabled, guestInfo, guestNotice,
      guestErrorCode, guestErrorMessage, authError, signingIn, startingGuest,
      clearingGuest, clearGuestError, popupBlockedOrEmbedded, signInWithGoogle,
      startGuest, requestGuestExit, retryGuestExit, cancelGuestExit, dismissGuestNotice, signOut,
    ],
  );
  return <CloudAuthContext.Provider value={value}>{children}</CloudAuthContext.Provider>;
};

export const CloudAuthGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    ready,
    enabled,
    user,
    guestEntryEnabled,
    guestNotice,
    guestErrorCode,
    guestErrorMessage,
    authError,
    signingIn,
    startingGuest,
    clearingGuest,
    clearGuestError,
    popupBlockedOrEmbedded,
    signInWithGoogle,
    startGuest,
    retryGuestExit,
    cancelGuestExit,
  } = useCloudAuth();

  if (!ready) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)] flex items-center justify-center p-6">
        <div className="inline-flex items-center gap-2 text-[13.5px] text-[var(--ink-secondary)]">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>Loading FieldNotes…</span>
        </div>
      </div>
    );
  }

  if (clearingGuest) {
    return (
      <GuestClearingScreen
        error={clearGuestError}
        onRetry={() => void retryGuestExit()}
        onReturnToWorkspace={cancelGuestExit}
      />
    );
  }

  if (!enabled || user) return <>{children}</>;

  return (
    <WelcomeGate
      guestEntryEnabled={guestEntryEnabled}
      signingIn={signingIn}
      startingGuest={startingGuest}
      popupBlockedOrEmbedded={popupBlockedOrEmbedded}
      authError={authError}
      guestNotice={guestNotice}
      guestErrorCode={guestErrorCode}
      guestErrorMessage={guestErrorMessage}
      standaloneAuthUrl={getStandaloneAuthUrl()}
      onSignInWithGoogle={() => void signInWithGoogle()}
      onStartGuest={() => void startGuest()}
    />
  );
};
