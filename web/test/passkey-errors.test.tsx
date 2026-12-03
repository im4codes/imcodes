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
  startRegistrationMock,
} = vi.hoisted(() => ({
  listPasskeysMock: vi.fn(),
  passkeyRegisterBeginMock: vi.fn(),
  startRegistrationMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: (...args: unknown[]) => startRegistrationMock(...args),
}));

vi.mock('../src/api.js', () => ({
  listPasskeys: (...args: unknown[]) => listPasskeysMock(...args),
  deletePasskey: vi.fn(),
  passkeyRegisterBegin: (...args: unknown[]) => passkeyRegisterBeginMock(...args),
  passkeyRegisterComplete: vi.fn(),
}));

import { PasskeyManager } from '../src/components/PasskeyManager.js';

describe('passkey-errors helpers', () => {
  afterEach(() => {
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
    expect(checkBrowserWebAuthnSupport()).toBe('login.passkey_https_required');

    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('PublicKeyCredential', undefined);
    expect(checkBrowserWebAuthnSupport()).toBe('login.passkey_unsupported');

    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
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
  });

  afterEach(() => {
    cleanup();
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
});
