/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';

vi.mock('react-i18next', () => {
  const t = (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key);
  const translation = { t };
  return { useTranslation: () => translation };
});

import { ServerIconBar } from '../../src/components/ServerIconBar.js';

afterEach(cleanup);

const NOW = Date.now();
const server = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, status: 'online', lastHeartbeatAt: NOW, createdAt: NOW, ...extra });
const NAMES = ['vm-124', 'vm-125', 'vm-126', 'mini-2', 'pro.example.com', '山东老孙', '投屏电视', 'mac-studio-pro', 'mac-mini-pro', 'Prod'];

const labelOf = (button: Element) => [...button.querySelectorAll('.server-icon-line')].map((line) => line.textContent).join('/');

describe('ServerIconBar labels', () => {
  it('shows every server with its own readable label, not a single letter', () => {
    const { container } = render(
      <ServerIconBar servers={NAMES.map((name, i) => server(`s${i}`, name))} activeServerId="s1" onSelectServer={() => {}} />,
    );
    const buttons = NAMES.map((name) => container.querySelector(`button[aria-label="${name}"]`)!);
    const labels = buttons.map(labelOf);
    expect(labels).toEqual(['VM/124', 'VM/125', 'VM/126', 'MINI/2', 'PRO/COM', '山东/老孙', '投屏/电视', 'MAC/STUDI', 'MAC/MINI', 'PROD']);
    expect(new Set(labels).size).toBe(NAMES.length);
  });

  it('keeps a collapsed active server reachable and preserves icon labels across the groups', () => {
    const onToggleFolded = vi.fn();
    const onSelectServer = vi.fn();
    const props = {
      servers: [server('a', 'vm-124'), server('b', 'vm-125')],
      activeServerId: 'b',
      pinnedServerIds: new Set(['b']),
      onSelectServer,
      onToggleFolded,
    };
    const { container, rerender } = render(<ServerIconBar {...props} />);
    const icon = (name: string) => container.querySelector(`button[aria-label="${name}"]`);
    const toggle = () => container.querySelector('.server-icon-folded-toggle')!;
    expect(toggle()).toBeNull();
    const originalLabels = [labelOf(icon('vm-124')!), labelOf(icon('vm-125')!)];

    const foldedServerIds = new Set(['b', 'absent']);
    rerender(<ServerIconBar {...props} foldedServerIds={foldedServerIds} />);
    expect(icon('vm-125')).toBeNull();
    expect(labelOf(icon('vm-124')!)).toBe(originalLabels[0]);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().classList.contains('server-folded-toggle-active')).toBe(true);
    expect(toggle().querySelector('.server-folded-count')?.textContent).toBe('1');
    fireEvent.click(toggle());
    expect(onToggleFolded).toHaveBeenCalledOnce();

    rerender(<ServerIconBar {...props} foldedServerIds={foldedServerIds} foldedOpen />);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(toggle().classList.contains('server-folded-toggle-active')).toBe(false);
    expect(labelOf(icon('vm-125')!)).toBe(originalLabels[1]);
    expect(icon('vm-125')?.querySelector('.server-icon-pin')).toBeNull();
    fireEvent.click(icon('vm-125')!);
    expect(onSelectServer).toHaveBeenCalledWith('b', 'vm-125');

    rerender(<ServerIconBar {...props} foldedServerIds={new Set(['a', 'b'])} />);
    expect(container.querySelectorAll('.server-icon-server')).toHaveLength(0);
    expect(toggle().querySelector('.server-folded-count')?.textContent).toBe('2');
  });

  it('keeps the name as tooltip and aria-label, and the label itself is not read out twice', () => {
    const { container } = render(<ServerIconBar servers={[server('a', 'vm-124')]} activeServerId="a" onSelectServer={() => {}} />);
    const button = container.querySelector('button[aria-label="vm-124"]') as HTMLButtonElement;
    expect(button.getAttribute('title')).toBe('vm-124');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.querySelector('.server-icon-letter')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('marks only canonical pinned servers with a compact pin', () => {
    const { container } = render(
      <ServerIconBar
        servers={[server('a', 'vm-124'), server('b', 'vm-125')]}
        activeServerId={null}
        pinnedServerIds={new Set(['a'])}
        onSelectServer={() => {}}
      />,
    );
    expect(container.querySelector('button[aria-label=\"vm-124\"] .server-icon-pin')?.textContent).toBe('📌');
    expect(container.querySelector('button[aria-label=\"vm-125\"] .server-icon-pin')).toBeNull();
  });

  it('keeps the status dot, the upgrade arrow, selection and the context menu working', () => {
    const onSelect = vi.fn();
    const onMenu = vi.fn();
    const { container } = render(
      <ServerIconBar
        servers={[
          server('a', 'vm-124', { daemonVersion: '1.0.0', latestDaemonVersion: '2.0.0' }),
          server('b', 'vm-125', { status: 'offline', lastHeartbeatAt: null }),
        ]}
        activeServerId={null}
        onSelectServer={onSelect}
        onServerContextMenu={onMenu}
      />,
    );
    const a = container.querySelector('button[aria-label="vm-124"]') as HTMLButtonElement;
    const b = container.querySelector('button[aria-label="vm-125"]') as HTMLButtonElement;
    expect(a.querySelector('.server-icon-upgrade')).not.toBeNull();
    expect(b.querySelector('.server-icon-upgrade')).toBeNull();
    expect((a.querySelector('.server-icon-dot') as HTMLElement).style.background).toContain('74, 222, 128');
    expect((b.querySelector('.server-icon-dot') as HTMLElement).style.background).not.toContain('74, 222, 128');
    fireEvent.click(b);
    expect(onSelect).toHaveBeenCalledWith('b', 'vm-125');
    fireEvent.contextMenu(a, { clientX: 5, clientY: 6 });
    expect(onMenu).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 5, 6);
  });

  it('follows a rename and a new server: only the labels that must change do', () => {
    const view = render(<ServerIconBar servers={[server('a', 'vm-124'), server('b', 'dev')]} activeServerId="a" onSelectServer={() => {}} />);
    const labels = () => [...view.container.querySelectorAll('.server-icon-server')].map(labelOf);
    expect(labels()).toEqual(['VM/124', 'DEV']);
    view.rerender(<ServerIconBar servers={[server('a', 'vm-124'), server('b', 'dev-box')]} activeServerId="a" onSelectServer={() => {}} />);
    expect(labels()).toEqual(['VM/124', 'DEV/BOX']);
    // A same-named server appears: the two are told apart by an index.
    view.rerender(<ServerIconBar servers={[server('a', 'vm-124'), server('b', 'dev-box'), server('c', 'dev-box')]} activeServerId="a" onSelectServer={() => {}} />);
    const out = labels();
    expect(new Set(out).size).toBe(3);
    expect(out[1]).toContain('#');
    expect(out[2]).toContain('#');
  });

  it('copes with a server without a name', () => {
    const { container } = render(<ServerIconBar servers={[server('a', '')]} activeServerId={null} onSelectServer={() => {}} />);
    expect(labelOf(container.querySelector('.server-icon-server')!)).toBe('?');
  });

  it('renders enabled speaker badge vs muted ban badge on owned servers while allowing context menu and pins on shared-in servers', () => {
    const onMenu = vi.fn();
    const { container } = render(
      <ServerIconBar
        servers={[
          server('a', 'vm-enabled'),
          server('b', 'vm-muted'),
          server('c', 'vm-shared', { isSharedIn: true }),
        ]}
        activeServerId="a"
        pinnedServerIds={new Set(['c'])}
        pushEnabledServerIds={new Set(['a', 'c'])}
        onSelectServer={() => {}}
        onServerContextMenu={onMenu}
      />,
    );
    const btnA = container.querySelector('button[aria-label="vm-enabled"]') as HTMLButtonElement;
    const btnB = container.querySelector('button[aria-label="vm-muted"]') as HTMLButtonElement;
    const btnC = container.querySelector('button[aria-label="vm-shared"]') as HTMLButtonElement;

    const badgeA = btnA.querySelector('.server-icon-push-badge');
    const badgeB = btnB.querySelector('.server-icon-push-badge');
    const badgeC = btnC.querySelector('.server-icon-push-badge');

    expect(badgeA?.classList.contains('is-enabled')).toBe(true);
    expect(badgeA?.getAttribute('data-push-state')).toBe('enabled');
    expect(badgeB?.classList.contains('is-muted')).toBe(true);
    expect(badgeB?.getAttribute('data-push-state')).toBe('muted');
    expect(badgeC).toBeNull();
    expect(btnC.querySelector('.server-icon-pin')?.textContent).toBe('📌');

    // Right-click on shared-in server invokes context menu (for Pin/Unpin in ServerContextMenu)
    fireEvent.contextMenu(btnC, { clientX: 10, clientY: 20 });
    expect(onMenu).toHaveBeenCalledWith(expect.objectContaining({ id: 'c', isSharedIn: true }), 10, 20);
  });

  it('renders the downloads button directly above Settings and triggers onDownloads', () => {
    const onDownloads = vi.fn();
    const onSettings = vi.fn();
    const onHome = vi.fn();
    const { container } = render(
      <ServerIconBar
        servers={[server('a', 'vm-124')]}
        activeServerId="a"
        onSelectServer={() => {}}
        onDownloads={onDownloads}
        onSettings={onSettings}
        onHome={onHome}
      />,
    );

    const buttons = [...container.querySelectorAll('button.server-icon')];
    const dlIndex = buttons.findIndex((btn) => btn.getAttribute('data-testid') === 'server-icon-downloads');
    const settingsIndex = buttons.findIndex((btn) => btn.textContent?.trim() === '⚙');
    const homeIndex = buttons.findIndex((btn) => btn.textContent?.trim() === '⌂');

    expect(dlIndex).toBeGreaterThan(-1);
    expect(settingsIndex).toBe(dlIndex + 1);
    expect(homeIndex).toBe(settingsIndex + 1);

    const dlBtn = buttons[dlIndex] as HTMLButtonElement;
    expect(dlBtn.querySelector('svg')).not.toBeNull();
    fireEvent.click(dlBtn);
    expect(onDownloads).toHaveBeenCalledTimes(1);
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('renders 1-based top-center sequence badges on visible unfolded servers, handles 10+ servers, and skips folded items', () => {
    const props = {
      servers: NAMES.map((name, i) => server(`s${i}`, name)),
      activeServerId: 's1',
      pinnedServerIds: new Set(['s0']),
      onSelectServer: () => {},
      onToggleFolded: () => {},
    };
    const { container, rerender } = render(<ServerIconBar {...props} />);

    // All 10 visible servers get sequential badges 1..10 including 2-digit '10'
    NAMES.forEach((_name, i) => {
      const seq = container.querySelector(`[data-testid="server-icon-seq-s${i}"]`);
      expect(seq?.textContent).toBe(String(i + 1));
      expect(seq?.classList.contains('server-icon-seq')).toBe(true);
      expect(seq?.getAttribute('aria-hidden')).toBe('true');
    });

    // Pin on s0 stays intact alongside top-center seq badge
    expect(container.querySelector('button[aria-label="vm-124"] .server-icon-pin')?.textContent).toBe('📌');

    // Folding s1 and opening the fold drawer renumbers visible servers 1..9 and omits badge on folded drawer item
    rerender(<ServerIconBar {...props} foldedServerIds={new Set(['s1'])} foldedOpen />);
    expect(container.querySelector('[data-testid="server-icon-seq-s0"]')?.textContent).toBe('1');
    expect(container.querySelector('[data-testid="server-icon-seq-s1"]')).toBeNull();
    expect(container.querySelector('[data-testid="server-icon-seq-s2"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="server-icon-seq-s9"]')?.textContent).toBe('9');
    expect(container.querySelector('button[aria-label="vm-125"]')?.textContent).toContain('VM125');
  });

  it('numbers Workspace Aggregate as 1 and unfolded servers starting at 2 when onSelectWorkspaceAggregate is provided', () => {
    const props = {
      servers: NAMES.slice(0, 4).map((name, i) => server(`s${i}`, name)),
      activeServerId: 's0',
      pinnedServerIds: new Set(['s0']),
      onSelectServer: () => {},
      onSelectWorkspaceAggregate: () => {},
      workspaceAggregateActive: false,
      workspaceAggregateCount: 3,
      onToggleFolded: () => {},
    };
    const { container, rerender } = render(<ServerIconBar {...props} />);

    const wsSeq = container.querySelector('[data-testid="server-icon-seq-workspace"]');
    expect(wsSeq?.textContent).toBe('1');
    expect(wsSeq?.classList.contains('server-icon-seq')).toBe(true);
    expect(wsSeq?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('[data-testid="server-icon-workspace-count"]')?.textContent).toBe('3');
    expect(container.querySelector('[data-testid="server-icon-seq-s0"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="server-icon-seq-s1"]')?.textContent).toBe('3');
    expect(container.querySelector('[data-testid="server-icon-seq-s2"]')?.textContent).toBe('4');
    expect(container.querySelector('[data-testid="server-icon-seq-s3"]')?.textContent).toBe('5');

    // Folded servers still receive no sequence badge and shift remaining servers cleanly starting at 2
    rerender(<ServerIconBar {...props} foldedServerIds={new Set(['s1'])} foldedOpen workspaceAggregateActive />);
    expect(container.querySelector('[data-testid="server-icon-seq-workspace"]')?.textContent).toBe('1');
    expect(container.querySelector('[data-testid="server-icon-seq-s0"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="server-icon-seq-s1"]')).toBeNull();
    expect(container.querySelector('[data-testid="server-icon-seq-s2"]')?.textContent).toBe('3');
    expect(container.querySelector('[data-testid="server-icon-seq-s3"]')?.textContent).toBe('4');
  });

  it('renders the + add-server button at the bottom of the server group (after folded servers, before utility buttons) and even when 0 or all servers are folded', () => {
    const onAddServer = vi.fn();
    const onDownloads = vi.fn();
    const onSettings = vi.fn();
    const onHome = vi.fn();
    const { container, rerender } = render(
      <ServerIconBar
        servers={[server('a', 'vm-124'), server('b', 'vm-125')]}
        activeServerId="a"
        foldedServerIds={new Set(['b'])}
        foldedOpen
        onToggleFolded={() => {}}
        onSelectServer={() => {}}
        onAddServer={onAddServer}
        onDownloads={onDownloads}
        onSettings={onSettings}
        onHome={onHome}
      />,
    );

    const buttons = [...container.querySelectorAll('button.server-icon')];
    const addIdx = buttons.findIndex((b) => b.getAttribute('data-testid') === 'server-icon-add-api-key');
    const foldedServerIdx = buttons.findIndex((b) => b.getAttribute('aria-label') === 'vm-125');
    const dlIdx = buttons.findIndex((b) => b.getAttribute('data-testid') === 'server-icon-downloads');
    expect(addIdx).toBeGreaterThan(-1);
    expect(addIdx).toBe(foldedServerIdx + 1);
    expect(dlIdx).toBe(addIdx + 1);
    const addBtn = buttons[addIdx] as HTMLButtonElement;
    expect(addBtn.textContent?.trim()).toBe('+');
    expect(addBtn.getAttribute('title')).toBe('sidebar.add_server_api_key');
    expect(addBtn.getAttribute('aria-label')).toBe('sidebar.add_server_api_key');

    fireEvent.click(addBtn);
    expect(onAddServer).toHaveBeenCalledTimes(1);

    // 0 servers boundary
    rerender(
      <ServerIconBar
        servers={[]}
        activeServerId={null}
        onSelectServer={() => {}}
        onAddServer={onAddServer}
        onHome={onHome}
      />,
    );
    const emptyAddBtn = container.querySelector('[data-testid="server-icon-add-api-key"]') as HTMLButtonElement;
    expect(emptyAddBtn).toBeTruthy();
    fireEvent.click(emptyAddBtn);
    expect(onAddServer).toHaveBeenCalledTimes(2);
  });
});
