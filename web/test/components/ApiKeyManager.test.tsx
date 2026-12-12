/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

const apiFetchMock = vi.fn();
const getApiBaseUrlMock = vi.fn(() => 'https://app.im.codes');
vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getApiBaseUrl: () => getApiBaseUrlMock(),
}));

import { API_KEYS_PAGE_SIZE, ApiKeyManager } from '../../src/components/ApiKeyManager.js';

function makeKey(index: number, revoked = false) {
  return {
    id: `key-${index}`,
    label: `cli-key-${index}`,
    createdAt: 1_700_000_000_000 + index * 1000,
    revokedAt: revoked ? 1_700_000_500_000 : null,
  };
}

describe('ApiKeyManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(),
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows bind URL and bind command after generating a key', async () => {
    apiFetchMock.mockResolvedValueOnce({ id: 'key-1', apiKey: 'imc_test_123' });
    const onKeysChanged = vi.fn();

    render(<ApiKeyManager keys={[]} onKeysChanged={onKeysChanged} />);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.generate' }));

    await waitFor(() => {
      expect(screen.getByText('https://app.im.codes/bind/imc_test_123')).toBeDefined();
      expect(screen.getByText('imcodes bind https://app.im.codes/bind/imc_test_123')).toBeDefined();
    });
    expect(onKeysChanged).toHaveBeenCalledOnce();
  });

  it('copies the full bind command', async () => {
    apiFetchMock.mockResolvedValueOnce({ id: 'key-1', apiKey: 'imc_test_123' });

    render(<ApiKeyManager keys={[]} onKeysChanged={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.generate' }));

    await screen.findByText('imcodes bind https://app.im.codes/bind/imc_test_123');
    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_bind_command' }));

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('imcodes bind https://app.im.codes/bind/imc_test_123');
  });

  it('paginates keys and clamps to the last valid page when keys shrink', async () => {
    const keys = Array.from({ length: API_KEYS_PAGE_SIZE * 2 + 2 }, (_, idx) => makeKey(idx + 1));
    const view = render(<ApiKeyManager keys={keys} onKeysChanged={vi.fn()} />);

    expect(screen.getByText('cli-key-1')).toBeTruthy();
    expect(screen.queryByText(`cli-key-${API_KEYS_PAGE_SIZE + 1}`)).toBeNull();
    expect(screen.getByText('api_key.pagination_page:{"page":1,"totalPages":3}')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'api_key.prev_page' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.next_page' }));
    expect(screen.getByText(`cli-key-${API_KEYS_PAGE_SIZE + 1}`)).toBeTruthy();
    expect(screen.getByText('api_key.pagination_page:{"page":2,"totalPages":3}')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'api_key.next_page' }));
    expect(screen.getByText(`cli-key-${API_KEYS_PAGE_SIZE * 2 + 1}`)).toBeTruthy();
    expect(screen.getByText('api_key.pagination_page:{"page":3,"totalPages":3}')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'api_key.next_page' }) as HTMLButtonElement).disabled).toBe(true);

    const shrunk = keys.slice(0, API_KEYS_PAGE_SIZE + 1);
    view.rerender(<ApiKeyManager keys={shrunk} onKeysChanged={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('api_key.pagination_page:{"page":2,"totalPages":2}')).toBeTruthy();
      expect(screen.getByText(`cli-key-${API_KEYS_PAGE_SIZE + 1}`)).toBeTruthy();
    });
  });

  it('filters by All / Active / Revoked and resets page to 1 when switching filters', () => {
    const keys = [
      ...Array.from({ length: 7 }, (_, idx) => makeKey(idx + 1, false)),
      makeKey(8, true),
      makeKey(9, true),
    ];

    render(<ApiKeyManager keys={keys} onKeysChanged={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.next_page' }));
    expect(screen.getByText('api_key.pagination_page:{"page":2,"totalPages":2}')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /api_key\.filter_revoked/ }));
    expect(screen.getByText('cli-key-8')).toBeTruthy();
    expect(screen.getByText('cli-key-9')).toBeTruthy();
    expect(screen.queryByText('cli-key-1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /api_key\.filter_active/ }));
    expect(screen.getByText('cli-key-1')).toBeTruthy();
    expect(screen.queryByText('cli-key-8')).toBeNull();
    expect(screen.getByText('api_key.pagination_page:{"page":1,"totalPages":2}')).toBeTruthy();
  });

  it('reveals a newly created key banner even when Revoked filter was active', async () => {
    apiFetchMock.mockResolvedValueOnce({ id: 'key-new', apiKey: 'imc_fresh_999' });
    const keys = [makeKey(1, false)];

    render(<ApiKeyManager keys={keys} onKeysChanged={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /api_key\.filter_revoked/ }));
    expect(screen.getByText('api_key.empty_filtered')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'api_key.generate' }));

    await waitFor(() => {
      expect(screen.getByText('imc_fresh_999')).toBeTruthy();
      expect(screen.getByText('cli-key-1')).toBeTruthy();
    });
  });

  it('localizes the revoke dialog flow and handles revoke errors', async () => {
    apiFetchMock.mockRejectedValueOnce(new Error('network fail'));
    render(<ApiKeyManager keys={[makeKey(1, false)]} onKeysChanged={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.revoke' }));
    expect(screen.getByText('api_key.revoke_dialog_title')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'api_key.revoke_dialog_continue' }));

    fireEvent.input(screen.getByPlaceholderText('cli-key-1'), { target: { value: 'cli-key-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'api_key.revoke_dialog_confirm_btn' }));

    await waitFor(() => {
      expect(screen.getByText('api_key.revoke_error')).toBeTruthy();
    });
  });

  it('creates bind_only keys, displays Linux/macOS + Windows PowerShell install+bind commands, and copies them', async () => {
    apiFetchMock.mockResolvedValueOnce({ id: 'key-1', apiKey: 'imc_bind_abc' });

    render(<ApiKeyManager keys={[]} onKeysChanged={vi.fn()} />);

    fireEvent.input(screen.getByPlaceholderText('api_key.label_placeholder'), { target: { value: 'node-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'api_key.generate' }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me/keys', {
        method: 'POST',
        body: JSON.stringify({ label: 'node-key', scope: 'bind_only' }),
      });
    });

    const expectedUnix = 'curl -fsSL https://im.codes/install.sh | bash && imcodes bind https://app.im.codes/bind/imc_bind_abc';
    const expectedWin = 'irm https://im.codes/install.ps1 | iex; imcodes bind https://app.im.codes/bind/imc_bind_abc';
    const expectedBindOnly = 'imcodes bind https://app.im.codes/bind/imc_bind_abc';
    const expectedNpm = 'npm install -g imcodes && imcodes bind https://app.im.codes/bind/imc_bind_abc';
    expect(screen.getByText(expectedUnix)).toBeTruthy();
    expect(screen.getByText(expectedWin)).toBeTruthy();
    expect(screen.getByText(expectedBindOnly)).toBeTruthy();
    expect(screen.getByText(expectedNpm)).toBeTruthy();
    expect(document.body.textContent).toContain('--registry=https://mirrors.cloud.tencent.com/npm/');

    for (const path of [
      '/api/downloads/latest/desktop-mac',
      '/api/downloads/latest/desktop-mac-intel',
      '/api/downloads/latest/desktop-win',
      '/api/downloads/latest/desktop-linux-deb',
      '/api/downloads/latest/desktop-linux-sh',
    ]) {
      expect(document.querySelector(`a[href="https://app.im.codes${path}"]`)).toBeTruthy();
    }

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_install_bind_unix' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedUnix);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_install_bind_win' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedWin);

    fireEvent.click(screen.getByRole('button', { name: 'api_key.copy_npm_install_bind' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expectedNpm);
  });

  it('shows scope badges, supports one-click install+bind copy on active bind_only rows, and handles clipboard rejection fallback', async () => {
    const keys = [
      { id: 'k-bind', label: 'bind-key', createdAt: 1_700_000_000_000, revokedAt: null, scope: 'bind_only' as const, canCopyBindCommand: true },
      { id: 'k-full', label: 'mobile-key', createdAt: 1_700_000_001_000, revokedAt: null, scope: 'full' as const, canCopyBindCommand: false },
      { id: 'k-rev', label: 'old-bind', createdAt: 1_700_000_002_000, revokedAt: 1_700_000_003_000, scope: 'bind_only' as const, canCopyBindCommand: false },
    ];

    render(<ApiKeyManager keys={keys} onKeysChanged={vi.fn()} />);

    expect(screen.getAllByText('api_key.scope_bind_only').length).toBe(2);
    expect(screen.getByText('api_key.scope_full')).toBeTruthy();

    // Only k-bind has the copy install+bind action button
    const copyButtons = screen.getAllByRole('button', { name: 'api_key.copy_install_bind' });
    expect(copyButtons).toHaveLength(1);

    // 1. Successful clipboard write after async credential fetch
    apiFetchMock.mockResolvedValueOnce({
      id: 'k-bind',
      apiKey: 'deck_secret_123',
      bindUrl: 'https://app.im.codes/bind/deck_secret_123',
    });
    fireEvent.click(copyButtons[0]);

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/auth/user/me/keys/k-bind/bind-credential');
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'curl -fsSL https://im.codes/install.sh | bash && imcodes bind https://app.im.codes/bind/deck_secret_123',
      );
    });
    expect(screen.getByText('irm https://im.codes/install.ps1 | iex; imcodes bind https://app.im.codes/bind/deck_secret_123')).toBeTruthy();
    expect(screen.getByText('npm install -g imcodes && imcodes bind https://app.im.codes/bind/deck_secret_123')).toBeTruthy();
    expect(document.querySelector('a[href="https://app.im.codes/api/downloads/latest/desktop-mac"]')).toBeTruthy();

    // 2. Rejected clipboard write triggers visible manual-copy fallback without throwing
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('NotAllowedError'));
    apiFetchMock.mockResolvedValueOnce({
      id: 'k-bind',
      apiKey: 'deck_secret_456',
      bindUrl: 'https://app.im.codes/bind/deck_secret_456',
    });
    fireEvent.click(screen.getByRole('button', { name: /^(api_key\.copy_install_bind|api_key\.copied)$/ }));
    await waitFor(() => {
      expect(screen.getByText('api_key.clipboard_fallback_hint')).toBeTruthy();
      expect(screen.getByText('curl -fsSL https://im.codes/install.sh | bash && imcodes bind https://app.im.codes/bind/deck_secret_456')).toBeTruthy();
    });
  });

  it('hides install+bind copy for grace-expired keys while keeping active-grace keys copyable and preserving history rows', () => {
    const now = Date.now();
    const keys = [
      {
        id: 'k-grace-active',
        label: 'grace-active',
        createdAt: now - 10_000,
        revokedAt: null,
        graceExpiresAt: now + 60_000,
        scope: 'bind_only' as const,
        canCopyBindCommand: true,
      },
      {
        id: 'k-grace-expired-flag-false',
        label: 'grace-expired-server-false',
        createdAt: now - 20_000,
        revokedAt: null,
        graceExpiresAt: now - 1_000,
        scope: 'bind_only' as const,
        canCopyBindCommand: false,
      },
      {
        id: 'k-grace-expired-defense-in-depth',
        label: 'grace-expired-stale-flag',
        createdAt: now - 30_000,
        revokedAt: null,
        graceExpiresAt: now - 2_000,
        scope: 'bind_only' as const,
        canCopyBindCommand: true,
      },
    ];

    render(<ApiKeyManager keys={keys} onKeysChanged={vi.fn()} />);

    // History rows all stay visible
    expect(screen.getByText('grace-active')).toBeTruthy();
    expect(screen.getByText('grace-expired-server-false')).toBeTruthy();
    expect(screen.getByText('grace-expired-stale-flag')).toBeTruthy();

    // Only the still-within-grace active key exposes the copy action
    const copyButtons = screen.getAllByRole('button', { name: 'api_key.copy_install_bind' });
    expect(copyButtons).toHaveLength(1);
  });
});
