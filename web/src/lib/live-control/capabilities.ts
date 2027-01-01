import {
  getPcAppBridge,
  isAndroidDevice,
  isConstrainedMobileRuntime,
  isMobilePhone,
  readNativePlatformEnvironment,
  type NativePlatformEnvironment,
} from '../../native-platform.js';

/**
 * Returns true only when the current runtime can legitimately capture and
 * control the user's own local computer (desktop PC App or a non-mobile,
 * non-tablet browser with `getDisplayMedia`). Always returns false on phones,
 * tablets (including iPad, iPadOS desktop-mode Safari, and wide-screen Android
 * tablets), and constrained iOS/Android WebViews.
 */
export function canUseLocalLiveControl(env?: NativePlatformEnvironment): boolean {
  const resolvedEnv = env ?? readNativePlatformEnvironment();
  if (isConstrainedMobileRuntime(resolvedEnv, env ? undefined : globalThis.document?.documentElement)) {
    return false;
  }
  if (getPcAppBridge(resolvedEnv)?.localNode) return true;
  if (isMobilePhone(resolvedEnv) || isAndroidDevice(resolvedEnv)) {
    return false;
  }
  const nav = resolvedEnv.navigator as (NativePlatformEnvironment['navigator'] & {
    mediaDevices?: { getDisplayMedia?: unknown };
  }) | undefined;
  const ua = nav?.userAgent ?? '';
  const platform = [nav?.platform, nav?.userAgentData?.platform].filter(Boolean).join(' ');
  if (/\b(iPhone|iPad|iPod)\b/i.test(ua) || /\b(iPhone|iPad|iPod)\b/i.test(platform)) {
    return false;
  }
  // iPadOS Safari in desktop mode reports Macintosh / MacIntel with multi-touch.
  if ((nav?.maxTouchPoints ?? 0) > 1 && (/Macintosh|Mac OS X/i.test(ua) || /mac/i.test(platform))) {
    return false;
  }
  return typeof nav?.mediaDevices?.getDisplayMedia === 'function';
}
