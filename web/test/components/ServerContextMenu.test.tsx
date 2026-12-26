/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ServerContextMenu } from '../../src/components/ServerContextMenu.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ServerContextMenu', () => {
  it('renders Mute notifications when unmuted and Unmute notifications when muted', () => {
    const onTogglePushMute = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <ServerContextMenu
        x={20}
        y={20}
        pinned={false}
        pushMuted={false}
        onTogglePin={vi.fn()}
        onTogglePushMute={onTogglePushMute}
        onRename={vi.fn()}
        onUpgrade={vi.fn()}
        onDelete={vi.fn()}
        onClose={onClose}
      />,
    );

    const muteBtn = screen.getByTestId('server-ctx-toggle-push-mute');
    expect(muteBtn.textContent).toBe('server.mute_notifications');
    fireEvent.click(muteBtn);
    expect(onTogglePushMute).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <ServerContextMenu
        x={20}
        y={20}
        pinned={false}
        pushMuted={true}
        onTogglePin={vi.fn()}
        onTogglePushMute={onTogglePushMute}
        onRename={vi.fn()}
        onUpgrade={vi.fn()}
        onDelete={vi.fn()}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId('server-ctx-toggle-push-mute').textContent).toBe('server.unmute_notifications');
  });

  it('clamps menu position inside the viewport when triggered near the bottom-right corner', () => {
    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 300);

    const { container } = render(
      <ServerContextMenu
        x={380}
        y={285}
        pinned={false}
        pushMuted={false}
        onTogglePin={vi.fn()}
        onTogglePushMute={vi.fn()}
        onRename={vi.fn()}
        onUpgrade={vi.fn()}
        onUpgradeAll={vi.fn()}
        onDelete={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const menu = container.querySelector('.server-ctx-menu') as HTMLElement;
    const left = parseInt(menu.style.left, 10);
    const top = parseInt(menu.style.top, 10);
    expect(left).toBeLessThan(380);
    expect(left).toBeGreaterThanOrEqual(4);
    expect(top).toBeLessThanOrEqual(80);
    expect(top).toBeGreaterThanOrEqual(4);
  });

  it('offers Pin and Fold without owner-only actions for shared-in servers', () => {
    const onTogglePin = vi.fn();
    const onClose = vi.fn();
    const onToggleFold = vi.fn();
    const { container, rerender } = render(
      <ServerContextMenu
        x={24}
        y={32}
        pinned={false}
        onTogglePin={onTogglePin}
        onToggleFold={onToggleFold}
        onClose={onClose}
      />,
    );

    const items = container.querySelectorAll('.server-ctx-item');
    expect(Array.from(items, (item) => item.textContent)).toEqual(['server.pin', 'server.fold']);
    expect(container.querySelector('.menu-divider')).toBeNull();
    expect(container.querySelector('.server-ctx-item-danger')).toBeNull();
    fireEvent.click(items[0]!);
    expect(onTogglePin).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <ServerContextMenu
        x={24}
        y={32}
        pinned
        folded
        onTogglePin={onTogglePin}
        onToggleFold={onToggleFold}
        onClose={onClose}
      />,
    );
    expect(Array.from(container.querySelectorAll('.server-ctx-item'), (item) => item.textContent))
      .toEqual(['server.unpin', 'server.unfold']);
    fireEvent.click(screen.getByTestId('server-ctx-toggle-fold'));
    expect(onToggleFold).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
  it('clamps the measured owner menu with a Fold action in a short viewport', () => {
    vi.stubGlobal('innerWidth', 210);
    vi.stubGlobal('innerHeight', 180);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 198, 172));
    const { container } = render(
      <ServerContextMenu
        x={207}
        y={170}
        pinned={false}
        onTogglePin={vi.fn()}
        onToggleFold={vi.fn()}
        onTogglePushMute={vi.fn()}
        onRename={vi.fn()}
        onShare={vi.fn()}
        onUpgrade={vi.fn()}
        onDelete={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const menu = container.querySelector<HTMLElement>('.server-ctx-menu')!;
    expect(menu.style.left).toBe('8px');
    expect(menu.style.top).toBe('4px');
    expect(menu.querySelectorAll('button')[1]?.textContent).toBe('server.fold');
  });

});


