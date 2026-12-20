import { EventEmitter } from 'node:events';
import type { PageUpdateNotice, StageId, StudioState } from '../../src/domain/apiTypes';

export interface WorkspaceBroadcastEvent {
  type: 'workspace_updated' | 'viewer_navigate';
  projectId: string;
  stage?: StageId;
  summary: string;
  source: 'mcp_host' | 'api' | 'sidekick';
  timestamp: string;
  workspace?: StudioState;
  pageUpdate?: PageUpdateNotice;
}

export class WorkspaceEventBus {
  private readonly emitter = new EventEmitter();
  constructor() { this.emitter.setMaxListeners(100); }
  publish(event: WorkspaceBroadcastEvent): void {
    this.emitter.emit(`project:${event.projectId}`, event);
    this.emitter.emit('all', event);
  }
  subscribe(projectId: string, listener: (event: WorkspaceBroadcastEvent) => void): () => void {
    const ch = `project:${projectId}`;
    this.emitter.on(ch, listener);
    return () => { this.emitter.off(ch, listener); };
  }
  subscribeAll(listener: (event: WorkspaceBroadcastEvent) => void): () => void {
    this.emitter.on('all', listener);
    return () => { this.emitter.off('all', listener); };
  }
  listenerCount(projectId?: string): number {
    return this.emitter.listenerCount(projectId ? `project:${projectId}` : 'all');
  }
}

export const createWorkspaceEventBus = (): WorkspaceEventBus => new WorkspaceEventBus();
