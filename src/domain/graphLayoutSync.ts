import type { GraphNodeLayoutEntry, PatchGraphLayoutRequest } from './apiTypes';
import type { GraphLayoutChangePayload } from './graphArrange';

export interface DirtyNodeFields {
  coords?: {
    x: number | null;
    y: number | null;
    gen: number;
    onlyIfUnset: boolean;
  };
  pinned?: {
    value: boolean | null;
    gen: number;
  };
}

interface ProjectSyncBucket {
  gen: number;
  resetGen: number;
  dirtyNodes: Map<string, DirtyNodeFields>;
  inFlight: boolean;
  inFlightController: AbortController | null;
  needsReflush: boolean;
  hasFailed: boolean;
  clientSeq: number;
  lastKeepaliveGen: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface GraphLayoutSyncQueueOptions {
  debounceMs?: number;
  clientSessionId?: string;
  sendPatch: (
    projectId: string,
    req: PatchGraphLayoutRequest,
    opts?: { keepalive?: boolean; signal?: AbortSignal },
  ) => Promise<void>;
  onErrorStateChange?: (projectId: string, hasError: boolean) => void;
  onIdleStateChange?: (projectId: string, hasPendingOrInFlight: boolean) => void;
}

function createClientSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Per-project single-flight, field-level algebraic sync engine for graph node layouts.
 *
 * Guarantees:
 * - P0-1 (field-level merge): updating `userLayoutX`/`userLayoutY` never clobbers a dirty
 *   `layoutPinned` flag queued within the same debounce window (or vice versa).
 * - P0-2 (single-flight serialization): at most ONE PATCH request is in flight per projectId
 *   at any moment; edits arriving while in flight accumulate in the dirty map and drain
 *   immediately after the in-flight request settles, preventing out-of-order overwrites.
 * - P0-3 (generation-accurate acknowledgement): a 200 OK only clears fields whose generation
 *   is <= the generation captured when that request was dispatched; any failed (e.g. 503) or
 *   newer unconfirmed fields remain in the dirty map and are bundled into the next save/retry.
 */
export class GraphLayoutSyncQueue {
  private readonly debounceMs: number;
  private readonly clientSessionId: string;
  private readonly sendPatch: GraphLayoutSyncQueueOptions['sendPatch'];
  private readonly onErrorStateChange?: GraphLayoutSyncQueueOptions['onErrorStateChange'];
  private readonly onIdleStateChange?: GraphLayoutSyncQueueOptions['onIdleStateChange'];
  private readonly buckets = new Map<string, ProjectSyncBucket>();

  constructor(opts: GraphLayoutSyncQueueOptions) {
    this.debounceMs = opts.debounceMs ?? 400;
    this.clientSessionId = opts.clientSessionId ?? createClientSessionId();
    this.sendPatch = opts.sendPatch;
    this.onErrorStateChange = opts.onErrorStateChange;
    this.onIdleStateChange = opts.onIdleStateChange;
  }

  getClientSessionId(): string {
    return this.clientSessionId;
  }

  private getOrCreateBucket(projectId: string): ProjectSyncBucket {
    let bucket = this.buckets.get(projectId);
    if (!bucket) {
      bucket = {
        gen: 0,
        resetGen: 0,
        dirtyNodes: new Map(),
        inFlight: false,
        inFlightController: null,
        needsReflush: false,
        hasFailed: false,
        clientSeq: 0,
        lastKeepaliveGen: 0,
        timer: null,
      };
      this.buckets.set(projectId, bucket);
    }
    return bucket;
  }

  private hasDirty(bucket: ProjectSyncBucket): boolean {
    return bucket.resetGen > 0 || bucket.dirtyNodes.size > 0;
  }

  private notifyIdle(projectId: string, bucket: ProjectSyncBucket): void {
    this.onIdleStateChange?.(projectId, bucket.inFlight || this.hasDirty(bucket));
  }

