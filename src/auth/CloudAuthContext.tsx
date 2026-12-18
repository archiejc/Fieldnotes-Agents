import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Loader2, Lock } from 'lucide-react';
import type { CloudAuthUserDTO, FirebaseWebConfigDTO } from '../domain/apiTypes';
import {
  getCloudAuthConfig,
  logoutCloudAuthSession,
  setApiAuthTokenProvider,
  syncCloudAuthSession,
} from '../api/client';

export interface CloudAuthContextValue {
  ready: boolean;
  enabled: boolean;
  user: CloudAuthUserDTO | null;
  authError: string | null;
  signingIn: boolean;
  popupBlockedOrEmbedded: boolean;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const DEFAULT_LOCAL_CONTEXT: CloudAuthContextValue = {
  ready: true,
  enabled: false,
  user: null,
  authError: null,
  signingIn: false,
  popupBlockedOrEmbedded: false,
  signInWithGoogle: async () => {},
  signOut: async () => {},
};

const CloudAuthContext = createContext<CloudAuthContextValue>(DEFAULT_LOCAL_CONTEXT);

export function useCloudAuth(): CloudAuthContextValue {
  return useContext(CloudAuthContext);
}

interface FirebaseAuthLike {
  currentUser: {
    uid: string;
    email: string | null;
    displayName: string | null;
    photoURL: string | null;
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  } | null;
}

export const CloudAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [user, setUser] = useState<CloudAuthUserDTO | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [popupBlockedOrEmbedded, setPopupBlockedOrEmbedded] = useState(false);

  const firebaseAuthRef = useRef<FirebaseAuthLike | null>(null);
  const firebaseConfigRef = useRef<FirebaseWebConfigDTO | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unsubscribeAuth: (() => void) | null = null;

    const isEmbedded =
      typeof window !== 'undefined' &&
      (() => {
        try {
          return window.self !== window.top;
        } catch {
          return true;
        }
      })();
    if (isEmbedded) {
      setPopupBlockedOrEmbedded(true);
    }

    (async () => {
      try {
        const cfg = await getCloudAuthConfig();
        if (cancelled) return;
        if (cfg.mode !== 'firebase' || !cfg.firebaseConfig) {
          setEnabled(false);
          setUser(null);
          setApiAuthTokenProvider(null);
          setReady(true);
          return;
        }

        setEnabled(true);
        firebaseConfigRef.current = cfg.firebaseConfig;

        const [{ getApps, initializeApp }, { getAuth, onAuthStateChanged }] = await Promise.all([
          import('firebase/app'),
          import('firebase/auth'),
        ]);
        if (cancelled) return;

        const app = getApps().length > 0 ? getApps()[0]! : initializeApp(cfg.firebaseConfig);
        const auth = getAuth(app);
        firebaseAuthRef.current = auth as unknown as FirebaseAuthLike;

        unsubscribeAuth = onAuthStateChanged(auth, async (fbUser) => {
          if (cancelled) return;
          if (!fbUser) {
            setApiAuthTokenProvider(null);
            setUser(null);
            setReady(true);
            return;
          }

          setApiAuthTokenProvider(() => fbUser.getIdToken());
          try {
            const token = await fbUser.getIdToken();
            await syncCloudAuthSession(token);
            if (cancelled) return;
            setAuthError(null);
            setUser({
              uid: fbUser.uid,
              email: fbUser.email,
              displayName: fbUser.displayName,
              photoURL: fbUser.photoURL,
            });
          } catch (err) {
            if (cancelled) return;
            const msg = err instanceof Error ? err.message : 'Sign-in verification failed.';
            setAuthError(msg);
            setUser(null);
          } finally {
            if (!cancelled) setReady(true);
          }
        });
      } catch {
        // Offline / local server without auth endpoint -> stay in local mode
        if (!cancelled) {
          setEnabled(false);
          setUser(null);
          setApiAuthTokenProvider(null);
          setReady(true);
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubscribeAuth?.();
    };
  }, []);

  const signInWithGoogle = useCallback(async () => {
    if (typeof window !== 'undefined') {
      const standaloneUrl = new URL(window.location.href);
      if (standaloneUrl.hostname === '127.0.0.1') {
        standaloneUrl.hostname = 'localhost';
        window.location.replace(standaloneUrl.toString());
        return;
      }
    }

    const auth = firebaseAuthRef.current;
    if (!auth) return;

    setSigningIn(true);
    setAuthError(null);
    try {
      const { GoogleAuthProvider, signInWithPopup } = await import('firebase/auth');
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth as Parameters<typeof signInWithPopup>[0], provider);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code ?? '';
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request' ||
        code === 'auth/unauthorized-domain'
      ) {
        setPopupBlockedOrEmbedded(true);
      }
      setAuthError(
        code === 'auth/unauthorized-domain'
          ? 'Domain authorization is propagating (~60s). Please reload and retry.'
          : err instanceof Error
            ? err.message
            : 'Google Sign-In failed.',
      );
    } finally {
      setSigningIn(false);
    }
  }, []);

  const signOut = useCallback(async () => {
    const auth = firebaseAuthRef.current;
    setApiAuthTokenProvider(null);
    try {
      await logoutCloudAuthSession().catch(() => {});
      if (auth) {
        const { signOut: fbSignOut } = await import('firebase/auth');
        await fbSignOut(auth as Parameters<typeof fbSignOut>[0]);
      }
    } finally {
      setUser(null);
    }
  }, []);

  const value = useMemo<CloudAuthContextValue>(
    () => ({
      ready,
      enabled,
      user,
      authError,
      signingIn,
      popupBlockedOrEmbedded,
      signInWithGoogle,
      signOut,
    }),
    [ready, enabled, user, authError, signingIn, popupBlockedOrEmbedded, signInWithGoogle, signOut],
  );

  return <CloudAuthContext.Provider value={value}>{children}</CloudAuthContext.Provider>;
};

