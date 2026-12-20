import { createRequire } from 'node:module';
import { resolvePackageAssetPath } from '../runtimePaths';

export interface DesktopNavigationDecision {
  action: 'allow' | 'open_external' | 'deny';
  normalizedUrl: string | null;
  reason?: string;
}

export interface DesktopWebPreferences {
  preload: string;
  contextIsolation: true;
  nodeIntegration: false;
  nodeIntegrationInWorker: false;
  nodeIntegrationInSubFrames: false;
  sandbox: true;
  webSecurity: true;
  allowRunningInsecureContent: false;
  webviewTag: false;
}

interface SecurityPolicyModule {
  evaluateDesktopNavigation(targetUrl: string, allowedOrigin: string): DesktopNavigationDecision;
  buildSecureWebPreferences(preloadPath: string): DesktopWebPreferences;
}

const securityPolicy = createRequire(import.meta.url)(
  resolvePackageAssetPath('electron', 'securityPolicy.cjs'),
) as SecurityPolicyModule;

export const evaluateDesktopNavigation = (targetUrl: string, allowedOrigin: string): DesktopNavigationDecision =>
  securityPolicy.evaluateDesktopNavigation(targetUrl, allowedOrigin);

export const buildSecureWebPreferences = (preloadPath: string): DesktopWebPreferences =>
  securityPolicy.buildSecureWebPreferences(preloadPath);
