/** @vitest-environment jsdom */
import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_STOP_ORIGIN,
} from '../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_ACTOR_SOURCE } from '../../shared/remote-desktop-access.js';
import { RemoteDesktopGuestAccess } from '../src/components/RemoteDesktopGuestAccess.js';
import {
  REMOTE_DESKTOP_INVITE_HISTORY_STATE_KEY,
  REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY,
  generateRemoteDesktopBrowserKeyPair,
} from '../src/remote-desktop-access-crypto.js';
import type { RemoteDesktopAccessApi, RemoteDesktopGuestReady, RemoteDesktopGuestSessionStarter } from '../src/api/remote-desktop-access.js';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: Record<string, unknown>) => values ? `${key}:${Object.values(values).join(':')}` : key }) }));

async function ready(): Promise<RemoteDesktopGuestReady> {
  return {
    status: 'ready', hostId: 'host-1', serverId: 'server-internal-1', bootstrapTicket: 'A'.repeat(43), expiresAt: Date.now() + 60_000,
    mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW, source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
    browserKey: await generateRemoteDesktopBrowserKeyPair(),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  localStorage.clear();
  sessionStorage.clear();
});
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });

describe('RemoteDesktopGuestAccess', () => {
  it('always exposes an escape back to the normal IM.codes entry', () => {
    const onExit = vi.fn();
    render(<RemoteDesktopGuestAccess onExit={onExit} />);

    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.back_to_imcodes' }));
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('moves a resolved scrubbed invite into attended waiting without rendering serverId or desktop controls', async () => {
    const stop = vi.fn();
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop })) };
    const result = render(<RemoteDesktopGuestAccess bootstrap={Promise.resolve({ status: 'invite', token: 'A'.repeat(43) })} api={{
      resolveInvite: vi.fn(async () => ready()),
    } as unknown as RemoteDesktopAccessApi} sessionStarter={starter} />);
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
    expect(starter.start).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'server-internal-1', hostId: 'host-1', mode: 'view', source: 'attended_link',
      bootstrapProof: expect.any(Object),
    }), expect.any(Function));
    expect(document.body.textContent).not.toContain('server-internal-1');
    expect(document.body.textContent).not.toContain('remote_desktop.workspace_wall');
    expect(document.body.textContent).not.toContain('settings');
    result.unmount();
    expect(stop).toHaveBeenCalledWith(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_UNMOUNT);
  });

  it('uses generic unavailable/cooldown states and clears password input after proof', async () => {
    const provePassword = vi.fn(async () => ({ status: 'rate_limited' as const }));
    render(<RemoteDesktopGuestAccess api={{ provePassword } as unknown as RemoteDesktopAccessApi} />);
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    const password = screen.getByLabelText(/password/) as HTMLInputElement;
    fireEvent.input(password, { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await waitFor(() => expect(provePassword).toHaveBeenCalledWith(expect.objectContaining({ publicNodeId: 5123456789, password: 'secret-password' })));
    expect(await screen.findByText(/cooldown/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('secret-password');
  });

  it('retries a scrubbed invitation with the same decrypted bearer and browser key', async () => {
    const calls: Array<Parameters<RemoteDesktopAccessApi['resolveInvite']>[0]> = [];
    const resolveInvite = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['resolveInvite']>[0]) => {
      calls.push(input);
      if (calls.length === 1) return { status: 'unavailable' as const };
      return {
        ...await ready(),
        browserKey: input.browserKey,
      };
    });
    const starter: RemoteDesktopGuestSessionStarter = {
      start: vi.fn(async () => ({ stop: vi.fn() })),
    };
    render(<RemoteDesktopGuestAccess
      bootstrap={Promise.resolve({ status: 'invite', token: 'B'.repeat(43) })}
      api={{ resolveInvite } as unknown as RemoteDesktopAccessApi}
      sessionStarter={starter}
    />);

    expect(await screen.findByText(/state_invite_unavailable/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /try_again/ }));
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
    expect(resolveInvite).toHaveBeenCalledTimes(2);
    expect(calls[0].token).toBe('B'.repeat(43));
    expect(calls[1].token).toBe(calls[0].token);
    expect(calls[1].browserKey).toBe(calls[0].browserKey);
    expect(calls[0].browserKey.privateKey.extractable).toBe(false);
  });

  it('gives authenticated invitation, password and offline failures distinct safe next steps', async () => {
    const invite = render(<RemoteDesktopGuestAccess
      bootstrap={Promise.resolve({ status: 'invite', token: 'C'.repeat(43) })}
      api={{ resolveInvite: vi.fn(async () => ({ status: 'invitation_expired' as const })) } as unknown as RemoteDesktopAccessApi}
    />);
    expect(await screen.findByText('remote_desktop.guest.state_invitation_expired')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/server-internal|host-internal/);
    invite.unmount();

    render(<RemoteDesktopGuestAccess api={{
      provePassword: vi.fn(async () => ({ status: 'password_invalid' as const })),
    } as unknown as RemoteDesktopAccessApi} />);
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    expect(await screen.findByText('remote_desktop.guest.state_password_invalid')).toBeTruthy();
    cleanup();

    render(<RemoteDesktopGuestAccess api={{
      provePassword: vi.fn(async () => ({ status: 'device_offline' as const })),
    } as unknown as RemoteDesktopAccessApi} />);
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
  });

  it('prompts anonymous invite users to sign in or register and resumes from the scrubbed same-origin history state', async () => {
    window.history.replaceState({}, '', '/#invite=hidden-before-bootstrap');
    const resolveInvite = vi.fn(async () => ({ status: 'auth_required' as const }));
    const first = render(<RemoteDesktopGuestAccess
      bootstrap={Promise.resolve({ status: 'invite', token: 'D'.repeat(43) })}
      api={{ resolveInvite } as unknown as RemoteDesktopAccessApi}
    />);

    expect(await screen.findByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'remote_desktop.guest.register' })).toBeTruthy();
    expect(window.location.pathname).toBe('/remote-desktop/access');
    expect(window.location.hash).toBe('');
    const tokenHash = (window.history.state as Record<string, unknown>)[REMOTE_DESKTOP_INVITE_HISTORY_STATE_KEY];
    expect(tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(window.history.state)).not.toContain('D'.repeat(43));

    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    expect(await screen.findByText('login.subtitle')).toBeTruthy();
    expect(screen.queryByText('login.github_signin')).toBeNull();
    first.unmount();

    const resumed = vi.fn(async () => ({ status: 'unavailable' as const }));
    render(<RemoteDesktopGuestAccess
      bootstrap={Promise.resolve({ status: 'resume', tokenHash: String(tokenHash) })}
      api={{ resolveInvite: resumed } as unknown as RemoteDesktopAccessApi}
    />);
    await waitFor(() => expect(resumed).toHaveBeenCalledOnce());
    expect(resumed.mock.calls[0]![0].token).toBe('D'.repeat(43));
  });

  it('preserves only the public ID across password login and never persists the password', async () => {
    window.history.replaceState({}, '', '/remote-desktop/access');
    const first = render(<RemoteDesktopGuestAccess api={{
      provePassword: vi.fn(async () => ({ status: 'auth_required' as const })),
    } as unknown as RemoteDesktopAccessApi} />);
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    expect(await screen.findByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
    expect((window.history.state as Record<string, unknown>)[REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY])
      .toBe('5123456789');
    expect(JSON.stringify(window.history.state)).not.toContain('secret-password');
    first.unmount();

    render(<RemoteDesktopGuestAccess api={{
      provePassword: vi.fn(async () => ({ status: 'password_invalid' as const })),
    } as unknown as RemoteDesktopAccessApi} />);
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5123456789');
    expect((screen.getByLabelText(/password/) as HTMLInputElement).value).toBe('');
  });

  it('offers save only after a node-password proof and sends the short-lived proof binding', async () => {
    const browserKey = await generateRemoteDesktopBrowserKeyPair();
    const provePassword = vi.fn(async () => ({
      status: 'ready' as const,
      hostId: 'host-1',
      serverId: 'server-1',
      bootstrapTicket: 'B'.repeat(43),
      expiresAt: Date.now() + 30_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
      browserKey,
    }));
    const saveDevice = vi.fn(async () => ({ id: 'saved-1', publicNodeId: '5123456789', displayName: '5123456789', savedAt: Date.now() }));
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };
    render(<RemoteDesktopGuestAccess api={{ provePassword, saveDevice } as unknown as RemoteDesktopAccessApi} sessionStarter={starter} />);
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    const save = await screen.findByRole('button', { name: 'remote_desktop.guest.save_device' });
    expect(document.body.textContent).not.toContain('server-1');
    expect(document.body.textContent).not.toContain('host-1');
    expect(document.body.innerHTML).not.toContain('B'.repeat(43));
    expect(document.body.innerHTML).not.toContain(browserKey.thumbprint);
    fireEvent.click(save);
    await waitFor(() => expect(saveDevice).toHaveBeenCalledWith({
      publicNodeId: '5123456789',
      bootstrapTicket: 'B'.repeat(43),
      browserKeyThumbprint: browserKey.thumbprint,
    }));
    expect(screen.queryByRole('button', { name: 'remote_desktop.guest.save_device' })).toBeNull();
  });

  it('supports embedded in-app overlay mode without mutating URL/history and supports authMode round-trips', async () => {
    window.history.replaceState({ keep: true }, '', '/?foo=1');
    const onExit = vi.fn();
    const inviteView = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        zIndex={20000}
        bootstrap={Promise.resolve({ status: 'invite', token: 'E'.repeat(43) })}
        api={{
          resolveInvite: vi.fn(async () => ({ status: 'auth_required' as const })),
        } as unknown as RemoteDesktopAccessApi}
        onExit={onExit}
      />,
    );

    const overlay = inviteView.container.querySelector('.remote-desktop-guest-overlay') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.style.zIndex).toBe('20000');

    expect(await screen.findByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('?foo=1');
    expect(window.history.state).toEqual({ keep: true });

    // Enter login authMode and navigate back to guest card cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    expect(await screen.findByText('login.subtitle')).toBeTruthy();
    expect(inviteView.container.querySelector('.remote-desktop-guest-overlay')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /back_to_invitation/ }));
    expect(await screen.findByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.back_to_imcodes' }));
    expect(onExit).toHaveBeenCalledOnce();
    inviteView.unmount();

    // Password (Connect by ID) flow in embedded mode keeps prefilled publicNodeId and returns to idle on try_again.
    const provePassword = vi.fn(async () => ({ status: 'auth_required' as const }));
    render(
      <RemoteDesktopGuestAccess
        standalone={false}
        initialPublicNodeId="5987654321"
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
        onExit={onExit}
      />,
    );
    const idInput = screen.getByLabelText(/public_id/) as HTMLInputElement;
    expect(idInput.value).toBe('5987654321');
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    expect(await screen.findByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
    expect(window.location.pathname).toBe('/');
    expect(window.history.state).toEqual({ keep: true });

    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
    expect(window.location.pathname).toBe('/');
  });

  it('ignores non-matching initialPublicNodeId and host URL search in embedded mode', () => {
    window.history.replaceState({ [REMOTE_DESKTOP_PUBLIC_ID_HISTORY_STATE_KEY]: '5111111111' }, '', '/?publicId=5222222222');
    render(<RemoteDesktopGuestAccess standalone={false} initialPublicNodeId="invalid" />);
    const idInput = screen.getByLabelText(/public_id/) as HTMLInputElement;
    expect(idInput.value).toBe('');
    expect(window.location.pathname).toBe('/');
  });

  it('completes real LoginPage auth in embedded mode without reload/navigation, preserves overlay and publicNodeId, and forwards native serverUrl/onLoginSuccess', async () => {
    window.history.replaceState({ keep: true }, '', '/?server=s1');
    const reload = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      reload,
      assign: vi.fn(),
      replace: vi.fn(),
      href: window.location.href,
    } as Partial<Location>);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return new Response(JSON.stringify({ ok: true, apiKey: 'native-key-1', userId: 'user-42', keyId: 'kid-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onWebLogin = vi.fn();
    const provePassword = vi.fn(async () => ({ status: 'auth_required' as const }));
    const view = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        initialPublicNodeId="5987654321"
        serverUrl="https://app.im.codes"
        onWebLogin={onWebLogin}
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
        onExit={vi.fn()}
      />,
    );

    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await screen.findByText('remote_desktop.guest.state_auth_required');

    // Web login inside embedded overlay completes without window.location.reload()
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => expect(onWebLogin).toHaveBeenCalledTimes(1));
    expect(reload).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');
    expect(window.location.search).toBe('?server=s1');
    expect(window.history.state).toEqual({ keep: true });
    expect(view.container.querySelector('.remote-desktop-guest-overlay')).toBeTruthy();
    expect((await screen.findByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
    view.unmount();

    // Native embedded login forwards serverUrl and invokes onLoginSuccess(userId, serverUrl)
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const onLoginSuccess = vi.fn();
    const nativeView = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        initialPublicNodeId="5987654321"
        serverUrl="https://custom.im.codes"
        onLoginSuccess={onLoginSuccess}
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
        onExit={vi.fn()}
      />,
    );
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await screen.findByText('remote_desktop.guest.state_auth_required');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));

    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledWith('user-42', 'https://custom.im.codes', undefined));
    expect(reload).not.toHaveBeenCalled();
    expect((await screen.findByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
    nativeView.unmount();

    // Standalone /remote-desktop/access retains its reload-on-login behavior
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    const standaloneView = render(
      <RemoteDesktopGuestAccess
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await screen.findByText('remote_desktop.guest.state_auth_required');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    standaloneView.unmount();
  });

  it('stops a deferred sessionStarter.start handle on unmount, retry re-entry, and stops resolved handle exactly once', async () => {
    const browserKey = await generateRemoteDesktopBrowserKeyPair();
    const readyResponse = {
      status: 'ready' as const,
      hostId: 'host-1',
      serverId: 'server-1',
      bootstrapTicket: 'C'.repeat(43),
      expiresAt: Date.now() + 30_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
      browserKey,
    };

    // 1. Unmount while sessionStarter.start is still pending -> late resolve must stop with GUEST_UNMOUNT
    let resolveDeferredStart!: (handle: { stop(origin: typeof REMOTE_DESKTOP_STOP_ORIGIN[keyof typeof REMOTE_DESKTOP_STOP_ORIGIN]): void }) => void;
    const deferredStop = vi.fn();
    const deferredStarter: RemoteDesktopGuestSessionStarter = {
      start: vi.fn(() => new Promise((resolve) => { resolveDeferredStart = resolve; })),
    };
    let onExitCalled = false;
    const deferredView = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        initialPublicNodeId="5123456789"
        api={{ provePassword: vi.fn(async () => readyResponse) } as unknown as RemoteDesktopAccessApi}
        sessionStarter={deferredStarter}
        onExit={() => {
          onExitCalled = true;
          deferredView.unmount();
        }}
      />,
    );
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await waitFor(() => expect(deferredStarter.start).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.back_to_imcodes' }));
    expect(onExitCalled).toBe(true);
    resolveDeferredStart({ stop: deferredStop });
    await waitFor(() => expect(deferredStop).toHaveBeenCalledTimes(1));
    expect(deferredStop).toHaveBeenCalledWith(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_UNMOUNT);

    // 2. Retry while sessionStarter.start is pending -> stale resolve stops with GUEST_RETRY and ignores stale state/snapshots
    let resolveAttempt1!: (handle: { stop(origin: typeof REMOTE_DESKTOP_STOP_ORIGIN[keyof typeof REMOTE_DESKTOP_STOP_ORIGIN]): void }) => void;
    let onState1!: (next: 'waiting_for_consent' | 'timeout' | 'connected') => void;
    let onSnapshot1!: (snap: { stream: MediaStream | null }) => void;
    const stop1 = vi.fn();
    const stop2 = vi.fn();
    let callCount = 0;
    const retryStarter: RemoteDesktopGuestSessionStarter = {
      start: vi.fn((params, onState) => {
        callCount += 1;
        if (callCount === 1) {
          onState1 = onState;
          onSnapshot1 = params.onSnapshot;
          return new Promise((resolve) => { resolveAttempt1 = resolve; });
        }
        return Promise.resolve({ stop: stop2 });
      }),
    };
    const retryView = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        initialPublicNodeId="5123456789"
        api={{ provePassword: vi.fn(async () => readyResponse) } as unknown as RemoteDesktopAccessApi}
        sessionStarter={retryStarter}
        onExit={() => retryView.unmount()}
      />,
    );
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await waitFor(() => expect(retryStarter.start).toHaveBeenCalledTimes(1));

    // Allow try_again while attempt 1 is still pending start
    onState1('timeout');
    fireEvent.click(await screen.findByRole('button', { name: 'remote_desktop.guest.try_again' }));
    fireEvent.input(await screen.findByLabelText(/password/), { target: { value: 'secret-password-2' } });
    fireEvent.click(screen.getByRole('button', { name: /connect/ }));
    await waitFor(() => expect(retryStarter.start).toHaveBeenCalledTimes(2));

    resolveAttempt1({ stop: stop1 });
    await waitFor(() => expect(stop1).toHaveBeenCalledTimes(1));
    expect(stop1).toHaveBeenCalledWith(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_RETRY);
    onState1('waiting_for_consent');
    onSnapshot1({ stream: null });
    expect(stop2).not.toHaveBeenCalled();

    // 3. Normal unmount of the resolved active connection stops exactly once with GUEST_UNMOUNT
    retryView.unmount();
    expect(stop2).toHaveBeenCalledTimes(1);
    expect(stop2).toHaveBeenCalledWith(REMOTE_DESKTOP_STOP_ORIGIN.GUEST_UNMOUNT);
  });

  it('requests attended consent without password when password input is left blank', async () => {
    window.history.replaceState({}, '', '/remote-desktop/access');
    const attendedReady: RemoteDesktopGuestReady = {
      status: 'ready',
      hostId: 'host-direct-1',
      serverId: 'server-direct-1',
      bootstrapTicket: 'D'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      browserKey: await generateRemoteDesktopBrowserKeyPair(),
    };
    const requestAttendedAccess = vi.fn(async () => attendedReady);
    const provePassword = vi.fn();
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };
    render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, provePassword } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
      />,
    );

    const submit = screen.getByRole('button', { name: /connect_with_consent/ }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    expect(submit.disabled).toBe(false);

    // Non-empty short password (< 12 bytes) disables submit; clearing re-enables passwordless consent connect
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'short' } });
    expect((screen.getByRole('button', { name: 'remote_desktop.guest.connect' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: '' } });

    fireEvent.click(screen.getByRole('button', { name: /connect_with_consent/ }));
    await waitFor(() => expect(requestAttendedAccess).toHaveBeenCalledWith(expect.objectContaining({
      publicNodeId: 5123456789,
      browserKey: expect.objectContaining({ thumbprint: expect.any(String) }),
    })));
    expect(provePassword).not.toHaveBeenCalled();
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
    expect(starter.start).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'server-direct-1',
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    }), expect.any(Function));
  });

  it('retains ephemeral per-publicNodeId browserKey across flash reload and clears it on explicit exit', async () => {
    const thumbprints: string[] = [];
    const provePassword = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['provePassword']>[0]) => {
      thumbprints.push(input.browserKey.thumbprint);
      return {
        status: 'ready' as const,
        hostId: 'host-once-1',
        serverId: 'server-once-1',
        bootstrapTicket: 'E'.repeat(43),
        expiresAt: Date.now() + 60_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
        browserKey: input.browserKey,
      };
    });
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };

    const firstMount = render(
      <RemoteDesktopGuestAccess
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        accountUserId="user-flash-1"
        onExit={vi.fn()}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'once-password-12bytes' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await waitFor(() => expect(thumbprints).toHaveLength(1));

    // Simulate flash reload / re-mount in same browser tab (sessionStorage kept)
    firstMount.unmount();
    const secondMount = render(
      <RemoteDesktopGuestAccess
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        accountUserId="user-flash-1"
        onExit={vi.fn()}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'once-password-12bytes' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await waitFor(() => expect(thumbprints).toHaveLength(2));
    expect(thumbprints[1]).toBe(thumbprints[0]);

    // Explicit exit clears the session binding so a later join mints a fresh key
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.back_to_imcodes' }));
    secondMount.unmount();

    render(
      <RemoteDesktopGuestAccess
        api={{ provePassword } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        accountUserId="user-flash-1"
        onExit={vi.fn()}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'once-password-12bytes' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await waitFor(() => expect(thumbprints).toHaveLength(3));
    expect(thumbprints[2]).not.toBe(thumbprints[0]);
  });

  it('scopes tab-session browserKey by active account and server URL across same-tab account switches', async () => {
    const thumbprints: string[] = [];
    let currentUserId = 'user-alpha';
    const resolveAccountScope = vi.fn(async () => ({ userId: currentUserId, serverUrl: 'https://app.imcodes.cn' }));
    const requestAttendedAccess = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['requestAttendedAccess']>[0]) => {
      thumbprints.push(input.browserKey.thumbprint);
      return {
        status: 'ready' as const,
        hostId: 'host-direct-acct',
        serverId: 'server-direct-acct',
        bootstrapTicket: 'F'.repeat(43),
        expiresAt: Date.now() + 60_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
        browserKey: input.browserKey,
      };
    });
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };

    // Account A connects once, then reloads the same tab under the same account -> key reused
    const mountA1 = render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, resolveAccountScope } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        serverUrl="https://app.imcodes.cn"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(thumbprints).toHaveLength(1));
    mountA1.unmount();

    const mountA2 = render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, resolveAccountScope } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        serverUrl="https://app.imcodes.cn"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(thumbprints).toHaveLength(2));
    expect(thumbprints[1]).toBe(thumbprints[0]);
    mountA2.unmount();

    // Switching to User B on the same tab (same sessionStorage nonce!) & same node -> distinct key!
    currentUserId = 'user-beta';
    const mountB = render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, resolveAccountScope } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        serverUrl="https://app.imcodes.cn"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(thumbprints).toHaveLength(3));
    expect(thumbprints[2]).not.toBe(thumbprints[0]);
    mountB.unmount();

    // Same User A on a different server URL -> distinct key!
    currentUserId = 'user-alpha';
    render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, resolveAccountScope } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        serverUrl="https://app.im.codes"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(thumbprints).toHaveLength(4));
    expect(thumbprints[3]).not.toBe(thumbprints[0]);
    expect(thumbprints[3]).not.toBe(thumbprints[2]);
  });

  it('never persists or reuses keys across same-tab accounts when identity lookup transiently fails', async () => {
    const thumbprints: string[] = [];
    let attempt = 0;
    // Simulate transient fetchMe failure (null / rejection) for two consecutive authenticated
    // connection requests from different accounts sharing the same tab & sessionStorage nonce.
    const resolveAccountScope = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('503 temporary me failure');
      return { userId: null, serverUrl: 'https://app.imcodes.cn' };
    });
    const requestAttendedAccess = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['requestAttendedAccess']>[0]) => {
      thumbprints.push(input.browserKey.thumbprint);
      return {
        status: 'ready' as const,
        hostId: 'host-direct-fallback',
        serverId: 'server-direct-fallback',
        bootstrapTicket: 'G'.repeat(43),
        expiresAt: Date.now() + 60_000,
        mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
        browserKey: input.browserKey,
      };
    });
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };

    // Account A hits transient identity lookup failure while attended-request succeeds on cookie
    const mountA = render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, resolveAccountScope } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        serverUrl="https://app.imcodes.cn"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(thumbprints).toHaveLength(1));
    mountA.unmount();

    // Account B in same tab also encounters transient identity lookup failure -> MUST NOT share Account A's key
    render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess, resolveAccountScope } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        serverUrl="https://app.imcodes.cn"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(thumbprints).toHaveLength(2));
    expect(thumbprints[1]).not.toBe(thumbprints[0]);
    expect(Object.keys(sessionStorage).some((k) => k.startsWith('imcodes-rd-session-key:'))).toBe(false);
  });

  it('accepts 1-4 leading canonical 10-digit IDs (e.g. 4668926325), hides boundary footer, and renders inline validation hints', async () => {
    const provePassword = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['provePassword']>[0]) => ({
      status: 'ready' as const,
      hostId: 'host-466',
      serverId: 'srv-466',
      bootstrapTicket: 'F'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
      browserKey: input.browserKey,
    }));
    const requestAttendedAccess = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['requestAttendedAccess']>[0]) => ({
      status: 'ready' as const,
      hostId: 'host-466',
      serverId: 'srv-466',
      bootstrapTicket: 'G'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      browserKey: input.browserKey,
    }));
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };

    const view = render(
      <RemoteDesktopGuestAccess
        api={{ provePassword, requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
        accountUserId="user-466"
      />,
    );

    expect(view.container.querySelector('.remote-desktop-guest-boundary')).toBeNull();
    expect(screen.queryByText('remote_desktop.guest.boundary')).toBeNull();
    expect(screen.queryByText('remote_desktop.guest.public_id_invalid_hint')).toBeNull();
    expect(screen.queryByText('remote_desktop.guest.password_too_short_hint')).toBeNull();

    // Non-digits, mixed characters, and >10 digits are NOT stripped or truncated;
    // submit stays disabled, hint renders, and direct form submit fires zero calls.
    const idInput = screen.getByLabelText(/public_id/) as HTMLInputElement;
    const form = idInput.closest('form')!;
    for (const badId of ['46689263251', '4668a926325', 'abc', '0123456789', '46689']) {
      fireEvent.input(idInput, { target: { value: badId } });
      expect(idInput.value).toBe(badId);
      expect(screen.getByText('remote_desktop.guest.public_id_invalid_hint')).toBeTruthy();
      expect((screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.submit(form);
    }
    expect(requestAttendedAccess).not.toHaveBeenCalled();
    expect(provePassword).not.toHaveBeenCalled();

    // 1-4 leading 10-digit ID clears ID hint and enables submit
    fireEvent.input(idInput, { target: { value: '4668926325' } });
    expect(screen.queryByText('remote_desktop.guest.public_id_invalid_hint')).toBeNull();
    expect((screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }) as HTMLButtonElement).disabled).toBe(false);

    // Non-empty short password (< 8 bytes) shows short password hint and disables submit
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'seven77' } });
    expect(screen.getByText('remote_desktop.guest.password_too_short_hint')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'remote_desktop.guest.connect' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(form);
    expect(provePassword).not.toHaveBeenCalled();

    // Overlong UTF-8 password (> 256 legacy verification max bytes) shows long password hint and disables submit
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: '密'.repeat(90) } });
    expect(screen.getByText('remote_desktop.guest.password_too_long_hint')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'remote_desktop.guest.connect' }) as HTMLButtonElement).disabled).toBe(true);

    // Legacy 33-256 byte password remains verifiable in guest form
    const legacy33 = 'LegacyStrong33BytesPassword123456';
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: legacy33 } });
    expect(screen.queryByText('remote_desktop.guest.password_too_short_hint')).toBeNull();
    expect(screen.queryByText('remote_desktop.guest.password_too_long_hint')).toBeNull();
    expect((screen.getByRole('button', { name: 'remote_desktop.guest.connect' }) as HTMLButtonElement).disabled).toBe(false);

    // Valid >= 8-byte password (8..32 bytes) submits with numeric 4668926325
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'eight888' } });
    expect(screen.queryByText('remote_desktop.guest.password_too_short_hint')).toBeNull();
    expect(screen.queryByText('remote_desktop.guest.password_too_long_hint')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await waitFor(() => expect(provePassword).toHaveBeenCalledWith(expect.objectContaining({
      publicNodeId: 4668926325,
      password: 'eight888',
    })));
  });

  it('shows state_failed instead of state_cancelled when sessionStarter.start rejects before cancellation, and preserves explicit cancelled state', async () => {
    const requestAttendedAccess = vi.fn(async (input: Parameters<RemoteDesktopAccessApi['requestAttendedAccess']>[0]) => ({
      status: 'ready' as const,
      hostId: 'host-fail-1',
      serverId: 'srv-fail-1',
      bootstrapTicket: 'H'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      browserKey: input.browserKey,
    }));
    const failingStarter: RemoteDesktopGuestSessionStarter = {
      start: vi.fn(async () => {
        throw new Error('remote_desktop_bootstrap_failed');
      }),
    };
    const first = render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={failingStarter}
        accountUserId="user-fail"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(screen.getByText('remote_desktop.guest.state_failed')).toBeTruthy());
    expect(screen.queryByText('remote_desktop.guest.state_cancelled')).toBeNull();
    expect(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' })).toBeTruthy();
    first.unmount();

    const cancelledStarter: RemoteDesktopGuestSessionStarter = {
      start: vi.fn(async (_input, onState) => {
        onState('cancelled');
        throw new Error('consent_cancelled');
      }),
    };
    render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={cancelledStarter}
        accountUserId="user-fail"
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(screen.getByText('remote_desktop.guest.state_cancelled')).toBeTruthy());
    expect(screen.queryByText('remote_desktop.guest.state_failed')).toBeNull();
  });

  it('saves, renames, fills, and removes local bookmarks for consent-only public IDs and isolates accounts', async () => {
    const first = render(<RemoteDesktopGuestAccess accountUserId="user-a" serverUrl="https://srv.example" />);
    const idInput = screen.getByLabelText(/public_id/) as HTMLInputElement;
    const aliasInput = screen.getByLabelText(/alias_label/) as HTMLInputElement;

    fireEvent.input(idInput, { target: { value: '4668926325' } });
    fireEvent.input(aliasInput, { target: { value: '<img src=x onerror=alert(1)> Mini' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));

    expect(await screen.findByText('remote_desktop.guest.bookmark_saved')).toBeTruthy();
    const savedSection = screen.getByLabelText('remote_desktop.guest.saved_devices_title');
    // Rendered safely as plain text (no injected <img>).
    expect(savedSection.querySelector('img')).toBeNull();
    expect(savedSection.textContent).toContain('<img src=x onerror=alert(1)> Mini');
    expect(savedSection.textContent).toContain('4668926325');

    // Rename inline.
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename' }));
    const renameInput = screen.getByLabelText('remote_desktop.guest.rename_placeholder') as HTMLInputElement;
    fireEvent.input(renameInput, { target: { value: 'Mac Mini Office' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename_save' }));
    expect(await screen.findByText('Mac Mini Office')).toBeTruthy();

    // Fill ID from saved entry.
    fireEvent.input(idInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Mac Mini Office/ }));
    expect(idInput.value).toBe('4668926325');

    // Switching accounts hides user-a bookmarks.
    first.unmount();
    const second = render(<RemoteDesktopGuestAccess accountUserId="user-b" serverUrl="https://srv.example" />);
    expect(screen.queryByLabelText('remote_desktop.guest.saved_devices_title')).toBeNull();
    second.unmount();

    // Returning to user-a still shows it, and remove deletes it.
    render(<RemoteDesktopGuestAccess accountUserId="user-a" serverUrl="https://srv.example" />);
    expect(screen.getByText('Mac Mini Office')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'common.remove' }));
    expect(screen.queryByLabelText('remote_desktop.guest.saved_devices_title')).toBeNull();
  });

  it('records non-secret connection history, allows filling/saving/clearing, and never persists invite tokens or passwords', async () => {
    const requestAttendedAccess = vi.fn(async () => ({
      status: 'ready' as const,
      hostId: 'host-1',
      serverId: 'srv-1',
      bootstrapTicket: 'T'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      browserKey: await generateRemoteDesktopBrowserKeyPair(),
    }));
    const starter: RemoteDesktopGuestSessionStarter = {
      start: vi.fn(async (_input, onState) => {
        onState('denied');
        return { stop: vi.fn() };
      }),
    };
    const { unmount } = render(
      <RemoteDesktopGuestAccess
        accountUserId="user-h"
        serverUrl="https://srv.example"
        api={{ requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText('remote_desktop.guest.state_denied')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));

    const historySection = await screen.findByLabelText('remote_desktop.guest.history_title');
    expect(historySection.textContent).toContain('4668926325');
    expect(historySection.textContent).toContain('remote_desktop.guest.history_outcome_denied');

    // Save from history moves it into saved bookmarks.
    fireEvent.click(historySection.querySelector('.remote-desktop-guest-item-actions button') as HTMLButtonElement);
    expect(screen.getByLabelText('remote_desktop.guest.saved_devices_title').textContent).toContain('4668926325');

    // Clear history empties history list.
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.history_clear' }));
    expect(screen.queryByLabelText('remote_desktop.guest.history_title')).toBeNull();
    unmount();

    // Invite connections must never persist raw invite tokens into localStorage history.
    const inviteToken = 'Z'.repeat(43);
    render(
      <RemoteDesktopGuestAccess
        accountUserId="user-h"
        serverUrl="https://srv.example"
        bootstrap={Promise.resolve({ status: 'invite', token: inviteToken })}
        api={{ resolveInvite: vi.fn(async () => ready()) } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
    expect(JSON.stringify(Object.fromEntries(Object.entries(localStorage)))).not.toContain(inviteToken);
  });

  it('merges server saved devices with inline rename and passes optional customName when saving after password proof', async () => {
    const browserKey = await generateRemoteDesktopBrowserKeyPair();
    const provePassword = vi.fn(async () => ({
      status: 'ready' as const,
      hostId: 'host-pw',
      serverId: 'srv-pw',
      bootstrapTicket: 'B'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
      browserKey,
    }));
    const listSavedDevices = vi.fn(async () => [
      { id: 'saved-9', publicNodeId: '5123456789', displayName: '5123456789', customName: null, savedAt: 1000 },
    ]);
    const renameSavedDevice = vi.fn(async (id: string, customName: string | null) => ({
      id,
      publicNodeId: '5123456789',
      displayName: customName ?? '5123456789',
      customName,
      savedAt: 1000,
    }));
    const saveDevice = vi.fn(async (input: { customName?: string | null }) => ({
      id: 'saved-9',
      publicNodeId: '5123456789',
      displayName: input.customName ?? '5123456789',
      customName: input.customName ?? null,
      savedAt: 1000,
    }));
    render(
      <RemoteDesktopGuestAccess
        accountUserId="user-s"
        serverUrl="https://srv.example"
        api={{ listSavedDevices, renameSavedDevice, saveDevice, provePassword } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );

    expect(await screen.findByText('remote_desktop.guest.saved_source_verified')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename' }));
    fireEvent.input(screen.getByLabelText('remote_desktop.guest.rename_placeholder'), { target: { value: 'Lab Server' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename_save' }));
    await waitFor(() => expect(renameSavedDevice).toHaveBeenCalledWith('saved-9', 'Lab Server'));
    expect(await screen.findByText('Lab Server')).toBeTruthy();

    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    const nameInput = await screen.findByLabelText('remote_desktop.guest.save_name_placeholder');
    fireEvent.input(nameInput, { target: { value: 'Renamed On Save' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.save_device' }));
    await waitFor(() => expect(saveDevice).toHaveBeenCalledWith({
      publicNodeId: '5123456789',
      bootstrapTicket: 'B'.repeat(43),
      browserKeyThumbprint: browserKey.thumbprint,
      customName: 'Renamed On Save',
    }));
  });

  it('continues connecting when localStorage is unavailable', async () => {
    vi.stubGlobal('localStorage', {
      getItem() { throw new Error('disabled'); },
      setItem() { throw new Error('disabled'); },
      removeItem() { throw new Error('disabled'); },
    });
    const requestAttendedAccess = vi.fn(async () => ({
      status: 'ready' as const,
      hostId: 'host-1',
      serverId: 'srv-1',
      bootstrapTicket: 'T'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.VIEW,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      browserKey: await generateRemoteDesktopBrowserKeyPair(),
    }));
    render(
      <RemoteDesktopGuestAccess
        api={{ requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
  });

  it('resolves cookie-authenticated account scope on standalone mount, unifies bookmark/history buckets, and stays usable anonymously', async () => {
    let activeUser: string | null = 'user-a';
    const resolveAccountScope = vi.fn(async () => ({ userId: activeUser, serverUrl: 'https://srv.example' }));
    const listSavedDevices = vi.fn(async () => (
      activeUser === 'user-a'
        ? [{ id: 'saved-a', publicNodeId: '5123456789', displayName: 'Alpha-Office', customName: 'Alpha-Office', savedAt: 1000 }]
        : []
    ));
    const requestAttendedAccess = vi.fn(async () => ({ status: 'device_offline' as const }));

    // Standalone entry passes NO accountUserId prop.
    const viewA = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{ resolveAccountScope, listSavedDevices, requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );

    expect(await screen.findByText('Alpha-Office')).toBeTruthy();
    expect(listSavedDevices).toHaveBeenCalledTimes(1);

    // Manual bookmark save writes into :user-a (NOT :anon).
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Alpha-Local' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    expect(await screen.findByText('remote_desktop.guest.bookmark_saved')).toBeTruthy();

    const keysAfterBookmark = Object.keys(localStorage);
    expect(keysAfterBookmark.some((k) => k.startsWith('imcodes_rd_saved_bookmarks_v1:') && k.endsWith(':user-a'))).toBe(true);
    expect(keysAfterBookmark.some((k) => k.startsWith('imcodes_rd_saved_bookmarks_v1:') && k.endsWith(':anon'))).toBe(false);

    // Submitting and receiving device_offline records history into :user-a, visible on retry.
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    const historyKeys = Object.keys(localStorage).filter((k) => k.startsWith('imcodes_rd_connect_history_v1:'));
    expect(historyKeys.length).toBe(1);
    expect(historyKeys[0]).toMatch(/:user-a$/);

    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));
    const historySection = await screen.findByLabelText('remote_desktop.guest.history_title');
    expect(historySection.textContent).toContain('4668926325');
    viewA.unmount();

    // Reopening standalone as user-b hides user-a's saved devices and bookmarks.
    activeUser = 'user-b';
    const viewB = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{ resolveAccountScope, listSavedDevices, requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );
    await waitFor(() => expect(listSavedDevices).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect(screen.queryByText('Alpha-Local')).toBeNull();
    viewB.unmount();

    // Fast bookmark save(s) before mount resolveAccountScope settles share ONE in-flight probe,
    // write one deduplicated entry to resolved :user-a (0 in :anon), and keep bookmark_saved notice.
    localStorage.clear();
    let resolveDelayed!: (value: { userId: string | null; serverUrl: string | null }) => void;
    const delayedScope = vi.fn(() => new Promise<{ userId: string | null; serverUrl: string | null }>((resolve) => {
      resolveDelayed = resolve;
    }));
    const listSavedFast = vi.fn(async () => []);
    const viewFast = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{ resolveAccountScope: delayedScope, listSavedDevices: listSavedFast } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '6123456789' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Fast-Save' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    expect(delayedScope).toHaveBeenCalledTimes(1);
    resolveDelayed({ userId: 'user-a', serverUrl: 'https://srv.example' });
    expect(await screen.findByText('Fast-Save')).toBeTruthy();
    expect(await screen.findByText('remote_desktop.guest.bookmark_saved')).toBeTruthy();
    expect(listSavedFast).toHaveBeenCalledTimes(1);
    const fastAnonKeys = Object.keys(localStorage).filter((k) => k.startsWith('imcodes_rd_saved_bookmarks_v1:') && k.endsWith(':anon'));
    expect(fastAnonKeys).toHaveLength(0);
    const fastAKey = `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-a`;
    const fastAEntries = JSON.parse(localStorage.getItem(fastAKey) ?? '[]') as Array<{ publicNodeId: string; name: string }>;
    expect(fastAEntries).toHaveLength(1);
    expect(fastAEntries[0]).toMatchObject({ publicNodeId: '6123456789', name: 'Fast-Save' });
    viewFast.unmount();

    // Truly anonymous or failed scope probe still connects cleanly without calling listSavedDevices.
    const listSavedAnon = vi.fn(async () => []);
    const requestAnon = vi.fn(async () => ({ status: 'device_offline' as const }));
    render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: vi.fn(async () => { throw new Error('401'); }),
          listSavedDevices: listSavedAnon,
          requestAttendedAccess: requestAnon,
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '7123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    expect(listSavedAnon).not.toHaveBeenCalled();
  });

  it('ignores stale mount scope resolution arriving after a newer forced probe and preserves connect attempts promoting scope', async () => {
    // (1) Stale mount probe resolving A AFTER newer forced submit probe resolves B must NOT leak Private-A into B.
    localStorage.setItem(
      `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-a`,
      JSON.stringify([{ publicNodeId: '4668926325', name: 'Private-A', savedAt: 1000, updatedAt: 1000 }]),
    );
    let resolveMountA!: (v: { userId: string | null; serverUrl: string | null }) => void;
    let resolveSubmitB!: (v: { userId: string | null; serverUrl: string | null }) => void;
    const staleRaceScope = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveMountA = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSubmitB = resolve; }));
    const staleRaceRequest = vi.fn(async () => ({ status: 'device_offline' as const }));
    const staleRaceList = vi.fn(async () => []);
    const raceView = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: staleRaceScope,
          listSavedDevices: staleRaceList,
          requestAttendedAccess: staleRaceRequest,
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(staleRaceScope).toHaveBeenCalledTimes(2));

    // Newer B resolves first, then older mount A resolves late.
    resolveSubmitB({ userId: 'user-b', serverUrl: 'https://srv.example' });
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    resolveMountA({ userId: 'user-a', serverUrl: 'https://srv.example' });
    await Promise.resolve();
    await Promise.resolve();
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));
    await waitFor(() => expect(staleRaceList).toHaveBeenCalled());
    expect(screen.queryByText('Private-A')).toBeNull();
    raceView.unmount();

    // (2) Mount returns { userId: null }; submit recovers user-a -> device_offline MUST NOT be cancelled.
    localStorage.clear();
    const recoverOfflineScope = vi.fn()
      .mockResolvedValueOnce({ userId: null, serverUrl: 'https://srv.example' })
      .mockResolvedValueOnce({ userId: 'user-a', serverUrl: 'https://srv.example' });
    const recoverOfflineRequest = vi.fn(async () => ({ status: 'device_offline' as const }));
    const recoverOfflineList = vi.fn(async () => []);
    const offlineView = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: recoverOfflineScope,
          listSavedDevices: recoverOfflineList,
          requestAttendedAccess: recoverOfflineRequest,
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect(recoverOfflineScope).toHaveBeenCalledTimes(1));
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '6123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    expect(recoverOfflineRequest).toHaveBeenCalledTimes(1);
    const offlineHistoryKey = `imcodes_rd_connect_history_v1:${encodeURIComponent('https://srv.example')}:user-a`;
    expect(localStorage.getItem(offlineHistoryKey)).toContain('6123456789');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));
    expect((await screen.findByLabelText('remote_desktop.guest.history_title')).textContent).toContain('6123456789');
    offlineView.unmount();

    // (3) Mount rejects transiently; submit recovers user-a and gets ready -> MUST enter waiting_for_consent and record :user-a history.
    localStorage.clear();
    const recoverReadyScope = vi.fn()
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce({ userId: 'user-a', serverUrl: 'https://srv.example' });
    const recoverReadyRequest = vi.fn(async () => ready());
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };
    render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: recoverReadyScope,
          listSavedDevices: vi.fn(async () => []),
          requestAttendedAccess: recoverReadyRequest,
        } as unknown as RemoteDesktopAccessApi}
        sessionStarter={starter}
      />,
    );
    await waitFor(() => expect(recoverReadyScope).toHaveBeenCalledTimes(1));
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '7123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
    expect(recoverReadyRequest).toHaveBeenCalledTimes(1);
    expect(starter.start).toHaveBeenCalledTimes(1);
    const readyHistoryKey = `imcodes_rd_connect_history_v1:${encodeURIComponent('https://srv.example')}:user-a`;
    expect(localStorage.getItem(readyHistoryKey)).toContain('7123456789');
  });

  it('cancels stale submit and clears A bookmark alias when submit discovers A->B or A->anon switch', async () => {
    const bookmarkKeyA = `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-a`;
    const bookmarkKeyB = `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-b`;
    localStorage.setItem(
      bookmarkKeyA,
      JSON.stringify([{ publicNodeId: '4668926325', name: 'Alpha-Office', savedAt: 1000, updatedAt: 1000 }]),
    );

    // (1) Attended consent submit discovers cookie switched A -> B.
    const scopeAB = vi.fn()
      .mockResolvedValueOnce({ userId: 'user-a', serverUrl: 'https://srv.example' })
      .mockResolvedValueOnce({ userId: 'user-b', serverUrl: 'https://srv.example' });
    const attendedAB = vi.fn(async () => ({ status: 'device_offline' as const }));
    const listAB = vi.fn(async () => []);
    const viewAB = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: scopeAB,
          listSavedDevices: listAB,
          requestAttendedAccess: attendedAB,
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Alpha-Office/ }));
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('Alpha-Office');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(scopeAB).toHaveBeenCalledTimes(2));
    const resetIdAB = await screen.findByLabelText(/public_id/) as HTMLInputElement;
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect(attendedAB).not.toHaveBeenCalled();
    expect(resetIdAB.value).toBe('');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
    expect(localStorage.getItem(bookmarkKeyB)).toBeNull();
    viewAB.unmount();

    // (2) Password proof submit discovers cookie switched A -> B (must not invoke provePassword or saveDevice with Alpha-Office).
    const scopePwAB = vi.fn()
      .mockResolvedValueOnce({ userId: 'user-a', serverUrl: 'https://srv.example' })
      .mockResolvedValueOnce({ userId: 'user-b', serverUrl: 'https://srv.example' });
    const provePwAB = vi.fn(async () => ({
      status: 'ready' as const,
      hostId: 'host-pw',
      serverId: 'srv-pw',
      bootstrapTicket: 'B'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
      browserKey: await generateRemoteDesktopBrowserKeyPair(),
    }));
    const savePwAB = vi.fn(async () => ({ id: 'saved-b', publicNodeId: '4668926325', displayName: '4668926325', customName: null, savedAt: 2000 }));
    const viewPwAB = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: scopePwAB,
          listSavedDevices: vi.fn(async () => []),
          provePassword: provePwAB,
          saveDevice: savePwAB,
        } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Alpha-Office/ }));
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await waitFor(() => expect(scopePwAB).toHaveBeenCalledTimes(2));
    const resetIdPwAB = await screen.findByLabelText(/public_id/) as HTMLInputElement;
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect(provePwAB).not.toHaveBeenCalled();
    expect(savePwAB).not.toHaveBeenCalled();
    expect(resetIdPwAB.value).toBe('');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/password/) as HTMLInputElement).value).toBe('');
    viewPwAB.unmount();

    // (3) Attended consent submit discovers logout A -> anon.
    const scopeAnon = vi.fn()
      .mockResolvedValueOnce({ userId: 'user-a', serverUrl: 'https://srv.example' })
      .mockResolvedValueOnce({ userId: null, serverUrl: 'https://srv.example' });
    const attendedAnon = vi.fn(async () => ({ status: 'device_offline' as const }));
    render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: scopeAnon,
          listSavedDevices: vi.fn(async () => []),
          requestAttendedAccess: attendedAnon,
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Alpha-Office/ }));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    await waitFor(() => expect(scopeAnon).toHaveBeenCalledTimes(2));
    const resetIdAnon = await screen.findByLabelText(/public_id/) as HTMLInputElement;
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect(attendedAnon).not.toHaveBeenCalled();
    expect(resetIdAnon.value).toBe('');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
  });

  it('completes a pending bookmark save followed immediately by connect on the same account without cross-account writes', async () => {
    const bookmarkKeyA = `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-a`;
    const bookmarkKeyB = `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-b`;

    // Order 1: mount/save probe1 resolves A, then forced connect probe2 resolves A.
    let resolve1!: (v: { userId: string | null; serverUrl: string | null }) => void;
    let resolve2!: (v: { userId: string | null; serverUrl: string | null }) => void;
    const scopeOrder1 = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolve1 = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolve2 = r; }));
    const view1 = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: scopeOrder1,
          listSavedDevices: vi.fn(async () => []),
          requestAttendedAccess: vi.fn(async () => ({ status: 'device_offline' as const })),
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Alpha-Office' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(scopeOrder1).toHaveBeenCalledTimes(2);
    resolve1({ userId: 'user-a', serverUrl: 'https://srv.example' });
    await Promise.resolve();
    resolve2({ userId: 'user-a', serverUrl: 'https://srv.example' });
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem(bookmarkKeyA)).toContain('Alpha-Office'));
    view1.unmount();

    // Order 2: forced connect probe2 resolves A FIRST, then probe1 resolves A.
    localStorage.clear();
    let resolve2First!: (v: { userId: string | null; serverUrl: string | null }) => void;
    let resolve1Second!: (v: { userId: string | null; serverUrl: string | null }) => void;
    const scopeOrder2 = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolve1Second = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolve2First = r; }));
    const view2 = render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: scopeOrder2,
          listSavedDevices: vi.fn(async () => []),
          requestAttendedAccess: vi.fn(async () => ({ status: 'device_offline' as const })),
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Alpha-Office' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    resolve2First({ userId: 'user-a', serverUrl: 'https://srv.example' });
    await Promise.resolve();
    resolve1Second({ userId: 'user-a', serverUrl: 'https://srv.example' });
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem(bookmarkKeyA)).toContain('Alpha-Office'));
    expect(Object.keys(localStorage).filter((k) => k.startsWith('imcodes_rd_saved_bookmarks_v1:') && k.endsWith(':anon'))).toHaveLength(0);
    view2.unmount();

    // Order 3: conflicting A vs B across probe1 and forced probe2 -> MUST NOT write Alpha-Office into B or A.
    localStorage.clear();
    let resolveConflictA!: (v: { userId: string | null; serverUrl: string | null }) => void;
    let resolveConflictB!: (v: { userId: string | null; serverUrl: string | null }) => void;
    const scopeConflict = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveConflictA = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveConflictB = r; }));
    render(
      <RemoteDesktopGuestAccess
        standalone
        api={{
          resolveAccountScope: scopeConflict,
          listSavedDevices: vi.fn(async () => []),
          requestAttendedAccess: vi.fn(async () => ({ status: 'device_offline' as const })),
        } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Alpha-Office' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    resolveConflictA({ userId: 'user-a', serverUrl: 'https://srv.example' });
    await Promise.resolve();
    resolveConflictB({ userId: 'user-b', serverUrl: 'https://srv.example' });
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    expect(localStorage.getItem(bookmarkKeyA)).toBeNull();
    expect(localStorage.getItem(bookmarkKeyB)).toBeNull();
  });

  it('isolates lists, form fields, and late async callbacks on in-place account/server switches while preserving auth_required target', async () => {
    let resolveListB!: (devices: Array<{ id: string; publicNodeId: string; displayName: string; customName: string | null; savedAt: number }>) => void;
    let resolveRenameA!: (device: { id: string; publicNodeId: string; displayName: string; customName: string | null; savedAt: number }) => void;
    let resolveRemoveA!: () => void;

    const listSavedDevices = vi.fn()
      .mockResolvedValueOnce([
        { id: 'saved-a', publicNodeId: '4668926325', displayName: 'Alpha-Office', customName: 'Alpha-Office', savedAt: 1000 },
      ])
      .mockImplementationOnce(() => new Promise((resolve) => { resolveListB = resolve; }))
      .mockResolvedValueOnce([]);
    const renameSavedDevice = vi.fn(() => new Promise<{ id: string; publicNodeId: string; displayName: string; customName: string | null; savedAt: number }>((resolve) => {
      resolveRenameA = resolve;
    }));
    const removeSavedDevice = vi.fn(() => new Promise<void>((resolve) => {
      resolveRemoveA = resolve;
    }));

    const api = { listSavedDevices, renameSavedDevice, removeSavedDevice } as unknown as RemoteDesktopAccessApi;
    const view = render(
      <RemoteDesktopGuestAccess accountUserId="user-a" serverUrl="https://srv-a.example" api={api} />,
    );
    expect(await screen.findByText('Alpha-Office')).toBeTruthy();

    // Fill A's device into the join form, then trigger a slow rename request for A.
    fireEvent.click(screen.getByRole('button', { name: /Alpha-Office/ }));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('4668926325');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('Alpha-Office');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename' }));
    fireEvent.input(screen.getByLabelText('remote_desktop.guest.rename_placeholder'), { target: { value: 'Alpha-Late-Rename' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename_save' }));
    expect(renameSavedDevice).toHaveBeenCalledTimes(1);

    // Switch account in-place to user-b while B's listSavedDevices is still pending.
    view.rerender(
      <RemoteDesktopGuestAccess accountUserId="user-b" serverUrl="https://srv-a.example" api={api} />,
    );
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');

    // Late rename from A resolves after switch -> MUST NOT appear in B's view.
    resolveRenameA({ id: 'saved-a', publicNodeId: '4668926325', displayName: 'Alpha-Late-Rename', customName: 'Alpha-Late-Rename', savedAt: 1000 });
    await Promise.resolve();
    resolveListB([{ id: 'saved-b', publicNodeId: '5123456789', displayName: 'Beta-Home', customName: 'Beta-Home', savedAt: 2000 }]);
    expect(await screen.findByText('Beta-Home')).toBeTruthy();
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect(screen.queryByText('Alpha-Late-Rename')).toBeNull();

    // Start slow remove on B and switch server in-place -> immediately clears B's data and discards late remove.
    fireEvent.click(screen.getByRole('button', { name: /Beta-Home/ }));
    fireEvent.click(screen.getByRole('button', { name: 'common.remove' }));
    view.rerender(
      <RemoteDesktopGuestAccess accountUserId="user-b" serverUrl="https://srv-b.example" api={api} />,
    );
    expect(screen.queryByText('Beta-Home')).toBeNull();
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
    resolveRemoveA();
    await waitFor(() => expect(listSavedDevices).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('Beta-Home')).toBeNull();
    view.unmount();

    // Preserve explicit publicNodeId when transitioning scope during auth_required login retry.
    const requestAuthRequired = vi.fn(async () => ({ status: 'auth_required' as const }));
    const authView = render(
      <RemoteDesktopGuestAccess
        accountUserId="user-a"
        serverUrl="https://srv-a.example"
        api={{ requestAttendedAccess: requestAuthRequired, listSavedDevices: vi.fn(async () => []) } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
    authView.rerender(
      <RemoteDesktopGuestAccess
        accountUserId="user-b"
        serverUrl="https://srv-a.example"
        api={{ requestAttendedAccess: requestAuthRequired, listSavedDevices: vi.fn(async () => []) } as unknown as RemoteDesktopAccessApi}
      />,
    );
    // Auth flow remains active (does not reset state to idle or lose target).
    expect(screen.getByText('remote_desktop.guest.state_auth_required')).toBeTruthy();
  });

  it('clears previous alias when clicking an unnamed history item or manually changing publicNodeId', async () => {
    const scope = { serverUrl: 'https://srv.example', userId: 'user-alias' };
    localStorage.setItem(
      `imcodes_rd_connect_history_v1:${encodeURIComponent('https://srv.example')}:user-alias`,
      JSON.stringify([
        { publicNodeId: '5123456789', mode: 'consent', lastOutcome: 'device_offline', connectedAt: 2000 },
      ]),
    );
    const requestAttendedAccess = vi.fn(async () => ({ status: 'device_offline' as const }));
    const { container } = render(
      <RemoteDesktopGuestAccess
        accountUserId={scope.userId}
        serverUrl={scope.serverUrl}
        api={{ requestAttendedAccess } as unknown as RemoteDesktopAccessApi}
      />,
    );

    const idInput = screen.getByLabelText(/public_id/) as HTMLInputElement;
    const aliasInput = screen.getByLabelText(/alias_label/) as HTMLInputElement;
    const saveFormBookmark = () => container.querySelector('.remote-desktop-guest-bookmark-btn') as HTMLButtonElement;

    // Save named device A.
    fireEvent.input(idInput, { target: { value: '4668926325' } });
    fireEvent.input(aliasInput, { target: { value: 'Alpha-Office' } });
    fireEvent.click(saveFormBookmark());
    expect(await screen.findByText('Alpha-Office')).toBeTruthy();

    // Fill A, then click unnamed history entry B -> alias MUST clear so B never inherits Alpha-Office.
    fireEvent.click(screen.getByRole('button', { name: /Alpha-Office/ }));
    expect(aliasInput.value).toBe('Alpha-Office');
    const historySection = screen.getByLabelText('remote_desktop.guest.history_title');
    fireEvent.click(historySection.querySelector('.remote-desktop-guest-item-main') as HTMLButtonElement);
    expect(idInput.value).toBe('5123456789');
    expect(aliasInput.value).toBe('');

    // Save B and connect B -> neither bookmark nor history contains Alpha-Office.
    fireEvent.click(saveFormBookmark());
    const savedRaw = localStorage.getItem(`imcodes_rd_saved_bookmarks_v1:${encodeURIComponent('https://srv.example')}:user-alias`) ?? '[]';
    const savedB = (JSON.parse(savedRaw) as Array<{ publicNodeId: string; name: string }>).find((item) => item.publicNodeId === '5123456789');
    expect(savedB?.name).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect_with_consent' }));
    expect(await screen.findByText('remote_desktop.guest.state_device_offline')).toBeTruthy();
    const historyRaw = localStorage.getItem(`imcodes_rd_connect_history_v1:${encodeURIComponent('https://srv.example')}:user-alias`) ?? '[]';
    const historyB = (JSON.parse(historyRaw) as Array<{ publicNodeId: string; name?: string }>).find((item) => item.publicNodeId === '5123456789');
    expect(historyB?.name).toBeUndefined();

    // Return to idle, fill A, manually edit publicNodeId -> alias clears; editing alias on same ID keeps it.
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));
    fireEvent.click(screen.getByRole('button', { name: /Alpha-Office/ }));
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('Alpha-Office');
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '6123456789' } });
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Custom C' } });
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('Custom C');
  });

  it('enforces saved device custom name limit by Unicode code points instead of UTF-16 maxLength', async () => {
    const emoji80 = '😀'.repeat(80);
    const emoji81 = '😀'.repeat(81);
    const browserKey = await generateRemoteDesktopBrowserKeyPair();
    const provePassword = vi.fn(async () => ({
      status: 'ready' as const,
      hostId: 'host-u',
      serverId: 'srv-u',
      bootstrapTicket: 'U'.repeat(43),
      expiresAt: Date.now() + 60_000,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      source: REMOTE_DESKTOP_ACTOR_SOURCE.NODE_PASSWORD,
      browserKey,
    }));
    const listSavedDevices = vi.fn(async () => [
      { id: 'saved-u', publicNodeId: '5123456789', displayName: '5123456789', customName: null, savedAt: 1000 },
    ]);
    const renameSavedDevice = vi.fn(async (id: string, customName: string | null) => ({
      id,
      publicNodeId: '5123456789',
      displayName: customName ?? '5123456789',
      customName,
      savedAt: 1000,
    }));
    render(
      <RemoteDesktopGuestAccess
        accountUserId="user-emoji"
        serverUrl="https://srv.example"
        api={{ listSavedDevices, renameSavedDevice, provePassword } as unknown as RemoteDesktopAccessApi}
        sessionStarter={{ start: vi.fn(async () => ({ stop: vi.fn() })) }}
      />,
    );

    const aliasInput = screen.getByLabelText(/alias_label/) as HTMLInputElement;
    expect(aliasInput.hasAttribute('maxlength')).toBe(false);
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '4668926325' } });
    fireEvent.input(aliasInput, { target: { value: emoji81 } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    expect(await screen.findByText(/bookmark_invalid_name/)).toBeTruthy();

    fireEvent.input(aliasInput, { target: { value: emoji80 } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.bookmark_save' }));
    expect(await screen.findByText('remote_desktop.guest.bookmark_saved')).toBeTruthy();
    expect(screen.getByText(emoji80)).toBeTruthy();

    // Inline rename input also has no UTF-16 maxLength, rejects 81 emoji, accepts 80 emoji.
    const savedSection = await screen.findByLabelText('remote_desktop.guest.saved_devices_title');
    const renameButtons = [...savedSection.querySelectorAll('button')].filter((b) => b.textContent === 'remote_desktop.guest.rename');
    fireEvent.click(renameButtons[renameButtons.length - 1]);
    const renameInput = screen.getByLabelText('remote_desktop.guest.rename_placeholder') as HTMLInputElement;
    expect(renameInput.hasAttribute('maxlength')).toBe(false);
    fireEvent.input(renameInput, { target: { value: emoji81 } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename_save' }));
    expect(await screen.findByText(/bookmark_invalid_name/)).toBeTruthy();
    expect(renameSavedDevice).not.toHaveBeenCalled();

    fireEvent.input(renameInput, { target: { value: emoji80 } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.rename_save' }));
    await waitFor(() => expect(renameSavedDevice).toHaveBeenCalledWith('saved-u', emoji80));

    // Post-connect save name input also has no UTF-16 maxLength.
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5123456789' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    const postSaveInput = await screen.findByLabelText('remote_desktop.guest.save_name_placeholder') as HTMLInputElement;
    expect(postSaveInput.hasAttribute('maxlength')).toBe(false);
  });

  it('preserves entered publicNodeId while clearing account state when onWebLogin resolves an async account switch, and clears on subsequent switches', async () => {
    const serverUrl = 'https://srv-a.example';
    localStorage.setItem(
      `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent(serverUrl)}:user-a`,
      JSON.stringify([{ publicNodeId: '5123456789', name: 'Alpha-Bookmark', savedAt: 1000 }]),
    );
    localStorage.setItem(
      `imcodes_rd_connect_history_v1:${encodeURIComponent(serverUrl)}:user-a`,
      JSON.stringify([{ publicNodeId: '5999999999', name: 'Alpha-History', mode: 'password', lastOutcome: 'device_offline', connectedAt: 2000 }]),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return new Response(JSON.stringify({ ok: true, apiKey: 'web-key-1', userId: 'user-b', keyId: 'kid-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const listSavedDevices = vi.fn(async () => [
      { id: 'saved-a', publicNodeId: '4668926325', displayName: 'Alpha-Office', customName: 'Alpha-Office', savedAt: 1000 },
    ]);
    const provePassword = vi.fn(async () => ({ status: 'auth_required' as const }));
    const onWebLogin = vi.fn();
    const api = {
      listSavedDevices,
      provePassword,
    } as unknown as RemoteDesktopAccessApi;

    const view = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl={serverUrl}
        onWebLogin={onWebLogin}
        onExit={vi.fn()}
        api={api}
      />,
    );
    expect(await screen.findByText('Alpha-Office')).toBeTruthy();
    expect(screen.getByText('Alpha-Bookmark')).toBeTruthy();
    expect(screen.getByText('Alpha-History')).toBeTruthy();

    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Target-Alias' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await screen.findByText('remote_desktop.guest.state_auth_required');

    // Complete embedded web login -> authMode clears and state returns to 'idle' before parent updates accountUserId.
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onWebLogin).toHaveBeenCalledTimes(1));
    expect((await screen.findByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');

    // Async account switch arrives after handleEmbeddedAuthComplete() already cleared authFlowActiveRef.
    const nextList = vi.fn(async () => []);
    view.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl={serverUrl}
        onWebLogin={onWebLogin}
        onExit={vi.fn()}
        api={{ ...api, listSavedDevices: nextList } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect(nextList).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/password/) as HTMLInputElement).value).toBe('');
    expect(screen.queryByText('Alpha-Office')).toBeNull();
    expect(screen.queryByText('Alpha-Bookmark')).toBeNull();
    expect(screen.queryByText('Alpha-History')).toBeNull();

    // Pending transition was consumed once: an unrelated subsequent switch MUST clear publicNodeId.
    view.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-c"
        serverUrl={serverUrl}
        onWebLogin={onWebLogin}
        onExit={vi.fn()}
        api={{ ...api, listSavedDevices: nextList } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect(nextList).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('');
  });

  it('handles async onLoginSuccess account/server switch, same-scope no-arm, and exit/submit clearing', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const makeFetch = (userId: string) => vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return new Response(JSON.stringify({ ok: true, apiKey: 'native-key-1', userId, keyId: 'kid-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    // (a) Different user/server via onLoginSuccess preserves publicNodeId once, then clears on next switch.
    vi.stubGlobal('fetch', makeFetch('user-b'));
    const onLoginSuccess = vi.fn();
    const provePassword = vi.fn(async () => ({ status: 'auth_required' as const }));
    const listA = vi.fn(async () => [
      { id: 'saved-a', publicNodeId: '4668926325', displayName: 'Alpha-Native', customName: 'Alpha-Native', savedAt: 1000 },
    ]);
    const listEmpty = vi.fn(async () => []);
    const viewA = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl="https://srv-a.example"
        onLoginSuccess={onLoginSuccess}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listA } as unknown as RemoteDesktopAccessApi}
      />,
    );
    expect(await screen.findByText('Alpha-Native')).toBeTruthy();
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/alias_label/), { target: { value: 'Old-Alias' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await screen.findByText('remote_desktop.guest.state_auth_required');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledWith('user-b', 'https://srv-a.example', undefined));

    viewA.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl="https://srv-b.example"
        onLoginSuccess={onLoginSuccess}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect(listEmpty).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5987654321');
    expect((screen.getByLabelText(/alias_label/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/password/) as HTMLInputElement).value).toBe('');
    expect(screen.queryByText('Alpha-Native')).toBeNull();

    viewA.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-c"
        serverUrl="https://srv-b.example"
        onLoginSuccess={onLoginSuccess}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect(listEmpty).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('');
    viewA.unmount();

    // (b) Same-scope onLoginSuccess does not arm the pending transition ref.
    vi.stubGlobal('fetch', makeFetch('user-a'));
    const onSameLogin = vi.fn();
    const viewB = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl="https://srv-a.example"
        onLoginSuccess={onSameLogin}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await screen.findByText('remote_desktop.guest.state_auth_required');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onSameLogin).toHaveBeenCalledWith('user-a', 'https://srv-a.example', undefined));

    viewB.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl="https://srv-a.example"
        onLoginSuccess={onSameLogin}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe(''));
    viewB.unmount();

    // (c) Same-user onWebLogin followed by a new submit clears the pending ref before a later switch.
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    vi.stubGlobal('fetch', makeFetch('user-a'));
    const onWebSame = vi.fn();
    const proveOffline = vi.fn()
      .mockResolvedValueOnce({ status: 'auth_required' as const })
      .mockResolvedValueOnce({ status: 'device_offline' as const });
    const viewC = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl="https://srv-a.example"
        onWebLogin={onWebSame}
        onExit={vi.fn()}
        api={{ provePassword: proveOffline, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await screen.findByText('remote_desktop.guest.state_auth_required');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onWebSame).toHaveBeenCalledTimes(1));

    // User submits again while staying on user-a -> clears pending embedded-auth transition.
    fireEvent.input(await screen.findByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await screen.findByText('remote_desktop.guest.state_device_offline');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.try_again' }));
    viewC.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl="https://srv-a.example"
        onWebLogin={onWebSame}
        onExit={vi.fn()}
        api={{ provePassword: proveOffline, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe(''));
    viewC.unmount();

    // (d) Same-user onWebLogin followed by handleExit() clears the pending ref before any later switch.
    const onWebExit = vi.fn();
    const viewD = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl="https://srv-a.example"
        onWebLogin={onWebExit}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
    fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
    await screen.findByText('remote_desktop.guest.state_auth_required');
    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onWebExit).toHaveBeenCalledTimes(1));
    await screen.findByLabelText(/public_id/);
    fireEvent.click(viewD.container.querySelector('.remote-desktop-guest-exit') as HTMLButtonElement);
    viewD.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl="https://srv-a.example"
        onWebLogin={onWebExit}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe(''));
  });

  it('re-triggers invite resolution instead of stranding in resolving when embedded login completes an async account switch', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return new Response(JSON.stringify({ ok: true, apiKey: 'web-key-inv', userId: 'user-b', keyId: 'kid-inv' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    let resolveSecond!: (value: RemoteDesktopGuestReady) => void;
    let resolveThird!: (value: RemoteDesktopGuestReady) => void;
    const resolveInvite = vi.fn()
      .mockResolvedValueOnce({ status: 'auth_required' as const })
      .mockImplementationOnce(() => new Promise<RemoteDesktopGuestReady>((resolve) => { resolveSecond = resolve; }))
      .mockImplementationOnce(() => new Promise<RemoteDesktopGuestReady>((resolve) => { resolveThird = resolve; }));
    const starter: RemoteDesktopGuestSessionStarter = { start: vi.fn(async () => ({ stop: vi.fn() })) };
    const onWebLogin = vi.fn();
    const bootstrap = Promise.resolve({ status: 'invite' as const, token: 'I'.repeat(43) });
    const api = { resolveInvite, listSavedDevices: vi.fn(async () => []) } as unknown as RemoteDesktopAccessApi;

    const view = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl="https://srv-a.example"
        bootstrap={bootstrap}
        onWebLogin={onWebLogin}
        onExit={vi.fn()}
        api={api}
        sessionStarter={starter}
      />,
    );
    await screen.findByText('remote_desktop.guest.state_auth_required');
    expect(resolveInvite).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
    fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
    fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'bob' } });
    fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
    await waitFor(() => expect(onWebLogin).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(resolveInvite).toHaveBeenCalledTimes(2));

    // Async account switch arrives while resolveInvite #2 is in flight -> invalidates #2 and starts #3.
    view.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl="https://srv-a.example"
        bootstrap={bootstrap}
        onWebLogin={onWebLogin}
        onExit={vi.fn()}
        api={api}
        sessionStarter={starter}
      />,
    );
    await waitFor(() => expect(resolveInvite).toHaveBeenCalledTimes(3));

    // Stale #2 resolving must be ignored; #3 transitions cleanly to waiting_for_consent.
    resolveSecond(await ready());
    await Promise.resolve();
    expect(starter.start).not.toHaveBeenCalled();

    resolveThird(await ready());
    expect(await screen.findByText(/waiting_for_consent/)).toBeTruthy();
    expect(starter.start).toHaveBeenCalledTimes(1);
  });

  it('clears pending embedded-auth preservation when user selects a bookmark, history entry, or edits publicNodeId after same-user onWebLogin', async () => {
    const serverUrl = 'https://srv-a.example';
    const completeSameUserWebLogin = async (view: ReturnType<typeof render>, onWebLogin: ReturnType<typeof vi.fn>) => {
      fireEvent.input(screen.getByLabelText(/public_id/), { target: { value: '5987654321' } });
      fireEvent.input(screen.getByLabelText(/password/), { target: { value: 'secret-password' } });
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.connect' }));
      await screen.findByText('remote_desktop.guest.state_auth_required');
      fireEvent.click(screen.getByRole('button', { name: 'remote_desktop.guest.sign_in' }));
      fireEvent.click(await screen.findByRole('button', { name: 'login.password_signin' }));
      fireEvent.input(screen.getByPlaceholderText('login.username_placeholder'), { target: { value: 'alice' } });
      fireEvent.input(screen.getByPlaceholderText('login.password_placeholder'), { target: { value: 'Passw0rd1!' } });
      fireEvent.click(screen.getByRole('button', { name: 'login.signin' }));
      await waitFor(() => expect(onWebLogin).toHaveBeenCalledTimes(1));
      await screen.findByLabelText(/public_id/);
      return view;
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/password/login')) {
        return new Response(JSON.stringify({ ok: true, apiKey: 'web-key-same', userId: 'user-a', keyId: 'kid-same' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const provePassword = vi.fn(async () => ({ status: 'auth_required' as const }));
    const listEmpty = vi.fn(async () => []);

    // (1) Selecting a saved bookmark after same-user onWebLogin (no submit) must clear on subsequent switch.
    localStorage.setItem(
      `imcodes_rd_saved_bookmarks_v1:${encodeURIComponent(serverUrl)}:user-a`,
      JSON.stringify([{ publicNodeId: '5123456789', name: 'Alpha-Bookmark', savedAt: 1000 }]),
    );
    const onWebBookmark = vi.fn();
    const view1 = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl={serverUrl}
        onWebLogin={onWebBookmark}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await completeSameUserWebLogin(view1, onWebBookmark);
    fireEvent.click(await screen.findByRole('button', { name: /Alpha-Bookmark/ }));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5123456789');
    view1.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl={serverUrl}
        onWebLogin={onWebBookmark}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect(listEmpty).toHaveBeenCalled());
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('');
    view1.unmount();

    // (2) Selecting a history entry after same-user onWebLogin (no submit) must clear on subsequent switch.
    localStorage.clear();
    localStorage.setItem(
      `imcodes_rd_connect_history_v1:${encodeURIComponent(serverUrl)}:user-a`,
      JSON.stringify([{ publicNodeId: '5999999999', name: 'Alpha-History', mode: 'password', lastOutcome: 'device_offline', connectedAt: 2000 }]),
    );
    const onWebHistory = vi.fn();
    const view2 = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl={serverUrl}
        onWebLogin={onWebHistory}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await completeSameUserWebLogin(view2, onWebHistory);
    fireEvent.click(await screen.findByRole('button', { name: /Alpha-History/ }));
    expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe('5999999999');
    view2.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl={serverUrl}
        onWebLogin={onWebHistory}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe(''));
    view2.unmount();

    // (3) Manually editing publicNodeId (even back to the original ID) must clear on subsequent switch.
    localStorage.clear();
    const onWebEdit = vi.fn();
    const view3 = render(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-a"
        serverUrl={serverUrl}
        onWebLogin={onWebEdit}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await completeSameUserWebLogin(view3, onWebEdit);
    const idInput = screen.getByLabelText(/public_id/) as HTMLInputElement;
    fireEvent.input(idInput, { target: { value: '5111111111' } });
    fireEvent.input(idInput, { target: { value: '5987654321' } });
    view3.rerender(
      <RemoteDesktopGuestAccess
        standalone={false}
        accountUserId="user-b"
        serverUrl={serverUrl}
        onWebLogin={onWebEdit}
        onExit={vi.fn()}
        api={{ provePassword, listSavedDevices: listEmpty } as unknown as RemoteDesktopAccessApi}
      />,
    );
    await waitFor(() => expect((screen.getByLabelText(/public_id/) as HTMLInputElement).value).toBe(''));
  });
});
