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

/**
 * In-process broadcast bus that pushes external host-agent (Codex, Antigravity,
 * Claude Code, DeepSeek Harness) MCP mutations and stage navigation directly to
 * any open local browser viewer tabs via SSE (`GET /api/projects/:projectId/events`).
 */
export class WorkspaceEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  publish(event: WorkspaceBroadcastEvent): void {
    this.emitter.emit(`project:${event.projectId}`, event);
    this.emitter.emit('all', event);
  }

  subscribe(
    projectId: string,
    listener: (event: WorkspaceBroadcastEvent) => void,
  ): () => void {
    const channel = `project:${projectId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  subscribeAll(listener: (event: WorkspaceBroadcastEvent) => void): () => void {
    this.emitter.on('all', listener);
    return () => {
      this.emitter.off('all', listener);
    };
  }

  listenerCount(projectId?: string): number {
    if (!projectId) {
      return this.emitter.listenerCount('all');
    }
    return this.emitter.listenerCount(`project:${projectId}`);
  }
}

export function createWorkspaceEventBus(): WorkspaceEventBus {
  return new WorkspaceEventBus();
}