  enqueue(projectId: string, payload: GraphLayoutChangePayload): void {
    const bucket = this.getOrCreateBucket(projectId);

    if (payload.resetAll) {
      bucket.gen += 1;
      bucket.resetGen = bucket.gen;
      bucket.dirtyNodes.clear();
      bucket.lastKeepaliveGen = 0;
    } else {
      for (const entry of payload.entries) {
        const prev = bucket.dirtyNodes.get(entry.nodeId) ?? {};
        const next: DirtyNodeFields = {
          ...(prev.coords ? { coords: { ...prev.coords } } : {}),
          ...(prev.pinned ? { pinned: { ...prev.pinned } } : {}),
        };

        const incomingOnlyIfUnset = Boolean(payload.onlyIfUnset);
        const existingIsExplicit = Boolean(next.coords && !next.coords.onlyIfUnset);
        if (!incomingOnlyIfUnset || !existingIsExplicit) {
          bucket.gen += 1;
          next.coords = {
            x: entry.userLayoutX,
            y: entry.userLayoutY,
            gen: bucket.gen,
            onlyIfUnset: incomingOnlyIfUnset,
          };
          bucket.lastKeepaliveGen = 0;
        }

        if (entry.layoutPinned !== undefined) {
          bucket.gen += 1;
          next.pinned = {
            value: entry.layoutPinned,
            gen: bucket.gen,
          };
          bucket.lastKeepaliveGen = 0;
        }

        if (next.coords || next.pinned) {
          bucket.dirtyNodes.set(entry.nodeId, next);
        }
      }
    }

    this.notifyIdle(projectId, bucket);

    if (payload.immediate) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      void this.flush(projectId);
      return;
    }

    if (bucket.inFlight) {
      // Hold in dirty map; will drain immediately when current in-flight request finishes
      bucket.needsReflush = true;
      return;
    }

