/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineListItem } from '../src/api/machines.js';
import { VERIFICATION_MACHINE_KINDS } from '@shared/verification-machine.js';
import { SERVER_REMARK_MAX_CHARS } from '@shared/server-remark.js';

if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: () => {}, writable: true, configurable: true });
}

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const mockVerificationProfiles = [
  {
    id: 'vm-1',
    alias: 'GPU Verify',
    kind: VERIFICATION_MACHINE_KINDS.CONTROLLED_NODE,
    target: '1000000001',
    scope: 'user',
    enabled: true,
    lastVerificationStatus: 'verified',
  },
];

let activeMachineList: MachineListItem[] = [
  {
    serverId: 'srv-1',
    nodeId: '1000000001',
    refName: 'gpu-1',
    displayName: 'GPU Box',
    remark: '训练主力机不要重启',
    os: 'linux',
    online: true,
    execEnabled: true,
  },
  {
    serverId: 'srv-2',
    nodeId: '1000000002',
    refName: 'mac-2',
    displayName: 'Mac Mini',
    remark: 'iOS真机打包节点',
    os: 'darwin',
    online: true,
    execEnabled: true,
  },
];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, string>) =>
      opts?.name ? `${k}:${opts.name}` : opts?.defaultValue ?? k,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/hooks/useMachines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/hooks/useMachines.js')>();
  return {
    ...orig,
    useMachines: (query?: string) => ({
      machines: activeMachineList,
      filtered: orig.filterMachines(activeMachineList, query),
      loaded: true,
      loading: false,
      error: null,
      stale: false,
      refetch: vi.fn(async () => activeMachineList),
    }),
  };
});

