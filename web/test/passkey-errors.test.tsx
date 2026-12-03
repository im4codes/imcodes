/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import {
  checkBrowserWebAuthnSupport,
  classifyPasskeyError,
  isNativeAuthSheetCancellation,
  validateNativePasskeyServerUrl,
} from '../src/passkey-errors.js';

const {
  listPasskeysMock,
  passkeyRegisterBeginMock,
  passkeyRegisterCompleteMock,
  startRegistrationMock,
  cancelCeremonyMock,
} = vi.hoisted(() => ({
  listPasskeysMock: vi.fn(),
  passkeyRegisterBeginMock: vi.fn(),
  passkeyRegisterCompleteMock: vi.fn(),
  startRegistrationMock: vi.fn(),
  cancelCeremonyMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: (...args: unknown[]) => startRegistrationMock(...args),
  WebAuthnAbortService: { cancelCeremony: (...args: unknown[]) => cancelCeremonyMock(...args) },
}));

vi.mock('../src/api.js', () => ({
  listPasskeys: (...args: unknown[]) => listPasskeysMock(...args),
  deletePasskey: vi.fn(),
  passkeyRegisterBegin: (...args: unknown[]) => passkeyRegisterBeginMock(...args),
  passkeyRegisterComplete: (...args: unknown[]) => passkeyRegisterCompleteMock(...args),
}));

import { PasskeyManager } from '../src/components/PasskeyManager.js';

describe('passkey-errors helpers', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'credentials');
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('validates native passkey server URLs and requires HTTPS for non-loopback hosts', () => {
    expect(validateNativePasskeyServerUrl(undefined)).toEqual({
      valid: false,
      key: 'login.passkey_server_url_invalid',
    });
    expect(validateNativePasskeyServerUrl('not-a-url')).toEqual({
      valid: false,
      key: 'login.passkey_server_url_invalid',
    });
    expect(validateNativePasskeyServerUrl('http://my.customdomain.cn')).toEqual({
      valid: false,
      key: 'login.passkey_https_required',
    });
    expect(validateNativePasskeyServerUrl('http://localhost:3000').valid).toBe(true);
    expect(validateNativePasskeyServerUrl('http://127.0.0.1:8787').valid).toBe(true);
    expect(validateNativePasskeyServerUrl('https://code.custom.example:8443').valid).toBe(true);
  });

  it('detects insecure context and missing WebAuthn support', () => {
    vi.stubGlobal('isSecureContext', false);
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    Object.defineProperty(navigator, 'credentials', { value: { get: vi.fn(), create: vi.fn() }, configurable: true });
    expect(checkBrowserWebAuthnSupport()).toBe('login.passkey_https_required');

    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('PublicKeyCredential', undefined);
    expect(checkBrowserWebAuthnSupport()).toBe('login.passkey_unsupported');

    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    // Missing navigator.credentials altogether
    Reflect.deleteProperty(navigator, 'credentials');
    expect(checkBrowserWebAuthnSupport()).toBe('login.passkey_unsupported');

    // Present navigator.credentials without get/create methods
    Object.defineProperty(navigator, 'credentials', { value: { get: vi.fn() }, configurable: true });
    expect(checkBrowserWebAuthnSupport()).toBe('login.passkey_unsupported');

    Object.defineProperty(navigator, 'credentials', { value: { get: vi.fn(), create: vi.fn() }, configurable: true });
    expect(checkBrowserWebAuthnSupport()).toBeNull();
  });

  it('classifies WebAuthn DOMException names, wrapped cause errors, and HTTP 404', () => {
    const sec = new Error('The operation is insecure.');
    sec.name = 'SecurityError';
    expect(classifyPasskeyError(sec)).toBe('login.passkey_security_error');

    const notSup = new Error('NotSupportedError: operation unsupported');
    notSup.name = 'WebAuthnError';
    expect(classifyPasskeyError(notSup)).toBe('login.passkey_not_supported_error');

    const wrappedCause = Object.assign(new Error('ceremony failed'), {
      name: 'WebAuthnError',
      cause: { name: 'InvalidStateError', message: 'authenticator already registered' },
    });
    expect(classifyPasskeyError(wrappedCause, 'passkey.add_error')).toBe('login.passkey_invalid_state');

    const cancelled = Object.assign(new Error('The operation either timed out or was not allowed.'), {
      name: 'NotAllowedError',
    });
    expect(classifyPasskeyError(cancelled)).toBe('login.passkey_cancelled');

    expect(classifyPasskeyError({ status: 404 })).toBe('login.passkey_not_found');
    expect(classifyPasskeyError(new Error('unexpected failure'), 'passkey.add_error')).toBe('passkey.add_error');
  });

  it('only treats explicit cancellation as native auth sheet dismissal', () => {
    expect(isNativeAuthSheetCancellation(new Error('cancelled'))).toBe(true);
    expect(isNativeAuthSheetCancellation(new Error('User canceled login'))).toBe(true);
    expect(isNativeAuthSheetCancellation(new Error('Failed to start authentication session'))).toBe(false);
    expect(isNativeAuthSheetCancellation(new Error('SecurityError'))).toBe(false);
  });
});

