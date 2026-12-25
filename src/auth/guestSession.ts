export const GUEST_TOKEN_STORAGE_KEY = 'fieldnotes.guest.token.v1';
export const GUEST_NOTICE_STORAGE_KEY = 'fieldnotes.guest.notice.v1';
export const GUEST_COVER_SESSION_KEY = 'fieldnotes_cover_entered_v2';
export const GUEST_VIEW_SESSION_KEY = 'fieldnotes_session_view_v1';
export const GUEST_WORK_KEY_PREFIX = 'fieldnotes.work.';
export const GUEST_BROADCAST_CHANNEL_NAME = 'fieldnotes-guest-session';
export const GUEST_TOKEN_PREFIX = 'fng_';

export type GuestNoticeKind = 'cleared' | 'ended';

export type GuestBroadcastMessage =
  | { type: 'request_token' }
  | { type: 'provide_token'; token: string }
  | { type: 'session_ended'; reason: GuestNoticeKind; token?: string };

export interface BroadcastChannelLike {
  postMessage: (message: unknown) => void;
  close: () => void;
  onmessage: ((event: { data: unknown }) => void) | null;
  addEventListener?: (type: 'message', listener: (event: { data: unknown }) => void) => void;
  removeEventListener?: (type: 'message', listener: (event: { data: unknown }) => void) => void;
}

export type BroadcastChannelCtorLike = new (name: string) => BroadcastChannelLike;

export function isGuestToken(token: unknown): token is string {
  return typeof token === 'string' && token.startsWith(GUEST_TOKEN_PREFIX) && token.length > GUEST_TOKEN_PREFIX.length;
}

function isGuestNoticeKind(value: unknown): value is GuestNoticeKind {
  return value === 'cleared' || value === 'ended';
}

function getDefaultSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function getDefaultLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readGuestToken(storage?: Storage | null): string | null {
  const target = storage !== undefined ? storage : getDefaultSessionStorage();
  if (!target) return null;
  try {
    const raw = target.getItem(GUEST_TOKEN_STORAGE_KEY);
    return isGuestToken(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeGuestToken(token: string, storage?: Storage | null): void {
  const target = storage !== undefined ? storage : getDefaultSessionStorage();
  if (!target || !isGuestToken(token)) return;
  try {
    target.setItem(GUEST_TOKEN_STORAGE_KEY, token);
  } catch { /* ignore storage quota/privacy failures */ }
}

export function removeGuestToken(storage?: Storage | null): void {
  const target = storage !== undefined ? storage : getDefaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(GUEST_TOKEN_STORAGE_KEY);
  } catch { /* ignore */ }
}

export function writeGuestNotice(notice: GuestNoticeKind, storage?: Storage | null): void {
  const target = storage !== undefined ? storage : getDefaultSessionStorage();
  if (!target) return;
  try {
    target.setItem(GUEST_NOTICE_STORAGE_KEY, notice);
  } catch { /* ignore */ }
}

export function consumeGuestNotice(storage?: Storage | null): GuestNoticeKind | null {
  const target = storage !== undefined ? storage : getDefaultSessionStorage();
  if (!target) return null;
  try {
    const raw = target.getItem(GUEST_NOTICE_STORAGE_KEY);
    target.removeItem(GUEST_NOTICE_STORAGE_KEY);
    return isGuestNoticeKind(raw) ? raw : null;
  } catch {
    return null;
  }
}

function removePrefixedKeys(storage: Storage | null | undefined, prefix: string): number {
  if (!storage) return 0;
  let removed = 0;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key !== null && key.startsWith(prefix)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      storage.removeItem(key);
      removed += 1;
    }
  } catch { /* ignore inaccessible storage */ }
  return removed;
}

export interface ClearGuestBrowserStateOptions {
  keepNotice?: GuestNoticeKind;
  localStorageRef?: Storage | null;
  sessionStorageRef?: Storage | null;
}

/**
 * Clears guest token, cover/session view flags, and all unsent draft keys
 * (`fieldnotes.work.*`) from BOTH localStorage and sessionStorage while
 * preserving device preferences (`fieldnotes-locale`, `fieldnotes.themeMode`, etc.).
 */
export function clearGuestBrowserState(opts?: ClearGuestBrowserStateOptions): void {
  const sStore = opts?.sessionStorageRef !== undefined ? opts.sessionStorageRef : getDefaultSessionStorage();
  const lStore = opts?.localStorageRef !== undefined ? opts.localStorageRef : getDefaultLocalStorage();

  if (sStore) {
    try {
      sStore.removeItem(GUEST_TOKEN_STORAGE_KEY);
      sStore.removeItem(GUEST_COVER_SESSION_KEY);
      sStore.removeItem(GUEST_VIEW_SESSION_KEY);
    } catch { /* ignore */ }
  }

  removePrefixedKeys(sStore, GUEST_WORK_KEY_PREFIX);
  removePrefixedKeys(lStore, GUEST_WORK_KEY_PREFIX);

  if (sStore) {
    try {
      if (opts?.keepNotice) {
        sStore.setItem(GUEST_NOTICE_STORAGE_KEY, opts.keepNotice);
      } else {
        sStore.removeItem(GUEST_NOTICE_STORAGE_KEY);
      }
    } catch { /* ignore */ }
  }
}