    if (bucket.timer !== null) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      void this.flush(projectId);
    }, this.debounceMs);
  }

  private buildRequestSnapshot(bucket: ProjectSyncBucket): {
    req: PatchGraphLayoutRequest;
    sentResetGen: number;
    sentCoordsGen: Map<string, number>;
    sentPinnedGen: Map<string, number>;
  } | null {
    const entries: GraphNodeLayoutEntry[] = [];
    const sentCoordsGen = new Map<string, number>();
    const sentPinnedGen = new Map<string, number>();
    let allOnlyIfUnset = true;

    for (const [nodeId, fields] of bucket.dirtyNodes.entries()) {
      if (!fields.coords) continue;
      if (!fields.coords.onlyIfUnset || fields.pinned !== undefined) {
        allOnlyIfUnset = false;
      }
      const entry: GraphNodeLayoutEntry = {
        nodeId,
        userLayoutX: fields.coords.x,
        userLayoutY: fields.coords.y,
        ...(fields.pinned !== undefined ? { layoutPinned: fields.pinned.value } : {}),
      };
      entries.push(entry);
      sentCoordsGen.set(nodeId, fields.coords.gen);
      if (fields.pinned !== undefined) {
        sentPinnedGen.set(nodeId, fields.pinned.gen);
      }
    }

    if (bucket.resetGen > 0) {
      // Atomic folding (P0 A): bundle resetAll together with any post-reset nodes (e.g., rapid Undo
      // right after Reset) into ONE atomic PATCH so neither unload nor reload can observe a half-reset state.
      return {
        req: {
          resetAll: true,
          ...(entries.length > 0 ? { nodes: entries } : {}),
        },
        sentResetGen: bucket.resetGen,
        sentCoordsGen,
        sentPinnedGen,
      };
    }

    if (entries.length === 0) return null;

    return {
      req: {
        nodes: entries,
        ...(allOnlyIfUnset ? { onlyIfUnset: true } : {}),
      },
      sentResetGen: 0,
      sentCoordsGen,
      sentPinnedGen,
    };
  }

  async flush(projectId: string, opts?: { keepalive?: boolean }): Promise<void> {
    const bucket = this.buckets.get(projectId);
    if (!bucket) return;

    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }

    if (opts?.keepalive) {
      // On pagehide/beforeunload: deduplicate identical unload bursts and abort any stale in-flight
      // regular fetch before dispatching one atomic keepalive PATCH with a strictly newer clientSeq.
      if (!this.hasDirty(bucket)) return;
      if (bucket.lastKeepaliveGen === bucket.gen) return;
      const snap = this.buildRequestSnapshot(bucket);
      if (!snap) return;

      if (bucket.inFlightController) {
        bucket.inFlightController.abort();
        bucket.inFlightController = null;
      }

      bucket.clientSeq += 1;
      const seq = bucket.clientSeq;
      bucket.lastKeepaliveGen = bucket.gen;
      try {
        await this.sendPatch(
          projectId,
          { ...snap.req, clientSessionId: this.clientSessionId, clientSeq: seq },
          { keepalive: true },
        );
      } catch {
        // Unload keepalive failures are ignored
      }
      return;
    }

    if (bucket.inFlight) {
      bucket.needsReflush = true;
      return;
    }

    const snap = this.buildRequestSnapshot(bucket);
    if (!snap) {
      this.notifyIdle(projectId, bucket);
      return;
    }

    bucket.inFlight = true;
    bucket.needsReflush = false;
    bucket.clientSeq += 1;
    const seq = bucket.clientSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    bucket.inFlightController = controller;
    this.notifyIdle(projectId, bucket);

    try {
      await this.sendPatch(
        projectId,
        { ...snap.req, clientSessionId: this.clientSessionId, clientSeq: seq },
        { keepalive: false, signal: controller?.signal },
      );

      if (bucket.inFlightController === controller) {
        bucket.inFlightController = null;
      }

      // Generation-accurate acknowledgement: ONLY clear fields whose gen <= sentGen
      if (snap.sentResetGen > 0 && bucket.resetGen <= snap.sentResetGen) {
        bucket.resetGen = 0;
      }
      for (const [nodeId, sentGen] of snap.sentCoordsGen.entries()) {
        const cur = bucket.dirtyNodes.get(nodeId);
        if (cur?.coords && cur.coords.gen <= sentGen) {
          delete cur.coords;
        }
        if (cur && !cur.coords && !cur.pinned) {
          bucket.dirtyNodes.delete(nodeId);
        }
      }
      for (const [nodeId, sentGen] of snap.sentPinnedGen.entries()) {
        const cur = bucket.dirtyNodes.get(nodeId);
        if (cur?.pinned && cur.pinned.gen <= sentGen) {
          delete cur.pinned;
        }
        if (cur && !cur.coords && !cur.pinned) {
          bucket.dirtyNodes.delete(nodeId);
        }
      }

      if (bucket.hasFailed && !this.hasDirty(bucket)) {
        bucket.hasFailed = false;
        this.onErrorStateChange?.(projectId, false);
      }
    } catch {
      if (bucket.inFlightController === controller) {
        bucket.inFlightController = null;
      }
      if (controller?.signal.aborted) {
        // Deliberately aborted by keepalive unload handover; do not surface a false error banner
        bucket.inFlight = false;
        this.notifyIdle(projectId, bucket);
        return;
      }
      // Preserve ALL unconfirmed dirty fields in bucket.dirtyNodes / resetGen!
      bucket.hasFailed = true;
      this.onErrorStateChange?.(projectId, true);
      bucket.inFlight = false;
      this.notifyIdle(projectId, bucket);
      return;
    }

    bucket.inFlight = false;
    const moreDirty = this.hasDirty(bucket);
    this.notifyIdle(projectId, bucket);

    if (moreDirty || bucket.needsReflush) {
      bucket.needsReflush = false;
      if (this.hasDirty(bucket)) {
        // Clear previous failure banner once we're draining newly queued confirmed work,
        // or keep draining in strict serial order until everything is confirmed.
        await this.flush(projectId);
      }
    } else if (bucket.hasFailed) {
      bucket.hasFailed = false;
      this.onErrorStateChange?.(projectId, false);
    }
  }

  async flushAll(opts?: { keepalive?: boolean }): Promise<void> {
    const ids = Array.from(this.buckets.keys());
    await Promise.all(ids.map((pid) => this.flush(pid, opts)));
  }

  async retry(projectId: string): Promise<void> {
    const bucket = this.buckets.get(projectId);
    if (!bucket || !this.hasDirty(bucket)) return;
    bucket.hasFailed = false;
    this.onErrorStateChange?.(projectId, false);
    await this.flush(projectId);
  }

  hasPendingOrInFlight(projectId: string): boolean {
    const bucket = this.buckets.get(projectId);
    if (!bucket) return false;
    return bucket.inFlight || this.hasDirty(bucket);
  }

  hasFailed(projectId: string): boolean {
    return this.buckets.get(projectId)?.hasFailed ?? false;
  }

  getDirtySnapshot(projectId: string): { resetPending: boolean; dirtyNodeIds: string[] } {
    const bucket = this.buckets.get(projectId);
    if (!bucket) return { resetPending: false, dirtyNodeIds: [] };
    return {
      resetPending: bucket.resetGen > 0,
      dirtyNodeIds: Array.from(bucket.dirtyNodes.keys()),
    };
  }

  clearTimers(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }
  }
}