describe('server rename and collaboration', () => {
  it('renders the Share action and accounts for it near the viewport edge', () => {
    vi.stubGlobal('innerHeight', 300);
    const onClose = vi.fn();
    const onShare = vi.fn();
    const { container } = render(
      <ServerContextMenu
        x={20}
        y={240}
        pinned={false}
        onTogglePin={vi.fn()}
        onShare={onShare}
        onClose={onClose}
      />,
    );

    const share = screen.getByTestId('server-ctx-share');
    expect(share.textContent).toBe('share.menu.shareTab');
    expect(container.querySelector<HTMLElement>('.server-ctx-menu')?.style.top).toBe('164px');
    fireEvent.click(share);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it('renders the Settings action when onOpenSettings is passed, omits it when undefined, and accounts for it near the viewport edge', () => {
    vi.stubGlobal('innerHeight', 300);
    const onClose = vi.fn();
    const onOpenSettings = vi.fn();
    const { container, rerender } = render(
      <ServerContextMenu
        x={20}
        y={240}
        pinned={false}
        onTogglePin={vi.fn()}
        onOpenSettings={onOpenSettings}
        onClose={onClose}
      />,
    );

    const settingsBtn = screen.getByTestId('server-ctx-settings');
    expect(settingsBtn.textContent).toBe('server.settings');
    // 40 (base) + 36 (settings) = 76; 240 + 76 + 4 > 300 -> placed above y: 240 - 76 = 164px
    expect(container.querySelector<HTMLElement>('.server-ctx-menu')?.style.top).toBe('164px');
    fireEvent.click(settingsBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    rerender(
      <ServerContextMenu
        x={20}
        y={240}
        pinned={false}
        onTogglePin={vi.fn()}
        onDelete={vi.fn()}
        onClose={onClose}
      />,
    );
    expect(screen.queryByTestId('server-ctx-settings')).toBeNull();
    // With only Pin and Delete, no divider should render before Delete
    expect(container.querySelector('.menu-divider')).toBeNull();
  });

  it('places Settings right after Share and before Upgrade and accounts for Settings height when clamping', () => {
    vi.stubGlobal('innerHeight', 300);
    const { container } = render(
      <ServerContextMenu
        x={20}
        y={240}
        pinned={false}
        onTogglePin={vi.fn()}
        onShare={vi.fn()}
        onOpenSettings={vi.fn()}
        onUpgrade={vi.fn()}
        onDelete={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const labels = Array.from(container.querySelectorAll('.server-ctx-item'), (el) => el.textContent);
    expect(labels).toEqual([
      'server.pin',
      'share.menu.shareTab',
      'server.settings',
      'server.upgrade_daemon',
      'server.delete',
    ]);
    // 40 + 36 (share) + 36 (settings) + 36 (upgrade) + 44 (delete+divider) = 192; 240 - 192 = 48px
    expect(container.querySelector<HTMLElement>('.server-ctx-menu')?.style.top).toBe('48px');
  });

  it('focuses the current name, validates trimmed input and submits by form or Save', async () => {
    const { RenameServerDialog } = await import('../../src/components/ServerContextMenu.js');
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    render(<RenameServerDialog serverName="Original" onConfirm={onConfirm} onCancel={vi.fn()} />);
    const input = screen.getByRole<HTMLInputElement>('textbox');
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'common.save' });
    expect(input.value).toBe('Original');
    expect(document.activeElement).toBe(input);
    expect(save.disabled).toBe(true);

    for (const name of ['   ', '  Original  ', 'a'.repeat(65)]) {
      fireEvent.input(input, { target: { value: name } });
      expect(save.disabled).toBe(true);
      fireEvent.submit(input.form!);
    }
    expect(onConfirm).not.toHaveBeenCalled();

    const maxName = 'a'.repeat(64);
    fireEvent.input(input, { target: { value: `  ${maxName}  ` } });
    fireEvent.submit(input.form!);
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(onConfirm).toHaveBeenNthCalledWith(1, maxName);

    fireEvent.input(input, { target: { value: ' New name ' } });
    fireEvent.click(save);
    expect(onConfirm).toHaveBeenNthCalledWith(2, 'New name');
    await waitFor(() => expect(save.disabled).toBe(false));
  });

  it('keeps the typed name on API failure and supports Escape, Cancel and backdrop dismissal', async () => {
    const { RenameServerDialog } = await import('../../src/components/ServerContextMenu.js');
    const onCancel = vi.fn();
    let reject!: (error: Error) => void;
    const onConfirm = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    const { container } = render(<RenameServerDialog serverName="Original" onConfirm={onConfirm} onCancel={onCancel} />);
    const input = screen.getByRole<HTMLInputElement>('textbox');
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'common.save' });
    fireEvent.input(input, { target: { value: 'Retry name' } });
    fireEvent.click(save);
    fireEvent.submit(input.form!);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(save.disabled).toBe(true);

    reject(new Error('network failure'));
    expect((await screen.findByRole('alert')).textContent).toBe('server.rename_failed');
    expect(input.value).toBe('Retry name');
    expect(save.disabled).toBe(false);

    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    fireEvent.click(container.querySelector('.ask-dialog-overlay')!);
    expect(onCancel).toHaveBeenCalledTimes(3);
  });
});
