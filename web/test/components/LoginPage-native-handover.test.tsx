/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  CLIENT_CAPABILITIES_HEADER,
  DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY,
} from '@shared/http-header-names.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('@capacitor/app', () => ({
  App: { getInfo: vi.fn().mockResolvedValue({ version: '1.0.0' }) },
}));

vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: { current: vi.fn().mockResolvedValue({ bundle: { id: 'builtin' } }) },
}));

vi.mock('../../src/native.js', () => ({
  isNative: () => true,
}));

const { storeAuthKeyMock, storeAuthKeyIdMock } = vi.hoisted(() => ({
  storeAuthKeyMock: vi.fn().mockResolvedValue(undefined),
  storeAuthKeyIdMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/biometric-auth.js', () => ({
  storeAuthKey: storeAuthKeyMock,
  storeAuthKeyId: storeAuthKeyIdMock,
  getAuthKey: vi.fn().mockResolvedValue(null),
}));

describe('Native deferred password_must_change handover', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('sends capability header on native login, holds temporary accessToken without storing an API key, and persists API key returned by passwordChange', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/email/config')) {
        return new Response(JSON.stringify({ emailAuthEnabled: false }), { status: 200 });
      }
      if (url.endsWith('/api/auth/password/login')) {
        const headers = new Headers(init?.headers);
        expect(headers.get(CLIENT_CAPABILITIES_HEADER)).toBe(DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY);
        return new Response(JSON.stringify({
          ok: true,
          passwordMustChange: true,
          accessToken: 'temp-jwt-1',
          userId: 'u-native',
        }), { status: 200 });
      }
      if (url.endsWith('/api/auth/password/change')) {
        const headers = new Headers(init?.headers);
        expect(headers.get('Authorization')).toBe('Bearer temp-jwt-1');
        expect(JSON.parse(String(init?.body))).toMatchObject({
          oldPassword: 'OldPassword1!',
          newPassword: 'NewPassword2!',
          native: true,
        });
        return new Response(JSON.stringify({
          ok: true,
          apiKey: 'deck_final_native_key',
          keyId: 'key-final-1',
          userId: 'u-native',
        }), { status: 200 });
      }
      if (url.endsWith('/api/auth/user/me')) {
        const headers = new Headers(init?.headers);
        expect(headers.get('Authorization')).toBe('Bearer deck_final_native_key');
        return new Response(JSON.stringify({ id: 'u-native', r2RelayEnabled: true }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const apiMod = await import('../../src/api.js');
    apiMod.clearApiKey();
    apiMod.configure('https://example.test');
    const { LoginPage } = await import('../../src/pages/LoginPage.js');
    const onLoginSuccess = vi.fn();

    render(h(LoginPage, { initialMode: 'password', serverUrl: 'https://example.test', onLoginSuccess }));

    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'OldPassword1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText('login.new_password_placeholder')).toBeTruthy();
    });
    expect(storeAuthKeyMock).not.toHaveBeenCalled();
    expect(apiMod.getApiKey()).toBeNull();
    expect(onLoginSuccess).not.toHaveBeenCalled();

    fireEvent.input(screen.getByPlaceholderText('login.new_password_placeholder'), { target: { value: 'NewPassword2!' } });
    fireEvent.input(screen.getByPlaceholderText('login.confirm_password_placeholder'), { target: { value: 'NewPassword2!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.change_password_btn' }));

    await waitFor(() => {
      expect(onLoginSuccess).toHaveBeenCalledWith('u-native', 'https://example.test', true);
    });
    expect(storeAuthKeyMock).toHaveBeenCalledWith('deck_final_native_key', 'https://example.test');
    expect(storeAuthKeyIdMock).toHaveBeenCalledWith('key-final-1', 'https://example.test');
    expect(apiMod.getApiKey()).toBe('deck_final_native_key');
  });

  it('keeps concurrent requests isolated from the temporary password-change JWT without mutating global _apiKey', async () => {
    let resolveChangeFetch!: (res: Response) => void;
    const changeFetchPromise = new Promise<Response>((resolve) => {
      resolveChangeFetch = resolve;
    });
    const concurrentAuthHeaders: Array<string | null> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('/api/auth/password/change')) {
        expect(headers.get('Authorization')).toBe('Bearer temp-handover-jwt');
        expect(init?.credentials).toBe('omit');
        return changeFetchPromise;
      }
      if (url.endsWith('/api/server')) {
        concurrentAuthHeaders.push(headers.get('Authorization'));
        return new Response(JSON.stringify({ servers: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const apiMod = await import('../../src/api.js');
    apiMod.clearApiKey();
    apiMod.configure('https://example.test');

    // Start unified passwordChange with native + accessToken without persisting or mutating module-global _apiKey
    const handoverPromise = apiMod.passwordChange('OldPassword1!', 'NewPassword2!', {
      native: true,
      accessToken: 'temp-handover-jwt',
    });

    // While handover is in flight, global _apiKey remains null and concurrent apiFetch does NOT inherit temp-handover-jwt
    expect(apiMod.getApiKey()).toBeNull();
    await apiMod.apiFetch('/api/server');
    expect(concurrentAuthHeaders).toEqual([null]);
    expect(apiMod.getApiKey()).toBeNull();

    // Handover finishes cleanly and leaves global _apiKey intact even with an active prior key
    resolveChangeFetch(new Response(JSON.stringify({
      ok: true,
      apiKey: 'deck_new_native_key',
      keyId: 'key-new-1',
      userId: 'u-native',
    }), { status: 200 }));
    const res = await handoverPromise;
    expect(res.apiKey).toBe('deck_new_native_key');
    expect(apiMod.getApiKey()).toBeNull();
  });
});