describe('PasskeyManager error reporting', () => {
  beforeEach(() => {
    listPasskeysMock.mockResolvedValue({ credentials: [] });
    passkeyRegisterBeginMock.mockReset();
    startRegistrationMock.mockReset();
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'credentials', { value: { get: vi.fn(), create: vi.fn() }, configurable: true });
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(navigator, 'credentials');
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows HTTPS preflight error and classifies SecurityError / NotAllowedError on add', async () => {
    vi.stubGlobal('isSecureContext', false);
    const v1 = render(<PasskeyManager />);
    const addBtn1 = await screen.findByRole('button', { name: 'passkey.add' });
    fireEvent.click(addBtn1);
    expect(await screen.findByText('login.passkey_https_required')).toBeDefined();
    expect(passkeyRegisterBeginMock).not.toHaveBeenCalled();
    v1.unmount();

    vi.stubGlobal('isSecureContext', true);
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c1', challenge: 'abc' });
    const secErr = new Error('The operation is insecure.');
    secErr.name = 'SecurityError';
    startRegistrationMock.mockRejectedValueOnce(secErr);

    const v2 = render(<PasskeyManager />);
    const addBtn2 = await screen.findByRole('button', { name: 'passkey.add' });
    fireEvent.click(addBtn2);
    expect(await screen.findByText('login.passkey_security_error')).toBeDefined();

    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c2', challenge: 'abc' });
    const cancelErr = new Error('The operation either timed out or was not allowed.');
    cancelErr.name = 'NotAllowedError';
    startRegistrationMock.mockRejectedValueOnce(cancelErr);
    fireEvent.click(addBtn2);
    expect(await screen.findByText('login.passkey_cancelled')).toBeDefined();
    v2.unmount();
  });

  it('shows slow-prompt notice when PasskeyManager registration hangs and clears on settle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolveReg!: (v: unknown) => void;
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c3', challenge: 'abc' });
    startRegistrationMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveReg = resolve;
    }));

    const view = render(<PasskeyManager />);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'passkey.add' })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'passkey.add' }));
    await vi.waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(1));

    expect(screen.queryByText('login.passkey_slow_prompt')).toBeNull();
    vi.advanceTimersByTime(7000);
    expect(await screen.findByText('login.passkey_slow_prompt')).toBeDefined();

    resolveReg({ id: 'new-cred' });
    await vi.waitFor(() => expect(screen.queryByText('login.passkey_slow_prompt')).toBeNull());
    view.unmount();
  });

  it('cancels hung PasskeyManager registration and ignores late resolution', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    cancelCeremonyMock.mockClear();
    passkeyRegisterCompleteMock.mockClear();

    let resolveStale!: (v: unknown) => void;
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c-mgr-1', challenge: 'abc' });
    startRegistrationMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStale = resolve;
    }));

    const view = render(<PasskeyManager />);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'passkey.add' })).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'passkey.add' }));
    await vi.waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(1));

    vi.advanceTimersByTime(7000);
    const cancelBtn = await screen.findByTestId('passkey-manager-cancel-pending');
    fireEvent.click(cancelBtn);

    expect(cancelCeremonyMock).toHaveBeenCalledTimes(1);
    const addBtn = screen.getByRole('button', { name: 'passkey.add' }) as HTMLButtonElement;
    expect(addBtn.disabled).toBe(false);

    // Start Attempt B while Attempt A resolves late -> Attempt B keeps its 7s slow-prompt notice and cancel button
    passkeyRegisterBeginMock.mockResolvedValueOnce({ challengeId: 'c-mgr-2', challenge: 'def' });
    startRegistrationMock.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(addBtn);
    await vi.waitFor(() => expect(startRegistrationMock).toHaveBeenCalledTimes(2));

    resolveStale({ id: 'stale-cred' });
    await Promise.resolve();
    await Promise.resolve();
    expect(passkeyRegisterCompleteMock).not.toHaveBeenCalled();

    vi.advanceTimersByTime(7000);
    expect(await screen.findByTestId('passkey-manager-cancel-pending')).toBeDefined();
    view.unmount();
  });
});
