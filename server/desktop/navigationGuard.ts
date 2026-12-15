import { createRequire } from 'node:module';
import { resolvePackageAssetPath } from '../runtimePaths';

export interface DesktopNavigationDecision {
  action: 'allow' | 'open_external' | 'block';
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
  evaluateDesktopNavigation(
    targetUrl: string,
    allowedOrigin: string,
  ): DesktopNavigationDecision;
  buildSecureWebPreferences(preloadPath: string): DesktopWebPreferences;
}

const require = createRequire(import.meta.url);
const securityPolicy = require(
  resolvePackageAssetPath('electron', 'securityPolicy.cjs'),
) as SecurityPolicyModule;

export function evaluateDesktopNavigation(
  targetUrl: string,
  allowedOrigin: string,
): DesktopNavigationDecision {
  return securityPolicy.evaluateDesktopNavigation(targetUrl, allowedOrigin);
}

export function buildSecureWebPreferences(
  preloadPath: string,
): DesktopWebPreferences {
  return securityPolicy.buildSecureWebPreferences(preloadPath);
}
