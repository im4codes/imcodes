import type { PcAppWebBundleBridge, PcAppWebBundleStatus } from './native-platform.js';

export const APP_UPDATE_REQUIRED_EVENT = 'imcodes:app-update-required';
export const OTA_UPDATE_READY_EVENT = 'imcodes:ota-update-ready';

export interface OtaUpdateReadyDetail {
  version: number;
  buildTime?: string;
  origin: string;
}

export interface AppUpdateNoticeState {
  required: boolean;
  blocking: boolean;
  reason: AppUpdateReason;
  currentBuildId?: string;
  loadedBuildId: string;
  featureLabel?: string;
  dismissed?: boolean;
  otaReady?: boolean;
  otaVersion?: number;
  otaOrigin?: string;
  nonOtaRequired?: boolean;
  nonOtaReason?: AppUpdateReason;
  nonOtaCurrentBuildId?: string;
}

export function applyAppUpdateRequiredNotice(
  prev: AppUpdateNoticeState | null,
  detail: AppUpdateRequiredDetail,
  defaultLoadedBuildId: string,
  options?: { promoteExistingOnly?: boolean },
): AppUpdateNoticeState {
  const promotedOnlyFromOta = Boolean(options?.promoteExistingOnly && !prev?.nonOtaRequired && prev?.otaReady);
  if (promotedOnlyFromOta && prev) {
    return {
      ...prev,
      required: true,
      blocking: Boolean(detail.blocking) || prev.blocking,
      reason: detail.reason,
      loadedBuildId: detail.loadedBuildId ?? prev.loadedBuildId ?? defaultLoadedBuildId,
      featureLabel: detail.featureLabel ?? prev.featureLabel,
      dismissed: detail.blocking ? false : prev.dismissed,
      nonOtaRequired: false,
    };
  }

  const nextReason: AppUpdateReason = detail.reason === 'chunk_load_failed' || prev?.reason !== 'chunk_load_failed'
    ? detail.reason
    : prev.reason;
  const nextNonOtaReason: AppUpdateReason = prev?.nonOtaReason === 'chunk_load_failed'
    ? 'chunk_load_failed'
    : nextReason;

  return {
    required: true,
    blocking: Boolean(detail.blocking) || prev?.blocking === true,
    reason: nextReason,
    currentBuildId: detail.currentBuildId ?? prev?.currentBuildId,
    loadedBuildId: detail.loadedBuildId ?? prev?.loadedBuildId ?? defaultLoadedBuildId,
    featureLabel: detail.featureLabel ?? prev?.featureLabel,
    dismissed: detail.blocking ? false : prev?.dismissed,
    otaReady: prev?.otaReady,
    otaVersion: prev?.otaVersion,
    otaOrigin: prev?.otaOrigin,
    nonOtaRequired: true,
    nonOtaReason: nextNonOtaReason,
    nonOtaCurrentBuildId: detail.currentBuildId ?? prev?.nonOtaCurrentBuildId,
  };
}

export function applyNativeOtaReadyNotice(
  prev: AppUpdateNoticeState | null,
  detail: OtaUpdateReadyDetail | null,
  loadedBuildId: string,
): AppUpdateNoticeState | null {
  if (detail === null) {
    if (!prev?.nonOtaRequired) {
      return null;
    }
    return {
      ...prev,
      reason: prev.nonOtaReason ?? prev.reason,
      currentBuildId: prev.nonOtaCurrentBuildId,
      otaReady: false,
      otaVersion: undefined,
      otaOrigin: undefined,
    };
  }

  const sameOtaIdentity = Boolean(
    prev?.otaReady
    && prev?.otaVersion === detail.version
    && prev?.otaOrigin === detail.origin,
  );
  return {
    required: true,
    blocking: prev?.blocking === true,
    reason: prev?.nonOtaRequired
      ? (prev.nonOtaReason ?? prev.reason)
      : (prev?.blocking ? prev.reason : 'build_mismatch'),
    currentBuildId: prev?.nonOtaRequired
      ? (prev.nonOtaCurrentBuildId ?? prev.currentBuildId)
      : String(detail.version),
    loadedBuildId: prev?.loadedBuildId ?? loadedBuildId,
    featureLabel: prev?.featureLabel,
    dismissed: sameOtaIdentity ? prev?.dismissed : false,
    otaReady: true,
    otaVersion: detail.version,
    otaOrigin: detail.origin,
    nonOtaRequired: prev?.nonOtaRequired,
    nonOtaReason: prev?.nonOtaReason,
    nonOtaCurrentBuildId: prev?.nonOtaCurrentBuildId,
  };
}

