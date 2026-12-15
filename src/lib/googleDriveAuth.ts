import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';

export interface OptionalFirebaseConfig {
  apiKey: string;
  authDomain?: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
}

export function resolveOptionalFirebaseConfig(
  envOverride?: Record<string, string | undefined>,
): OptionalFirebaseConfig | null {
  const viteEnv =
    typeof import.meta !== 'undefined' &&
    (import.meta as { env?: Record<string, string | undefined> }).env
      ? (import.meta as { env: Record<string, string | undefined> }).env
      : undefined;
  const nodeEnv = typeof process !== 'undefined' ? process.env : undefined;
  const source = envOverride ?? viteEnv ?? nodeEnv ?? {};

  const apiKey = (source.VITE_FIREBASE_API_KEY ?? '').trim();
  const projectId = (source.VITE_FIREBASE_PROJECT_ID ?? '').trim();
  if (!apiKey || !projectId) {
    return null;
  }

  const authDomain = (source.VITE_FIREBASE_AUTH_DOMAIN ?? '').trim();
  const storageBucket = (source.VITE_FIREBASE_STORAGE_BUCKET ?? '').trim();
  const messagingSenderId = (
    source.VITE_FIREBASE_MESSAGING_SENDER_ID ?? ''
  ).trim();
  const appId = (source.VITE_FIREBASE_APP_ID ?? '').trim();

  return {
    apiKey,
    projectId,
    ...(authDomain ? { authDomain } : {}),
    ...(storageBucket ? { storageBucket } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
    ...(appId ? { appId } : {}),
  };
}

/**
 * Exact Google Drive OAuth scopes provisioned via `set_up_oauth`.
 * Must remain strictly synchronized with the applet's OAuth configuration.
 */
export const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.activity',
  'https://www.googleapis.com/auth/drive.activity.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.apps.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.install',
  'https://www.googleapis.com/auth/drive.meet.readonly',
  'https://www.googleapis.com/auth/drive.metadata',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.photos.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.scripts',
] as const;

export interface DriveAuthUserSummary {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export interface DriveAuthSnapshot {
  user: DriveAuthUserSummary | null;
  hasAccessToken: boolean;
  needsAuth: boolean;
}

// Strictly in-memory OAuth access token cache (NEVER persisted to localStorage or sessionStorage).
let cachedAccessToken: string | null = null;
let cachedUser: DriveAuthUserSummary | null = null;
let isSigningIn = false;
let authListenerInitialized = false;

let firebaseAppInstance: FirebaseApp | null = null;
let firebaseAuthInstance: Auth | null = null;
let googleProviderInstance: GoogleAuthProvider | null = null;

const subscribers = new Set<(snapshot: DriveAuthSnapshot) => void>();

function toUserSummary(user: User | null): DriveAuthUserSummary | null {
  if (!user) return null;
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    photoURL: user.photoURL,
  };
}

function getSnapshot(): DriveAuthSnapshot {
  const hasAccessToken = Boolean(cachedAccessToken);
  return {
    user: cachedUser,
    hasAccessToken,
    needsAuth: !hasAccessToken,
  };
}

function notifySubscribers(): void {
  const snap = getSnapshot();
  for (const listener of subscribers) {
    listener(snap);
  }
}

function ensureFirebaseAuth(): { auth: Auth; provider: GoogleAuthProvider } | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const firebaseConfig = resolveOptionalFirebaseConfig();
  if (!firebaseConfig?.apiKey || !firebaseConfig?.projectId) {
    return null;
  }
  if (!firebaseAppInstance) {
    firebaseAppInstance =
      getApps().length > 0 ? getApps()[0]! : initializeApp(firebaseConfig);
  }
  if (!firebaseAuthInstance) {
    firebaseAuthInstance = getAuth(firebaseAppInstance);
  }
  if (!googleProviderInstance) {
    const provider = new GoogleAuthProvider();
    for (const scope of GOOGLE_DRIVE_SCOPES) {
      provider.addScope(scope);
    }
    provider.setCustomParameters({
      prompt: 'consent',
    });
    googleProviderInstance = provider;
  }
  return {
    auth: firebaseAuthInstance,
    provider: googleProviderInstance,
  };
}

/**
 * Initializes the Firebase `onAuthStateChanged` listener so signing out
 * (or reloading without an in-memory access token) immediately clears
 * the cached access token in memory.
 */
export function initDriveAuth(
  onAuthSuccess?: (user: DriveAuthUserSummary, token: string) => void,
  onAuthFailure?: () => void,
): () => void {
  const handles = ensureFirebaseAuth();
  if (!handles) {
    if (onAuthFailure) onAuthFailure();
    return () => {};
  }

  if (!authListenerInitialized) {
    authListenerInitialized = true;
    onAuthStateChanged(handles.auth, (user: User | null) => {
      if (user) {
        cachedUser = toUserSummary(user);
        if (!cachedAccessToken && !isSigningIn) {
          cachedAccessToken = null;
        }
      } else {
        cachedUser = null;
        cachedAccessToken = null;
      }
      notifySubscribers();
    });
  }

  const unsubscribe = subscribeDriveAuth((snap) => {
    if (snap.user && cachedAccessToken) {
      onAuthSuccess?.(snap.user, cachedAccessToken);
    } else if (!isSigningIn) {
      onAuthFailure?.();
    }
  });

  return unsubscribe;
}

export function subscribeDriveAuth(
  listener: (snapshot: DriveAuthSnapshot) => void,
): () => void {
  subscribers.add(listener);
  listener(getSnapshot());
  return () => {
    subscribers.delete(listener);
  };
}

export function getDriveAuthSnapshot(): DriveAuthSnapshot {
  return getSnapshot();
}

/**
 * Initiates client-side Google Sign-In popup requesting the configured Google Drive scopes.
 * Must be triggered directly by a user click gesture.
 */
export async function googleDriveSignIn(): Promise<{
  user: DriveAuthUserSummary;
  accessToken: string;
}> {
  const handles = ensureFirebaseAuth();
  if (!handles) {
    throw new Error('Google Sign-In is only available in an interactive browser session.');
  }

  try {
    isSigningIn = true;
    const result = await signInWithPopup(handles.auth, handles.provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Failed to retrieve Google Drive access token from sign-in.');
    }
    const summary = toUserSummary(result.user);
    if (!summary) {
      throw new Error('Google account details were missing from sign-in response.');
    }
    cachedUser = summary;
    cachedAccessToken = credential.accessToken;
    notifySubscribers();
    return {
      user: summary,
      accessToken: credential.accessToken,
    };
  } finally {
    isSigningIn = false;
  }
}

export async function getGoogleDriveAccessToken(): Promise<string | null> {
  return cachedAccessToken;
}

export function clearExpiredDriveAccessToken(): void {
  cachedAccessToken = null;
  notifySubscribers();
}

export async function googleDriveLogout(): Promise<void> {
  const handles = ensureFirebaseAuth();
  cachedAccessToken = null;
  cachedUser = null;
  notifySubscribers();
  if (handles) {
    await handles.auth.signOut();
  }
}