vi.mock('../src/hooks/useAliases.js', () => ({
  useAliases: () => ({
    aliases: [],
    filtered: [],
    loaded: true,
    loading: false,
    error: null,
    create: vi.fn(),
    remove: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock('../src/api/verification-machines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/api/verification-machines.js')>();
  return {
    ...orig,
    listVerificationMachines: vi.fn(async () => mockVerificationProfiles),
    setVerificationMachine: vi.fn(),
  };
});

vi.mock('../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { custom: [] } }),
}));

import { ServerList } from '../src/components/ServerList.js';
import { ServerContextMenu, EditServerRemarkDialog } from '../src/components/ServerContextMenu.js';
import { ServerIconBar } from '../src/components/ServerIconBar.js';
import { MobileServerMenuItem } from '../src/components/MobileServerMenuItem.js';
import { MobileRemoteDesktopMenuList } from '../src/components/MobileRemoteDesktopMenuList.js';
import { ControlledNodeMachineMenu } from '../src/components/ControlledNodeMachineMenu.js';
import { AtPicker } from '../src/components/AtPicker.js';
import { QuickInputPanel } from '../src/components/QuickInputPanel.js';
import { MachineSelect, MachineTargets } from '../src/components/MachinePicker.js';
import { useDaemonMachines } from '../src/hooks/useDaemonMachines.js';
import { projectUnifiedServerList } from '../src/unified-server-projection.js';
import { buildPinnedMachineEntries } from '../src/util/machine-targets.js';
import { filterMachines } from '../src/hooks/useMachines.js';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('server and controlled-node remark UI, CSS, and i18n contracts', () => {
  it('defines all remark translation keys in every locale file', () => {
    const requiredServerKeys = [
      'add_remark',
      'edit_remark',
      'edit_remark_title',
      'remark_label',
      'remark_placeholder',
      'remark_invalid',
      'remark_failed',
      'remark_clear',
    ];
    const requiredControlledKeys = [
      'edit_remark',
      'remark_label',
      'remark_placeholder',
      'remark_invalid',
      'remark_clear',
    ];

    for (const locale of LOCALES) {
      const json = JSON.parse(
        readFileSync(resolve(WEB_ROOT, `src/i18n/locales/${locale}.json`), 'utf8'),
      ) as {
        server?: Record<string, string>;
        controlled_nodes?: Record<string, string>;
      };
      for (const key of requiredServerKeys) {
        expect(typeof json.server?.[key], `${locale} missing server.${key}`).toBe('string');
        expect(json.server![key]!.trim().length, `${locale} empty server.${key}`).toBeGreaterThan(0);
      }
      for (const key of requiredControlledKeys) {
        expect(typeof json.controlled_nodes?.[key], `${locale} missing controlled_nodes.${key}`).toBe('string');
        expect(json.controlled_nodes![key]!.trim().length, `${locale} empty controlled_nodes.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('enforces single-line ellipsis truncation CSS across remark subtitle surfaces', () => {
    const css = readFileSync(resolve(WEB_ROOT, 'src/styles.css'), 'utf8');
    const wallCss = readFileSync(resolve(WEB_ROOT, 'src/components/remote-desktop-workspace.css'), 'utf8');

    const subtitleRule = css.match(/\.server-remark-subtitle\s*\{[^}]*\}/)?.[0] ?? '';
    expect(subtitleRule).toContain('white-space: nowrap');
    expect(subtitleRule).toContain('overflow: hidden');
    expect(subtitleRule).toContain('text-overflow: ellipsis');
    expect(subtitleRule).toContain('min-width: 0');

    expect(css).toContain('.mobile-server-menu-remark {');
    expect(css).toContain('.mobile-server-menu-remote-remark {');
    expect(css).toContain('.target-machine-row-remark {');
    expect(css).toContain('.controlled-node-quick-remark {');
    expect(css).toContain('.qp-machine-remark {');
    expect(css).toContain('.capability-machine-target-remark {');
    expect(css).toContain('.capability-machine-target-name {');
    expect(wallCss).toContain('.remote-desktop-wall-picker-main {');
  });

  it('renders, edits, validates (20 codepoints), and clears server remarks in ServerList', async () => {
    const onUpdateRemark = vi.fn(async () => {});
    const servers = [
      { id: 'srv-1', name: 'Prod Box', remark: '杭州主集群节点', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1, isOwner: true },
    ];
    const { container } = render(
      <ServerList
        servers={servers}
        onSelectServer={vi.fn()}
        onUpdateRemark={onUpdateRemark}
      />,
    );

    const sub = container.querySelector('[data-testid="server-remark-srv-1"]') as HTMLElement;
    expect(sub.textContent).toBe('杭州主集群节点');
    expect(sub.getAttribute('title')).toBe('杭州主集群节点');
    expect(sub.classList.contains('server-remark-subtitle')).toBe(true);

    fireEvent.click(container.querySelector('[data-testid="edit-server-remark-srv-1"]')!);
    const input = container.querySelector('.dashboard-server-remark-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: '123456789012345678901' } });
    fireEvent.click(container.querySelector('[data-testid="save-server-remark-srv-1"]')!);
    expect(container.querySelector('.dashboard-server-remark-error')?.textContent).toBe('server.remark_invalid');
    expect(onUpdateRemark).not.toHaveBeenCalled();

    const cjk20 = '一二三四五六七八九十一二三四五六七八九十';
    expect([...cjk20]).toHaveLength(SERVER_REMARK_MAX_CHARS);
    fireEvent.input(input, { target: { value: cjk20 } });
    fireEvent.click(container.querySelector('[data-testid="save-server-remark-srv-1"]')!);
    await waitFor(() => expect(onUpdateRemark).toHaveBeenCalledWith(servers[0], cjk20));

    // Reopen and clear to null.
    fireEvent.click(container.querySelector('[data-testid="edit-server-remark-srv-1"]')!);
    fireEvent.click(container.querySelector('[data-testid="clear-server-remark-srv-1"]')!);
    await waitFor(() => expect(onUpdateRemark).toHaveBeenCalledWith(servers[0], null));

    // IME composition keys (isComposing / keyCode 229) must not submit or dismiss inline remark editor.
    onUpdateRemark.mockClear();
    fireEvent.click(container.querySelector('[data-testid="edit-server-remark-srv-1"]')!);
    const imeInput = container.querySelector('.dashboard-server-remark-input') as HTMLInputElement;
    fireEvent.input(imeInput, { target: { value: '中文输入' } });
    fireEvent.keyDown(imeInput, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(imeInput, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(imeInput, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(imeInput, { key: 'Escape', keyCode: 229 });
    expect(onUpdateRemark).not.toHaveBeenCalled();
    expect(container.querySelector('.dashboard-server-remark-input')).not.toBeNull();
    // Deliberate non-composing Enter saves.
    fireEvent.keyDown(imeInput, { key: 'Enter' });
    await waitFor(() => expect(onUpdateRemark).toHaveBeenCalledWith(servers[0], '中文输入'));
  });

  it('supports owner Edit remark action in ServerContextMenu and EditServerRemarkDialog', async () => {
    const onEditRemark = vi.fn();
    const { container, rerender } = render(
      <ServerContextMenu
        x={10}
        y={10}
        pinned={false}
        onTogglePin={vi.fn()}
        onEditRemark={onEditRemark}
        onClose={vi.fn()}
      />,
    );
    const ctxBtn = container.querySelector('[data-testid="server-ctx-edit-remark"]') as HTMLButtonElement | null;
    expect(ctxBtn).not.toBeNull();
    fireEvent.click(ctxBtn!);
    expect(onEditRemark).toHaveBeenCalledTimes(1);

    rerender(
      <ServerContextMenu
        x={10}
        y={10}
        pinned={false}
        onTogglePin={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(container.querySelector('[data-testid="server-ctx-edit-remark"]')).toBeNull();

    const onConfirm = vi.fn(async () => {});
    const dialogView = render(
      <EditServerRemarkDialog
        serverName="Alpha"
        initialRemark="old"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );
    const input = dialogView.container.querySelector('input') as HTMLInputElement;
    // 20 emoji codepoints valid, 21 invalid.
    fireEvent.input(input, { target: { value: '🚀'.repeat(21) } });
    const submitBtn = dialogView.container.querySelector('.ask-btn-submit') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    const emoji20 = '🚀'.repeat(20);
    fireEvent.input(input, { target: { value: emoji20 } });
    expect(submitBtn.disabled).toBe(false);
    fireEvent.submit(dialogView.container.querySelector('form')!);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(emoji20));

    fireEvent.click(dialogView.container.querySelector('[data-testid="edit-server-remark-clear"]')!);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(null));

    // Dialog ignores IME Escape without cancelling.
    const onCancel = vi.fn();
    const imeDialog = render(
      <EditServerRemarkDialog
        serverName="Alpha"
        initialRemark="old"
        onConfirm={vi.fn(async () => {})}
        onCancel={onCancel}
      />,
    );
    const imeForm = imeDialog.container.querySelector('form')!;
    fireEvent.keyDown(imeForm, { key: 'Escape', keyCode: 229 });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(imeForm, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('projects remarks through ServerIconBar, MobileServerMenuItem, MobileRemoteDesktopMenuList, and ControlledNodeMachineMenu', () => {
    const unified = projectUnifiedServerList(
      [{ id: 'srv-1', name: 'Prod Box', remark: '生产节点A', status: 'online', lastHeartbeatAt: Date.now(), createdAt: 1 }],
      [],
      new Set(['srv-1']),
    );
    expect(unified[0]?.remark).toBe('生产节点A');

    const iconBar = render(<ServerIconBar servers={unified} activeServerId="srv-1" onSelectServer={vi.fn()} />);
    const iconBtn = iconBar.container.querySelector('.server-icon-server') as HTMLButtonElement;
    expect(iconBtn.getAttribute('title')).toBe('Prod Box — 生产节点A');
    expect(iconBtn.getAttribute('aria-label')).toBe('Prod Box — 生产节点A');

    const mobileItem = render(
      <MobileServerMenuItem
        server={unified[0]!}
        presence="online"
        pushEnabled={true}
        onClick={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );
    const mobileSub = mobileItem.container.querySelector('.mobile-server-menu-remark') as HTMLElement;
    expect(mobileSub.textContent).toBe('生产节点A');
    expect(mobileSub.getAttribute('title')).toBe('生产节点A');
    expect(mobileSub.classList.contains('server-remark-subtitle')).toBe(true);

    const mobileRd = render(<MobileRemoteDesktopMenuList onSelect={vi.fn()} />);
    const rdSub = mobileRd.container.querySelector('.mobile-server-menu-remote-remark') as HTMLElement;
    expect(rdSub.textContent).toBe('训练主力机不要重启');
    expect(rdSub.getAttribute('title')).toBe('训练主力机不要重启');

    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    try {
      render(
        <ControlledNodeMachineMenu
          anchorRef={{ current: anchor }}
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
        />,
      );
      const quickSub = document.body.querySelector('.controlled-node-quick-remark') as HTMLElement | null;
      expect(quickSub?.textContent).toBe('训练主力机不要重启');
      expect(quickSub?.getAttribute('title')).toBe('训练主力机不要重启');
    } finally {
      anchor.remove();
    }
  });

  it('shows single-line remark subtitles and filters by remark in AtPicker, QuickInputPanel, and pinned entries', async () => {
    expect(filterMachines(activeMachineList, '训练主力机').map((m) => m.serverId)).toEqual(['srv-1']);
    const pinnedMatch = buildPinnedMachineEntries({
      isPcApp: true,
      localNodeStatus: {
        installed: true,
        running: true,
        nodeId: '1000000001',
        localBoundServerId: null,
        boundToDifferentServer: false,
        identityServerOrigin: null,
        canInstallThisComputer: false,
      } as any,
      serverId: null,
      serverName: null,
      machines: activeMachineList,
      query: '训练主力机',
    });
    expect(pinnedMatch.pinned).toHaveLength(1);

    const onSelectMachine = vi.fn();
    const atView = render(
      <AtPicker
        query=""
        sessions={[]}
        rootSession="deck_app_brain"
        wsClient={{ connected: true, send: vi.fn(), onMessage: vi.fn(() => () => {}) }}
        onSelectFile={vi.fn()}
        onSelectAgent={vi.fn()}
        onSelectDelegateAgent={vi.fn()}
        onSelectMachine={onSelectMachine}
        onClose={vi.fn()}
        visible={true}
      />,
    );
    const categoryDivs = Array.from(atView.container.querySelectorAll('.at-picker div'));
    const machineCategoryRow = categoryDivs.find((d) =>
      d.textContent?.includes('machine.category_desc')
      && !categoryDivs.some((other) => other !== d && d.contains(other)),
    )!;
    fireEvent.click(machineCategoryRow);
    await waitFor(() => expect(atView.container.textContent).toContain('训练主力机不要重启'));
    const atSub = atView.container.querySelector('.at-picker .server-remark-subtitle') as HTMLElement;
    expect(atSub.style.whiteSpace).toBe('nowrap');
    expect(atSub.style.textOverflow).toBe('ellipsis');
    expect(atSub.style.overflow).toBe('hidden');
    fireEvent.click(atSub);
    expect(onSelectMachine).toHaveBeenCalledWith('1000000001', 'GPU Box');

    const onInsertMachine = vi.fn();
    const qpView = render(
      <QuickInputPanel
        open={true}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude"
        sessionName="deck_app_brain"
        data={{ commands: [], phrases: [], history: [] } as any}
        loaded={true}
        machines={activeMachineList}
        onInsertMachine={onInsertMachine}
        projectKey="proj-1"
        onInsertVerificationMachine={vi.fn()}
      />,
    );
    const tabs = Array.from(document.body.querySelectorAll('.qp-tab')) as HTMLButtonElement[];
    const machinesTab = tabs.find((b) => b.textContent?.includes('quick_input.tab_machines'))!;
    await act(async () => { fireEvent.click(machinesTab); });
    const qpSub = document.body.querySelector('.qp-machine-remark') as HTMLElement;
    expect(qpSub.textContent).toBe('训练主力机不要重启');
    expect(qpSub.getAttribute('title')).toBe('训练主力机不要重启');
    fireEvent.click(qpSub.closest('button')!);
    expect(onInsertMachine).toHaveBeenCalledWith('1000000001', 'GPU Box');

    const verificationTab = tabs.find((b) => b.textContent?.includes('quick_input.tab_verification'))!;
    await act(async () => { fireEvent.click(verificationTab); });
    await waitFor(() => {
      const vmSub = document.body.querySelector('.qp-machine-remark') as HTMLElement | null;
      expect(vmSub?.textContent).toBe('训练主力机不要重启');
    });

    // Also verify the "Add verification target -> Controlled node" source list renders remark subtitle.
    const addBtn = Array.from(document.body.querySelectorAll('.qp-toolbar-btn'))
      .find((b) => b.textContent?.includes('quick_input.verification_add')) as HTMLButtonElement;
    await act(async () => { fireEvent.click(addBtn); });
    const sourceNodeTab = Array.from(document.body.querySelectorAll('.qp-verification-source-tabs [role="tab"]'))
      .find((b) => b.textContent?.includes('quick_input.tab_machines')) as HTMLButtonElement;
    await act(async () => { fireEvent.click(sourceNodeTab); });
    await waitFor(() => {
      const srcSub = document.body.querySelector('.qp-verification-source-list .qp-machine-remark') as HTMLElement | null;
      expect(srcSub?.textContent).toBe('训练主力机不要重启');
    });
  });

  it('renders single-line remarks in MachineSelect / MachineTargets and carries remark in useDaemonMachines', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({
        servers: [
          { id: 'daemon-1', name: 'Core Build', remark: '核心编译节点', status: 'online', lastHeartbeatAt: Date.now() },
          { id: 'daemon-2', name: 'Backup Node', remark: '容灾备份机', status: 'offline', lastHeartbeatAt: 1 },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    function Harness() {
      const { machines } = useDaemonMachines();
      return (
        <div>
          <MachineSelect machines={machines} value={machines[0]?.id} onChange={vi.fn()} label="Machine" />
          <MachineTargets machines={machines} targets={new Set(['daemon-1'])} onToggle={vi.fn()} legend="Targets" />
        </div>
      );
    }

    try {
      const view = render(<Harness />);
      await waitFor(() => {
        const options = Array.from(view.container.querySelectorAll('option'));
        expect(options).toHaveLength(2);
        expect(options[0]!.textContent).toBe('Core Build — 核心编译节点');
        expect(options[1]!.textContent).toBe('sharedContext.management.agentSkills.machineOffline:Backup Node — 容灾备份机');
        expect(options[1]!.getAttribute('title')).toBe('Backup Node — 容灾备份机');

        const targetSubs = Array.from(view.container.querySelectorAll('.capability-machine-target-remark')) as HTMLElement[];
        expect(targetSubs.map((el) => el.textContent)).toEqual(['核心编译节点', '容灾备份机']);
        expect(targetSubs[0]!.classList.contains('server-remark-subtitle')).toBe(true);
        expect(targetSubs[0]!.getAttribute('title')).toBe('核心编译节点');
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
