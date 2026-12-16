import { startRegistration } from '@simplewebauthn/browser';
import { passkeyRegisterBegin, passkeyRegisterComplete } from './api.js';
import { isNative } from './native.js';
import {
  PASSKEY_SLOW_PROMPT_MS,
  checkBrowserWebAuthnSupport,
  isNativeAuthSheetCancellation,
  validateNativePasskeyServerUrl,
} from './passkey-errors.js';

export interface RegisterPasskeyForCurrentAccountOptions {
  deviceName?: string;
  serverUrl?: string | null;
  onSlowPrompt?: () => void;
  onClearSlowPrompt?: () => void;
  onPromptPendingChange?: (pending: boolean) => void;
  isActive?: () => boolean;
}

export interface RegisterPasskeyForCurrentAccountResult {
  aborted: boolean;
}

function encodeBase64UrlJson(payload: Record<string, unknown>): string {
  const json = JSON.stringify(payload);
  const utf8 = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of utf8) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Add a Passkey to the currently signed-in account on both Web (browser WebAuthn)
 * and Native Capacitor apps (via ASWebAuthenticationSession / Custom Tabs on serverOrigin).
 */
export async function registerPasskeyForCurrentAccount(
  options: RegisterPasskeyForCurrentAccountOptions = {},
): Promise<RegisterPasskeyForCurrentAccountResult> {
  const isActive = options.isActive ?? (() => true);
  const trimmedDeviceName = options.deviceName?.trim() || undefined;

  if (isNative()) {
    const rawServerUrl = options.serverUrl?.trim()
      ? options.serverUrl
      : (await import('./api.js')).getApiBaseUrl();
    const validation = validateNativePasskeyServerUrl(rawServerUrl);
    if (!validation.valid) {
      throw new Error(validation.key);
    }
    const [{ getAuthKey }, { default: AuthSession }] = await Promise.all([
      import('./biometric-auth.js'),
      import('./plugins/auth-session.js'),
    ]);
    const apiKey = await getAuthKey(rawServerUrl.trim());
    if (!apiKey) {
      throw new Error('passkey.add_error');
    }
    const statePayload: Record<string, unknown> = { apiKey };
    if (trimmedDeviceName) {
      statePayload.deviceName = trimmedDeviceName;
    }
    const url = new URL('/', validation.url);
    url.searchParams.set('native_callback', 'imcodes://passkey-add');
    url.searchParams.set('action', 'passkey_add');
    url.searchParams.set('_t', String(Date.now()));
    url.hash = `state=${encodeURIComponent(encodeBase64UrlJson(statePayload))}`;

    let resultUrl: string;
    try {
      const result = await AuthSession.start({ url: url.toString(), callbackScheme: 'imcodes' });
      resultUrl = result.url;
    } catch (err: unknown) {
      if (isNativeAuthSheetCancellation(err)) {
        throw new Error('login.passkey_cancelled');
      }
      throw err;
    }
    if (!isActive()) return { aborted: true };
    const callback = new URL(resultUrl);
    if (callback.searchParams.get('ok') === '1') {
      return { aborted: false };
    }
    const callbackError = callback.searchParams.get('error');
    throw new Error(callbackError || 'passkey.add_error');
  }

  const supportError = checkBrowserWebAuthnSupport();
  if (supportError) {
    throw new Error(supportError);
  }

  const beginRes = await passkeyRegisterBegin();
  const { challengeId, ...regOptions } = beginRes;
  if (!isActive()) return { aborted: true };

  options.onPromptPendingChange?.(true);
  let slowTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    slowTimer = null;
    if (isActive()) {
      options.onSlowPrompt?.();
    }
  }, PASSKEY_SLOW_PROMPT_MS);

  try {
    const regResponse = await startRegistration(regOptions as never);
    if (!isActive()) return { aborted: true };
    if (slowTimer !== null) {
      clearTimeout(slowTimer);
      slowTimer = null;
    }
    options.onClearSlowPrompt?.();
    options.onPromptPendingChange?.(false);
    await passkeyRegisterComplete(challengeId, regResponse, trimmedDeviceName);
    if (!isActive()) return { aborted: true };
    return { aborted: false };
  } finally {
    if (slowTimer !== null) {
      clearTimeout(slowTimer);
      slowTimer = null;
    }
    if (isActive()) {
      options.onClearSlowPrompt?.();
      options.onPromptPendingChange?.(false);
    }
  }
}