export type AppUpdateReason =
  | 'build_mismatch'
  | 'chunk_load_failed'
  | 'version_sensitive_feature';

export interface AppBuildInfo {
  buildId: string;
  builtAt?: string;
  packageVersion?: string;
}

export interface AppUpdateRequiredDetail {
  reason: AppUpdateReason;
  currentBuildId?: string;
  loadedBuildId?: string;
  featureLabel?: string;
  blocking?: boolean;
}

export function getLoadedWebBuildId(): string {
  try {
    if (typeof __WEB_BUILD_ID__ === 'string' && __WEB_BUILD_ID__.trim()) {
      return __WEB_BUILD_ID__.trim();
    }
  } catch {
    // Test/SSR environments may not have Vite's define replacement.
  }
  return 'dev';
}

export function normalizeBuildId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function isAppBuildMismatch(loadedBuildId: unknown, currentBuildId: unknown): boolean {
  const loaded = normalizeBuildId(loadedBuildId);
  const current = normalizeBuildId(currentBuildId);
  return !!loaded && !!current && loaded !== current;
}

export function isChunkLoadFailure(error: unknown): boolean {
  const record = error && typeof error === 'object' ? error as { name?: unknown; message?: unknown } : null;
  const name = typeof record?.name === 'string' ? record.name : '';
  const message = typeof record?.message === 'string'
    ? record.message
    : typeof error === 'string'
      ? error
      : '';
  return name === 'ChunkLoadError'
    || /Failed to fetch dynamically imported module/i.test(message)
    || /Loading (?:CSS )?chunk \d+ failed/i.test(message)
    || /Importing a module script failed/i.test(message)
    || /error loading dynamically imported module/i.test(message)
    || (name === 'TypeError' && /Failed to fetch/i.test(message));
}

export async function fetchCurrentAppBuildInfo(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1_500,
): Promise<AppBuildInfo | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    const res = await fetchImpl('/api/app-build', {
      cache: 'no-store',
      signal: controller?.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const body = await res.json() as Partial<AppBuildInfo>;
    const buildId = normalizeBuildId(body.buildId);
    if (!buildId) return null;
    return {
      buildId,
      ...(typeof body.builtAt === 'string' ? { builtAt: body.builtAt } : {}),
      ...(typeof body.packageVersion === 'string' ? { packageVersion: body.packageVersion } : {}),
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface PcWebBundleUpdateResolution {
  kind: 'ready' | 'pending' | 'fallback';
  status: PcAppWebBundleStatus | null;
}

/**
 * Coordinates non-blocking PC App web-update prompts with background web-bundle staging:
 * always invokes `webBundle.check()` (unless already `downloaded`) so long-lived sessions pick up
 * newly published versions or recover after `unavailable`/`error`. Suppresses `/api/app-build`
 * prompts when bundle checks return `checking`, `downloading`, or `up_to_date` (including
 * cooldown-cached `up_to_date`), falling back to live `/api/app-build` only when bundles are
 * genuinely `unavailable`/`error`/absent.
 */
export async function resolvePcAppWebBundleUpdateCheck(
  webBundle: PcAppWebBundleBridge | null | undefined,
  cachedStatus: PcAppWebBundleStatus | null,
): Promise<PcWebBundleUpdateResolution> {
  if (!webBundle) return { kind: 'fallback', status: null };
  let status = cachedStatus ?? (await webBundle.getStatus?.().catch(() => null)) ?? null;
  if (status?.state === 'downloaded') {
    return { kind: 'ready', status };
  }
  const checked = await webBundle.check?.().catch(() => null);
  if (checked) status = checked;
  if (status?.state === 'downloaded') {
    return { kind: 'ready', status };
  }
  if (status && (status.state === 'checking' || status.state === 'downloading' || status.state === 'up_to_date')) {
    return { kind: 'pending', status };
  }
  return { kind: 'fallback', status };
}

export function dispatchAppUpdateRequired(detail: AppUpdateRequiredDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<AppUpdateRequiredDetail>(APP_UPDATE_REQUIRED_EVENT, { detail }));
}

export function notifyAppUpdateIfChunkLoadFailure(error: unknown): void {
  if (!isChunkLoadFailure(error)) return;
  dispatchAppUpdateRequired({
    reason: 'chunk_load_failed',
    loadedBuildId: getLoadedWebBuildId(),
    blocking: true,
  });
}

export function lazyImportWithAppUpdateNotice<T>(loader: () => Promise<T>): Promise<T> {
  return loader().catch((error) => {
    notifyAppUpdateIfChunkLoadFailure(error);
    throw error;
  });
}
