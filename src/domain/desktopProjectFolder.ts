import type { StudioState } from './workspace';

type FolderFields = Pick<StudioState, 'projectId' | 'workspaceDir' | 'workspaceDirStatus'>;

// Lens, graph and agent responses can omit desktop-only fields.
export function retainProjectFolder<T extends FolderFields>(prev: FolderFields, next: T): T {
  if (!prev.projectId || next.projectId !== prev.projectId ||
      next.workspaceDir !== undefined || next.workspaceDirStatus !== undefined) return next;
  return { ...next, workspaceDir: prev.workspaceDir, workspaceDirStatus: prev.workspaceDirStatus };
}

export interface DesktopProjectFolderSelectOptions {
  defaultPath?: string;
  title?: string;
}

export interface DesktopProjectFolderSelectResult {
  canceled: boolean;
  path: string | null;
}

export interface DesktopProjectFolderOpenResult {
  ok: boolean;
  error?: string;
}

export interface DesktopProjectFolderBridge {
  selectDirectory: (options?: DesktopProjectFolderSelectOptions) => Promise<DesktopProjectFolderSelectResult>;
  openDirectory: (dirPath: string) => Promise<DesktopProjectFolderOpenResult>;
}

interface DesktopWindowShape {
  fieldnotesDesktop?: {
    isDesktop?: boolean;
    projectFolder?: Partial<DesktopProjectFolderBridge>;
  };
}

export function getDesktopProjectFolderBridge(win?: unknown): DesktopProjectFolderBridge | null {
  const target = win !== undefined ? win : typeof window !== 'undefined' ? window : null;
  if (!target || typeof target !== 'object') return null;
  const desktop = (target as DesktopWindowShape).fieldnotesDesktop;
  if (!desktop || desktop.isDesktop !== true) return null;
  const bridge = desktop.projectFolder;
  if (!bridge || typeof bridge !== 'object') return null;
  if (typeof bridge.selectDirectory !== 'function' || typeof bridge.openDirectory !== 'function') {
    return null;
  }
  return bridge as DesktopProjectFolderBridge;
}

export function isDesktopProjectFolderAvailable(opts?: {
  offline?: boolean;
  cloudAuthEnabled?: boolean;
  win?: unknown;
}): boolean {
  if (opts?.offline === true || opts?.cloudAuthEnabled === true) return false;
  return getDesktopProjectFolderBridge(opts?.win) !== null;
}

export function formatShortFolderName(fullPath: string | null | undefined): string {
  const raw = typeof fullPath === 'string' ? fullPath.trim() : '';
  if (!raw) return '';
  const stripped = raw.replace(/[\\/]+$/, '');
  if (!stripped) return raw;
  const parts = stripped.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return raw;
  return parts[parts.length - 1] ?? raw;
}

export function isWorkspaceDirDisconnected(
  status: { state?: string } | null | undefined,
): boolean {
  return status?.state === 'missing' || status?.state === 'unwritable';
}
