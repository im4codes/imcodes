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
});