export function setGuestDocumentAttribute(active: boolean, doc?: Document | null): void {
  const target = doc !== undefined ? doc : (typeof document !== 'undefined' ? document : null);
  const root = target?.documentElement;
  if (!root) return;
  if (active) {
    root.setAttribute('data-fn-guest', 'true');
  } else {
    root.removeAttribute('data-fn-guest');
  }
}

export interface GuestBroadcastBridgeOptions {
  getToken: () => string | null;
  onSessionEnded: (reason: GuestNoticeKind, endedToken?: string) => void;
  BroadcastChannelImpl?: BroadcastChannelCtorLike | null;
  channelName?: string;
}

export interface GuestBroadcastBridge {
  available: boolean;
  requestTokenFromSiblings: (timeoutMs?: number) => Promise<string | null>;
  broadcastSessionEnded: (reason: GuestNoticeKind, endedToken?: string) => void;
  close: () => void;
}

function resolveBroadcastChannelCtor(override?: BroadcastChannelCtorLike | null): BroadcastChannelCtorLike | null {
  if (override !== undefined) return override;
  if (typeof globalThis !== 'undefined' && typeof globalThis.BroadcastChannel === 'function') {
    return globalThis.BroadcastChannel as unknown as BroadcastChannelCtorLike;
  }
  return null;
}

export function createGuestBroadcastBridge(opts: GuestBroadcastBridgeOptions): GuestBroadcastBridge {
  const Ctor = resolveBroadcastChannelCtor(opts.BroadcastChannelImpl);
  if (!Ctor) {
    return {
      available: false,
      requestTokenFromSiblings: async () => null,
      broadcastSessionEnded: () => {},
      close: () => {},
    };
  }

  let channel: BroadcastChannelLike | null = null;
  try {
    channel = new Ctor(opts.channelName ?? GUEST_BROADCAST_CHANNEL_NAME);
  } catch {
    return {
      available: false,
      requestTokenFromSiblings: async () => null,
      broadcastSessionEnded: () => {},
      close: () => {},
    };
  }

  const tokenWaiters = new Set<(token: string) => void>();
  let closed = false;

  const handleMessage = (event: { data: unknown }) => {
    if (closed) return;
    const msg = event?.data as Partial<GuestBroadcastMessage> | null | undefined;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

    if (msg.type === 'request_token') {
      const current = opts.getToken();
      if (isGuestToken(current)) {
        try {
          channel?.postMessage({ type: 'provide_token', token: current } satisfies GuestBroadcastMessage);
        } catch { /* ignore */ }
      }
      return;
    }

    if (msg.type === 'provide_token' && isGuestToken(msg.token)) {
      for (const waiter of Array.from(tokenWaiters)) {
        waiter(msg.token);
      }
      return;
    }

    if (msg.type === 'session_ended' && isGuestNoticeKind(msg.reason)) {
      const endedToken = isGuestToken(msg.token) ? msg.token : undefined;
      opts.onSessionEnded(msg.reason, endedToken);
    }
  };

  if (typeof channel.addEventListener === 'function') {
    channel.addEventListener('message', handleMessage);
  } else {
    channel.onmessage = handleMessage;
  }

  return {
    available: true,
    requestTokenFromSiblings: (timeoutMs = 120) => {
      if (closed || !channel) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          tokenWaiters.delete(onToken);
          resolve(value);
        };
        const onToken = (token: string) => finish(token);
        const timer = setTimeout(() => finish(null), Math.max(0, timeoutMs));
        tokenWaiters.add(onToken);
        try {
          channel?.postMessage({ type: 'request_token' } satisfies GuestBroadcastMessage);
        } catch {
          finish(null);
        }
      });
    },
    broadcastSessionEnded: (reason: GuestNoticeKind, endedToken?: string) => {
      if (closed || !channel) return;
      try {
        channel.postMessage({
          type: 'session_ended',
          reason,
          ...(isGuestToken(endedToken) ? { token: endedToken } : {}),
        } satisfies GuestBroadcastMessage);
      } catch { /* ignore */ }
    },
    close: () => {
      if (closed) return;
      closed = true;
      tokenWaiters.clear();
      try {
        if (channel && typeof channel.removeEventListener === 'function') {
          channel.removeEventListener('message', handleMessage);
        } else if (channel) {
          channel.onmessage = null;
        }
        channel?.close();
      } catch { /* ignore */ }
      channel = null;
    },
  };
}