export const CloudAuthGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { ready, enabled, user, authError, signingIn, popupBlockedOrEmbedded, signInWithGoogle } =
    useCloudAuth();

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

  if (!enabled || user) {
    return <>{children}</>;
  }

  const standaloneUrl =
    typeof window !== 'undefined'
      ? (() => {
          const u = new URL(window.location.href);
          if (u.hostname === '127.0.0.1') u.hostname = 'localhost';
          return u.toString();
        })()
      : 'https://fieldnotes-ai.cloud.run';

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)] flex items-center justify-center p-6">
      <div className="w-full max-w-[420px] rounded-[8px] bg-[var(--surface)] border border-[var(--border)] shadow-[var(--shadow-card)] p-7 space-y-5">
        <div className="space-y-2">
          <div className="inline-flex items-center gap-2 text-[12px] font-medium text-[var(--ink-secondary)]">
            <Lock className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" />
            <span>FieldNotes Team Workspace</span>
          </div>
          <h1 className="text-[22px] font-semibold tracking-tight text-[var(--ink)]">
            登录以访问你的研究空间
          </h1>
          <p className="text-[13.5px] leading-[1.6] text-[var(--ink-secondary)]">
            你的新建项目默认设为<strong>个人私密</strong>，仅自己可见；需要协作时可随时一键切换为「团队共享」，并生成个人专属 Agent MCP Key。
          </p>
        </div>

        {authError && (
          <div
            role="alert"
            className="rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] px-3.5 py-2.5 text-[12.5px] text-[var(--ink)]"
          >
            {authError}
          </div>
        )}

        <div className="space-y-3">
          <button
            type="button"
            disabled={signingIn}
            onClick={() => void signInWithGoogle()}
            className="w-full h-10 px-4 rounded-[8px] bg-[var(--accent)] hover:opacity-95 text-white text-[13.5px] font-medium inline-flex items-center justify-center gap-2 cursor-pointer transition-opacity disabled:opacity-60"
          >
            {signingIn ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>正在打开 Google 登录…</span>
              </>
            ) : (
              <span>使用 Google 账号登录 · Sign in with Google</span>
            )}
          </button>

          {popupBlockedOrEmbedded && (
            <a
              href={standaloneUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full h-9 px-3 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--accent-text)] inline-flex items-center justify-center gap-1.5 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              <span>在新标签页打开以登录 · Open in Browser to Sign In</span>
            </a>
          )}
        </div>
      </div>
    </div>
  );
};
