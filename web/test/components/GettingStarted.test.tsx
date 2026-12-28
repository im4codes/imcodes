/**
 * @vitest-environment jsdom
 */
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { buildDaemonBindCommands, NPM_TENCENT_MIRROR_REGISTRY } from '@shared/api-key-bind.js';

const apiFetchMock = vi.fn();
const browserOpenMock = vi.fn(async () => {});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@capacitor/browser', () => ({
  Browser: {
    open: browserOpenMock,
  },
}));

vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getApiBaseUrl: () => 'https://app.im.codes',
}));

import { GettingStarted } from '../../src/components/GettingStarted.js';
import { CLIENT_DOWNLOAD_PATHS } from '../../src/client-downloads.js';
import { readStylesheetWithImports } from '../helpers/read-css.js';

describe('GettingStarted and shared bind command contract', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    browserOpenMock.mockReset();
    localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    delete (globalThis as Record<string, unknown>).__IMCODES_PC_APP__;
    delete (globalThis as Record<string, unknown>).Capacitor;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('extends buildDaemonBindCommands while preserving existing fields and adding full npm fallback commands', () => {
    const bindUrl = 'https://app.im.codes/bind/imc_bind_xyz';
    const cmds = buildDaemonBindCommands(bindUrl);
    expect(cmds.bindUrl).toBe(bindUrl);
    expect(cmds.unixInstallOnly).toBe('curl -fsSL https://im.codes/install.sh | bash');
    expect(cmds.windowsInstallOnly).toBe('irm https://im.codes/install.ps1 | iex');
    expect(cmds.unixInstallBind).toBe(`curl -fsSL https://im.codes/install.sh | bash && imcodes bind ${bindUrl}`);
    expect(cmds.windowsInstallBind).toBe(`irm https://im.codes/install.ps1 | iex; imcodes bind ${bindUrl}`);
    expect(cmds.bindOnly).toBe(`imcodes bind ${bindUrl}`);
    expect(cmds.npmFallback).toBe('npm install -g imcodes');
    expect(cmds.npmInstallBind).toBe(`npm install -g imcodes && imcodes bind ${bindUrl}`);
    expect(cmds.npmMirrorInstallBind).toBe(
      `npm install -g imcodes --registry=${NPM_TENCENT_MIRROR_REGISTRY} && imcodes bind ${bindUrl}`,
    );
  });

  it('renders localized headings, copyable OS/npm install options, shell-safe bind template, and all 5 desktop downloads before key generation', () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ baseUrl: 'https://self.example.com' }));
    render(<GettingStarted keys={[]} onKeyCreated={vi.fn()} onDeviceAppeared={vi.fn()} />);

    expect(screen.getByText('getting_started.title')).toBeTruthy();
    expect(screen.getByText('getting_started.subtitle')).toBeTruthy();
    expect(screen.getByText('getting_started.step1_pending')).toBeTruthy();
    expect(screen.getByText('getting_started.step2_title')).toBeTruthy();
    expect(screen.getByText('getting_started.step2_generate_hint')).toBeTruthy();
    expect(screen.getByText('api_key.bind_template_replace_hint')).toBeTruthy();
    expect(screen.getByText('getting_started.rebind_hint')).toBeTruthy();

    // No hardcoded legacy English strings or angle-bracket shell-redirection placeholders
    expect(document.body.textContent).not.toContain('Connect a Device');
    expect(document.body.textContent).not.toContain('Step 2: Run this command');
    expect(document.body.textContent).not.toContain('Waiting for your device to appear');
    expect(document.body.textContent).not.toContain('<api-key>');
    expect(document.body.textContent).not.toContain('<your-api-key>');

    // Copyable install-only commands + shell-safe bind template visible before key generation
    const expectedUnixInstall = 'curl -fsSL https://im.codes/install.sh | bash';
    const expectedWinInstall = 'irm https://im.codes/install.ps1 | iex';
    const expectedBindTemplate = 'imcodes bind https://self.example.com/bind/YOUR_API_KEY';
    const expectedNpmInstall = 'npm install -g imcodes';
    expect(screen.getByText(expectedUnixInstall)).toBeTruthy();
    expect(screen.getByText(expectedWinInstall)).toBeTruthy();
    expect(screen.getByText(expectedBindTemplate)).toBeTruthy();
    expect(screen.getByText(expectedNpmInstall)).toBeTruthy();
    expect(document.body.textContent).toContain('--registry=https://mirrors.cloud.tencent.com/npm/');

    // One-click copy works BEFORE generating a key across all OS / npm / bind options
    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_install_unix' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedUnixInstall);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_install_win' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedWinInstall);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_bind_command' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedBindTemplate);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_npm_install' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedNpmInstall);

    for (const path of [
      CLIENT_DOWNLOAD_PATHS.macArm64,
      CLIENT_DOWNLOAD_PATHS.macIntel,
      CLIENT_DOWNLOAD_PATHS.windows,
      CLIENT_DOWNLOAD_PATHS.linuxDeb,
      CLIENT_DOWNLOAD_PATHS.linuxSh,
    ]) {
      expect(document.querySelector(`a[href="https://self.example.com${path}"]`)).toBeTruthy();
    }
  });

  it('keeps install copy buttons active when an existing key is present without raw secret', () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ baseUrl: 'https://self.example.com' }));
    render(
      <GettingStarted
        keys={[{ id: 'k-old', label: 'old', createdAt: 1_700_000_000_000, revokedAt: null }]}
        onKeyCreated={vi.fn()}
        onDeviceAppeared={vi.fn()}
      />,
    );
    expect(screen.getByText('getting_started.existing_key_note')).toBeTruthy();
    expect(screen.getByText('api_key.bind_template_replace_hint')).toBeTruthy();
    expect(apiFetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/bind-credential'));
    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_install_unix' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('curl -fsSL https://im.codes/install.sh | bash');
    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_npm_install' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('npm install -g imcodes');
  });

  it('automatically resolves an active canCopyBindCommand bind_only key via bind-credential without minting a new key', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ baseUrl: 'https://self.example.com' }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/auth/user/me/keys/k-bind-1/bind-credential') {
        return { id: 'k-bind-1', apiKey: 'deck_reused_bind_1' };
      }
      return { servers: [] };
    });

    render(
      <GettingStarted
        keys={[
          { id: 'k-full', label: 'mobile', createdAt: 1_700_000_002_000, revokedAt: null, scope: 'full', canCopyBindCommand: false },
          { id: 'k-bind-1', label: 'PC App · box', createdAt: 1_700_000_001_000, revokedAt: null, scope: 'bind_only', canCopyBindCommand: true },
        ]}
        onKeyCreated={vi.fn()}
        onDeviceAppeared={vi.fn()}
      />,
    );

    const expectedBindUrl = 'https://self.example.com/bind/deck_reused_bind_1';
    await waitFor(() => {
      expect(screen.getByText(`imcodes bind ${expectedBindUrl}`)).toBeTruthy();
    });
    expect(screen.getByText(`curl -fsSL https://im.codes/install.sh | bash && imcodes bind ${expectedBindUrl}`)).toBeTruthy();
    expect(screen.queryByText('getting_started.existing_key_note')).toBeNull();
    expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me/keys/k-bind-1/bind-credential');
    expect(apiFetchMock).not.toHaveBeenCalledWith('/api/auth/user/me/keys', expect.anything());
  });

  it('handles bind-credential failures, key changes, and unmounts safely without stale state overwrites', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ baseUrl: 'https://self.example.com' }));

    // 1. Failure falls back gracefully to existing_key_note
    apiFetchMock.mockRejectedValueOnce(new Error('500 failed'));
    const failRender = render(
      <GettingStarted
        keys={[{ id: 'k-err', label: 'err', createdAt: 1_700_000_000_000, revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }]}
        onKeyCreated={vi.fn()}
        onDeviceAppeared={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me/keys/k-err/bind-credential');
    });
    expect(screen.getByText('getting_started.existing_key_note')).toBeTruthy();
    failRender.unmount();

    // 2. Race/change keys while bind-credential is in flight: stale k-1 response does NOT overwrite k-2 or revoked state
    apiFetchMock.mockReset();
    let resolveK1!: (value: { id: string; apiKey: string }) => void;
    let resolveK2!: (value: { id: string; apiKey: string }) => void;
    apiFetchMock.mockImplementation((path: string) => {
      if (path === '/api/auth/user/me/keys/k-1/bind-credential') {
        return new Promise((resolve) => { resolveK1 = resolve; });
      }
      if (path === '/api/auth/user/me/keys/k-2/bind-credential') {
        return new Promise((resolve) => { resolveK2 = resolve; });
      }
      return Promise.resolve({ servers: [] });
    });

    const raceRender = render(
      <GettingStarted
        keys={[{ id: 'k-1', label: 'first', createdAt: 1_700_000_000_000, revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }]}
        onKeyCreated={vi.fn()}
        onDeviceAppeared={vi.fn()}
      />,
    );

    raceRender.rerender(
      <GettingStarted
        keys={[{ id: 'k-2', label: 'second', createdAt: 1_700_000_001_000, revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }]}
        onKeyCreated={vi.fn()}
        onDeviceAppeared={vi.fn()}
      />,
    );

    // Resolve k-2 first, then stale k-1 later
    resolveK2({ id: 'k-2', apiKey: 'deck_k2_fresh' });
    await waitFor(() => {
      expect(screen.getByText('imcodes bind https://self.example.com/bind/deck_k2_fresh')).toBeTruthy();
    });

    resolveK1({ id: 'k-1', apiKey: 'deck_k1_stale' });
    await Promise.resolve();
    expect(screen.queryByText(/deck_k1_stale/)).toBeNull();
    expect(screen.getByText('imcodes bind https://self.example.com/bind/deck_k2_fresh')).toBeTruthy();

    // Unmount while a new key fetch is in-flight does not throw
    apiFetchMock.mockImplementationOnce(() => new Promise(() => {}));
    raceRender.rerender(
      <GettingStarted
        keys={[{ id: 'k-3', label: 'third', createdAt: 1_700_000_002_000, revokedAt: null, scope: 'bind_only', canCopyBindCommand: true }]}
        onKeyCreated={vi.fn()}
        onDeviceAppeared={vi.fn()}
      />,
    );
    raceRender.unmount();
  });

  it('fills generated bind URL across all 4 CLI/npm commands with copy actions and clipboard fallback hint', async () => {
    apiFetchMock.mockResolvedValueOnce({ apiKey: 'imc_bind_real_1' });
    localStorage.setItem('rcc_auth', JSON.stringify({ baseUrl: 'https://app.im.codes' }));
    render(<GettingStarted keys={[]} onKeyCreated={vi.fn()} onDeviceAppeared={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.generate' }));

    const expectedBindUrl = 'https://app.im.codes/bind/imc_bind_real_1';
    const expectedUnix = `curl -fsSL https://im.codes/install.sh | bash && imcodes bind ${expectedBindUrl}`;
    const expectedWin = `irm https://im.codes/install.ps1 | iex; imcodes bind ${expectedBindUrl}`;
    const expectedBind = `imcodes bind ${expectedBindUrl}`;
    const expectedNpm = `npm install -g imcodes && imcodes bind ${expectedBindUrl}`;

    await waitFor(() => {
      expect(screen.getByText(expectedUnix)).toBeTruthy();
      expect(screen.getByText(expectedWin)).toBeTruthy();
      expect(screen.getByText(expectedBind)).toBeTruthy();
      expect(screen.getByText(expectedNpm)).toBeTruthy();
    });
    expect(screen.getByText('getting_started.waiting_device')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedUnix);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_install_bind_win' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedWin);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_bind_command' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedBind);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_npm_install_bind' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedNpm);

    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_bind_command' }));
    await waitFor(() => {
      expect(screen.getByText('api_key.clipboard_fallback_hint')).toBeTruthy();
    });
  });

  it('routes desktop download clicks through Capacitor Browser on native and ?resolve=json in Electron PC App', async () => {
    localStorage.setItem('rcc_auth', JSON.stringify({ baseUrl: 'https://app.im.codes' }));

    // 1. Capacitor native shell: opens via @capacitor/browser
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };
    const nativeRender = render(<GettingStarted keys={[]} onKeyCreated={vi.fn()} onDeviceAppeared={vi.fn()} />);
    const nativeLink = nativeRender.container.querySelector('a[data-download-id="mac-arm64"]') as HTMLAnchorElement;
    const nativeEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    nativeLink.dispatchEvent(nativeEv);
    expect(nativeEv.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(browserOpenMock).toHaveBeenCalledWith({
        url: `https://app.im.codes${CLIENT_DOWNLOAD_PATHS.macArm64}`,
      });
    });
    nativeRender.unmount();
    delete (globalThis as Record<string, unknown>).Capacitor;

    // 2. Electron PC App: resolves external download URL instead of navigating WebView directly
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      mode: 'redirect',
      url: 'https://dl.im.codes/releases/master/imcodes-setup.exe',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    (globalThis as Record<string, unknown>).__IMCODES_PC_APP__ = { isElectron: true };

    const pcRender = render(<GettingStarted keys={[]} onKeyCreated={vi.fn()} onDeviceAppeared={vi.fn()} />);
    const winLink = pcRender.container.querySelector('a[data-download-id="windows"]') as HTMLAnchorElement;
    const pcEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    winLink.dispatchEvent(pcEv);
    expect(pcEv.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `https://app.im.codes${CLIENT_DOWNLOAD_PATHS.windows}?resolve=json`,
        expect.objectContaining({ credentials: 'same-origin' }),
      );
      expect(openSpy).toHaveBeenCalledWith(
        'https://dl.im.codes/releases/master/imcodes-setup.exe',
        '_blank',
        'noopener,noreferrer',
      );
    });
  });

  it('defines wrap-safe CSS rules for narrow mobile viewports', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../../src/styles.css'));
    expect(css).toMatch(/\.api-key-banner-code\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(css).toMatch(/\.daemon-guide-desktop-links\s*\{[^}]*flex-wrap:\s*wrap/s);
    expect(css).toMatch(/\.daemon-guide-download-link\s*\{[^}]*max-width:\s*100%/s);
    expect(css).toMatch(/\.daemon-guide-inline-code\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  });
});
