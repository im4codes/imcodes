/**
 * The Agent Skills tab: lists one machine's ~/.agents/skills and runs the
 * skills CLI on as many machines as the person ticks, reporting each.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/preact';
import { AGENT_SKILLS_FEATURED_CATALOG } from '@shared/agent-skills.js';
import { SUPPORTED_LOCALES } from '../../src/i18n/locales/index.js';

const NOW = Date.now();
const SERVERS = [
  { id: 'mac', name: 'mini-2', status: 'online', lastHeartbeatAt: NOW },
  { id: 'linux', name: 'vm-124', status: 'online', lastHeartbeatAt: NOW },
  { id: 'gone', name: 'old-box', status: 'offline', lastHeartbeatAt: 0 },
];

const defaultListAgentSkills = async (_serverId: string) => [
  { name: 'wecomcli-doc', description: 'WeCom docs', source: 'WeComTeam/wecom-cli', missingBins: ['wecom-cli'] },
];
const defaultRunAgentSkills = async (serverId: string, _request: unknown) => (
  serverId === 'linux'
    ? { ok: false, error: 'cli_failed', output: 'git clone failed' }
    : { ok: true, output: 'Installed', skills: [{ name: 'wecomcli-doc', description: 'WeCom docs' }, { name: 'fresh', description: 'new' }] }
);

const listAgentSkills = vi.fn(defaultListAgentSkills);
const searchDirectory = vi.fn(async (_query: string) => [
  { name: 'pdf', source: 'anthropics/skills', installs: 198154 },
  { name: 'pdf', source: 'openai/skills', installs: 12547 },
]);
const auditSkills = vi.fn(async (_source: string, _skills: string[]) => ({
  pdf: [
    { auditor: 'socket', risk: 'safe', score: 90 },
    { auditor: 'snyk', risk: 'medium' },
  ],
}));
const runAgentSkills = vi.fn(defaultRunAgentSkills);

const apiFetch = vi.fn(async () => ({ servers: SERVERS }));

vi.mock('../../src/api.js', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  apiFetch: (...args: unknown[]) => apiFetch(...(args as [])),
}));
vi.mock('../../src/api/agent-skills.js', () => ({
  listAgentSkills: (serverId: string) => listAgentSkills(serverId),
  runAgentSkills: (serverId: string, request: unknown) => runAgentSkills(serverId, request),
  searchAgentSkillsDirectory: (query: string) => searchDirectory(query),
  auditAgentSkills: (source: string, skills: string[]) => auditSkills(source, skills),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

const { AgentSkillsPanel } = await import('../../src/components/AgentSkillsPanel.js');

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async () => ({ servers: SERVERS }));
  listAgentSkills.mockReset();
  listAgentSkills.mockImplementation(defaultListAgentSkills);
  runAgentSkills.mockReset();
  runAgentSkills.mockImplementation(defaultRunAgentSkills);
  searchDirectory.mockClear();
  auditSkills.mockClear();
});
afterEach(() => cleanup());

describe('AgentSkillsPanel', () => {
  it('lists the skills in the machine\'s ~/.agents/skills', async () => {
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    expect(await screen.findByText('wecomcli-doc')).toBeDefined();
    expect(screen.getByText('WeCom docs')).toBeDefined();
    expect(listAgentSkills).toHaveBeenCalledWith('mac');
  });

  it('installs on every ticked online machine and reports each on its own', async () => {
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');
    // Only online machines can be ticked.
    const linux = await screen.findByRole('checkbox', { name: 'vm-124' });
    expect(screen.queryByRole('checkbox', { name: 'old-box' })).toBeNull();
    // The machine on screen starts ticked.
    expect((screen.getByRole('checkbox', { name: 'mini-2' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(linux);

    fireEvent.input(screen.getByLabelText('sharedContext.management.agentSkills.sourceLabel'), { target: { value: 'WeComTeam/wecom-cli' } });
    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.install'));

    await waitFor(() => expect(runAgentSkills).toHaveBeenCalledTimes(2));
    expect(runAgentSkills).toHaveBeenCalledWith('mac', { action: 'add', source: 'WeComTeam/wecom-cli' });
    expect(runAgentSkills).toHaveBeenCalledWith('linux', { action: 'add', source: 'WeComTeam/wecom-cli' });
    const results = await screen.findByTestId('agent-skills-results');
    expect(results.textContent).toContain('sharedContext.management.agentSkills.done');
    expect(results.textContent).toContain('sharedContext.management.agentSkills.errors.cli_failed');
    // The machine on screen shows its skills after the run.
    expect(await screen.findByText('fresh')).toBeDefined();
  });

  it('will not install from a source that is not owner/repo or https', async () => {
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');
    fireEvent.input(screen.getByLabelText('sharedContext.management.agentSkills.sourceLabel'), { target: { value: '--all' } });
    const button = screen.getByText('sharedContext.management.agentSkills.install').closest('button')!;
    expect(button.disabled).toBe(true);
    expect(screen.getByText('sharedContext.management.agentSkills.sourceInvalid')).toBeDefined();
    fireEvent.click(button);
    expect(runAgentSkills).not.toHaveBeenCalled();
  });

  it('removes one skill from the machine on screen, after confirmation', async () => {
    const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(true);
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');
    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.remove'));
    await waitFor(() => expect(runAgentSkills).toHaveBeenCalledWith('mac', { action: 'remove', names: ['wecomcli-doc'] }));
    expect(confirm).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });

  it('warns when a skill needs a command the machine does not have', async () => {
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    const warning = await screen.findByTestId('agent-skill-missing-wecomcli-doc');
    expect(warning.textContent).toContain('"bins":"wecom-cli"');
  });

  it('searches skills.sh, shows the audits, and installs just that skill on the ticked machines', async () => {
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'vm-124' }));

    fireEvent.input(screen.getByLabelText('sharedContext.management.agentSkills.searchLabel'), { target: { value: 'npx skills find pdf' } });
    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.search'));
    const found = await screen.findByTestId('agent-skills-search-results');
    expect(searchDirectory).toHaveBeenCalledWith('pdf');
    expect(found.textContent).toContain('anthropics/skills');

    fireEvent.click(found.querySelector('button')!);
    const verdicts = await screen.findByTestId('agent-skills-audit');
    expect(auditSkills).toHaveBeenCalledWith('anthropics/skills', ['pdf']);
    expect(verdicts.textContent).toContain('Socket');
    expect(verdicts.textContent).toContain('sharedContext.management.agentSkills.risk.medium');

    const selected = screen.getByTestId('agent-skills-selected');
    fireEvent.click(selected.querySelector('button')!);
    await waitFor(() => expect(runAgentSkills).toHaveBeenCalledTimes(2));
    for (const machine of ['mac', 'linux']) {
      expect(runAgentSkills).toHaveBeenCalledWith(machine, { action: 'add', source: 'anthropics/skills', names: ['pdf'] });
    }
  });

  it('says skills.sh is unavailable instead of failing, and installing by source still works', async () => {
    searchDirectory.mockRejectedValueOnce(new Error('502'));
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');
    fireEvent.input(screen.getByLabelText('sharedContext.management.agentSkills.searchLabel'), { target: { value: 'pdf' } });
    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.search'));
    expect(await screen.findByText('sharedContext.management.agentSkills.directoryUnavailable')).toBeDefined();
    fireEvent.input(screen.getByLabelText('sharedContext.management.agentSkills.sourceLabel'), { target: { value: 'owner/repo' } });
    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.install'));
    await waitFor(() => expect(runAgentSkills).toHaveBeenCalledWith('mac', { action: 'add', source: 'owner/repo' }));
  });

  it('reloads skills for the active machine on refreshSignal without resetting machine or search state, and skips request when no machine is selected', async () => {
    const view = render(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 0 }));
    await screen.findByText('wecomcli-doc');
    expect(listAgentSkills).toHaveBeenCalledTimes(1);
    expect(listAgentSkills).toHaveBeenLastCalledWith('mac');

    const machineSelect = await screen.findByLabelText('sharedContext.management.agentSkills.machineLabel') as HTMLSelectElement;
    await screen.findByRole('option', { name: 'vm-124' });
    machineSelect.value = 'linux';
    fireEvent(machineSelect, new Event('change', { bubbles: true }));
    await waitFor(() => expect(listAgentSkills).toHaveBeenCalledWith('linux'));

    const searchInput = screen.getByLabelText('sharedContext.management.agentSkills.searchLabel') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: 'pdf' } });

    listAgentSkills.mockClear();
    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 1 }));
    await waitFor(() => expect(listAgentSkills).toHaveBeenCalledTimes(1));
    expect(listAgentSkills).toHaveBeenCalledWith('linux');
    expect(machineSelect.value).toBe('linux');
    expect(searchInput.value).toBe('pdf');

    view.unmount();
    listAgentSkills.mockClear();
    const emptyView = render(h(AgentSkillsPanel, { refreshSignal: 0 }));
    emptyView.rerender(h(AgentSkillsPanel, { refreshSignal: 1 }));
    await waitFor(() => expect(listAgentSkills).not.toHaveBeenCalled());
  });

  it('ignores stale concurrent refresh and machine-switch rejections/responses after a newer load settles', async () => {
    const view = render(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 0 }));
    await screen.findByText('wecomcli-doc');

    let rejectFirst!: (err: Error) => void;
    const firstPending = new Promise<Awaited<ReturnType<typeof listAgentSkills>>>((_res, rej) => {
      rejectFirst = rej;
    });
    let resolveSecond!: (rows: Awaited<ReturnType<typeof listAgentSkills>>) => void;
    const secondPending = new Promise<Awaited<ReturnType<typeof listAgentSkills>>>((res) => {
      resolveSecond = res;
    });

    listAgentSkills
      .mockReturnValueOnce(firstPending)
      .mockReturnValueOnce(secondPending);

    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 1 }));
    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 2 }));

    resolveSecond([{ name: 'fresh-skill', description: 'Latest skills list' }]);
    expect(await screen.findByText('fresh-skill')).toBeDefined();

    rejectFirst(new Error('500'));
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('fresh-skill')).toBeDefined();
    expect(screen.queryByText('sharedContext.management.agentSkills.loadFailed')).toBeNull();

    // Also verify a pending machine-A load cannot overwrite a newer machine-B result.
    let rejectOldMachine!: (err: Error) => void;
    const oldMachinePending = new Promise<Awaited<ReturnType<typeof listAgentSkills>>>((_res, rej) => {
      rejectOldMachine = rej;
    });
    listAgentSkills
      .mockReturnValueOnce(oldMachinePending)
      .mockResolvedValueOnce([{ name: 'linux-skill', description: 'On linux' }]);

    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 3 }));
    const machineSelect = await screen.findByLabelText('sharedContext.management.agentSkills.machineLabel') as HTMLSelectElement;
    await screen.findByRole('option', { name: 'vm-124' });
    machineSelect.value = 'linux';
    fireEvent(machineSelect, new Event('change', { bubbles: true }));

    expect(await screen.findByText('linux-skill')).toBeDefined();

    rejectOldMachine(new Error('stale machine failed'));
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('linux-skill')).toBeDefined();
    expect(screen.queryByText('sharedContext.management.agentSkills.loadFailed')).toBeNull();
  });

  it('settles loading and updated skills when Update All completes ahead of an overlapping refresh, and does not clobber another machine switched mid-run', async () => {
    const view = render(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 0 }));
    await screen.findByText('wecomcli-doc');

    let resolveUpdate!: (res: Awaited<ReturnType<typeof runAgentSkills>>) => void;
    const pendingUpdate = new Promise<Awaited<ReturnType<typeof runAgentSkills>>>((res) => {
      resolveUpdate = res;
    });
    let resolveRefresh!: (rows: Awaited<ReturnType<typeof listAgentSkills>>) => void;
    const pendingRefresh = new Promise<Awaited<ReturnType<typeof listAgentSkills>>>((res) => {
      resolveRefresh = res;
    });

    runAgentSkills.mockReturnValueOnce(pendingUpdate);
    listAgentSkills.mockReturnValueOnce(pendingRefresh);

    // Overlap Update All with a concurrent hero refresh on the same machine.
    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.updateAll'));
    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 1 }));
    expect(screen.getByText('common.loading')).toBeDefined();

    // Update All completes first with fresh skills; loading must settle immediately and stale refresh must not overwrite.
    resolveUpdate({
      ok: true,
      output: 'Updated',
      skills: [{ name: 'updated-skill', description: 'From update' }],
    });
    expect(await screen.findByText('updated-skill')).toBeDefined();
    expect(screen.queryByText('common.loading')).toBeNull();

    resolveRefresh([{ name: 'stale-refresh-skill', description: 'Stale' }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByText('updated-skill')).toBeDefined();
    expect(screen.queryByText('stale-refresh-skill')).toBeNull();
    expect(screen.queryByText('common.loading')).toBeNull();

    // Now start an action on mac (including empty-skills result), switch to linux while pending -> mac result must not clobber linux.
    let resolveMacAction!: (res: Awaited<ReturnType<typeof runAgentSkills>>) => void;
    const pendingMacAction = new Promise<Awaited<ReturnType<typeof runAgentSkills>>>((res) => {
      resolveMacAction = res;
    });
    runAgentSkills.mockReturnValueOnce(pendingMacAction);
    listAgentSkills.mockResolvedValueOnce([{ name: 'linux-active-skill', description: 'Linux list' }]);

    fireEvent.click(screen.getByText('sharedContext.management.agentSkills.updateAll'));
    const machineSelect = await screen.findByLabelText('sharedContext.management.agentSkills.machineLabel') as HTMLSelectElement;
    await screen.findByRole('option', { name: 'vm-124' });
    machineSelect.value = 'linux';
    fireEvent(machineSelect, new Event('change', { bubbles: true }));
    expect(await screen.findByText('linux-active-skill')).toBeDefined();

    const linuxCallsAfterSwitch = listAgentSkills.mock.calls.length;
    resolveMacAction({ ok: true, output: 'Done on mac' });
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('linux-active-skill')).toBeDefined();
    expect(listAgentSkills.mock.calls.length).toBe(linuxCallsAfterSwitch);
    expect(screen.queryByText('common.loading')).toBeNull();
  });

  it('renders featured catalog, filters by category, shows installed badges without source conflicts, and installs one featured skill on ticked machines', async () => {
    listAgentSkills.mockResolvedValueOnce([
      { name: 'docx', description: 'Word', source: 'anthropics/skills' },
      { name: 'pdf', description: 'Other PDF', source: 'openai/skills' },
      { name: 'research', description: 'Manual research without lock source' },
    ]);

    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    const featured = await screen.findByTestId('agent-skills-featured');
    expect(featured).toBeDefined();
    expect(featured.querySelectorAll('.agent-skills-featured-card')).toHaveLength(14);

    // Installed badge honors both name and non-conflicting source.
    expect(screen.getByTestId('agent-skill-featured-installed-docx')).toBeDefined();
    expect(screen.getByTestId('agent-skill-featured-installed-research')).toBeDefined();
    expect(screen.queryByTestId('agent-skill-featured-installed-pdf')).toBeNull();

    // Category tabs filter rendered cards.
    fireEvent.click(screen.getByTestId('agent-skills-featured-tab-automation'));
    expect(featured.querySelectorAll('.agent-skills-featured-card')).toHaveLength(3);
    expect(screen.getByTestId('agent-skill-featured-agent-browser')).toBeDefined();
    expect(screen.getByTestId('agent-skill-featured-playwright-cli')).toBeDefined();
    expect(screen.getByTestId('agent-skill-featured-ego-browser')).toBeDefined();

    fireEvent.click(screen.getByTestId('agent-skills-featured-tab-engineering'));
    expect(featured.querySelectorAll('.agent-skills-featured-card')).toHaveLength(4);

    fireEvent.click(screen.getByTestId('agent-skills-featured-tab-design'));
    expect(featured.querySelectorAll('.agent-skills-featured-card')).toHaveLength(3);

    fireEvent.click(screen.getByTestId('agent-skills-featured-tab-all'));
    expect(featured.querySelectorAll('.agent-skills-featured-card')).toHaveLength(14);

    // Tick second machine and one-click install a single featured skill.
    fireEvent.click(await screen.findByRole('checkbox', { name: 'vm-124' }));
    fireEvent.click(screen.getByTestId('agent-skill-featured-install-agent-browser'));
    await waitFor(() => expect(runAgentSkills).toHaveBeenCalledTimes(2));
    expect(runAgentSkills).toHaveBeenCalledWith('mac', {
      action: 'add',
      source: 'vercel-labs/agent-browser',
      names: ['agent-browser'],
    });
    expect(runAgentSkills).toHaveBeenCalledWith('linux', {
      action: 'add',
      source: 'vercel-labs/agent-browser',
      names: ['agent-browser'],
    });
  });

  it('batch-installs across sources sequentially per machine and concurrently across machines, handling partial failure and busy/target guards', async () => {
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'vm-124' }));

    // Quick-tick Office suite (4 skills) + an extra skill from a different source (agent-browser).
    fireEvent.click(screen.getByTestId('agent-skills-featured-select-office'));
    const browserCheckbox = screen.getByLabelText(
      /sharedContext\.management\.agentSkills\.featured\.checkboxLabel.*"name":"agent-browser"/,
    ) as HTMLInputElement;
    fireEvent.click(browserCheckbox);

    const batchButton = screen.getByTestId('agent-skills-featured-batch-install') as HTMLButtonElement;
    expect(batchButton.textContent).toContain('"count":5');
    expect(batchButton.textContent).toContain('"machines":2');

    // Control per-machine requests to prove:
    // 1. mac's 2nd source does NOT fire before mac's 1st source settles (no same-machine BUSY collision).
    // 2. linux starts concurrently while mac's 1st source is still pending.
    // 3. Partial failure on linux group 1 still runs linux group 2 and reports all results.
    const macCalls: unknown[] = [];
    const linuxCalls: unknown[] = [];
    let resolveMacFirst!: (val: { ok: boolean; output: string; skills: Array<{ name: string; description: string; source?: string }> }) => void;
    let resolveLinuxFirst!: (val: { ok: boolean; error: string; output: string }) => void;

    runAgentSkills.mockImplementation((serverId: string, req: unknown) => {
      if (serverId === 'mac') {
        macCalls.push(req);
        if (macCalls.length === 1) {
          return new Promise((res) => { resolveMacFirst = res; });
        }
        return Promise.resolve({
          ok: true,
          output: 'Installed browser',
          skills: [
            { name: 'docx', description: 'Word', source: 'anthropics/skills' },
            { name: 'agent-browser', description: 'Browser', source: 'vercel-labs/agent-browser' },
          ],
        });
      }
      linuxCalls.push(req);
      if (linuxCalls.length === 1) {
        return new Promise((res) => { resolveLinuxFirst = res; });
      }
      return Promise.resolve({ ok: true, output: 'Installed linux browser' });
    });

    fireEvent.click(batchButton);

    await waitFor(() => {
      expect(macCalls).toHaveLength(1);
      expect(linuxCalls).toHaveLength(1);
    });
    // Both machines must have started source group 1 concurrently, with ZERO 2nd call on either machine yet.
    expect(macCalls[0]).toEqual({
      action: 'add',
      source: 'anthropics/skills',
      names: ['docx', 'xlsx', 'pptx', 'pdf'],
    });
    expect(linuxCalls[0]).toEqual({
      action: 'add',
      source: 'anthropics/skills',
      names: ['docx', 'xlsx', 'pptx', 'pdf'],
    });
    // While busy, buttons must be disabled.
    expect(batchButton.disabled).toBe(true);
    expect((screen.getByTestId('agent-skill-featured-install-docx') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('sharedContext.management.agentSkills.updateAll').closest('button') as HTMLButtonElement).disabled).toBe(true);

    // Resolve linux group 1 with failure -> linux must proceed to group 2 while mac is still blocked on group 1.
    resolveLinuxFirst({ ok: false, error: 'cli_failed', output: 'archive failed' });
    await waitFor(() => expect(linuxCalls).toHaveLength(2));
    expect(macCalls).toHaveLength(1);
    expect(linuxCalls[1]).toEqual({
      action: 'add',
      source: 'vercel-labs/agent-browser',
      names: ['agent-browser'],
    });

    // Now resolve mac group 1 -> mac proceeds to group 2 and active view refreshes with latest skills.
    resolveMacFirst({
      ok: true,
      output: 'Installed office',
      skills: [{ name: 'docx', description: 'Word', source: 'anthropics/skills' }],
    });
    await waitFor(() => expect(macCalls).toHaveLength(2));
    expect(macCalls[1]).toEqual({
      action: 'add',
      source: 'vercel-labs/agent-browser',
      names: ['agent-browser'],
    });

    const results = await screen.findByTestId('agent-skills-results');
    expect(results.textContent).toContain('anthropics/skills');
    expect(results.textContent).toContain('vercel-labs/agent-browser');
    expect(results.textContent).toContain('sharedContext.management.agentSkills.done');
    expect(results.textContent).toContain('sharedContext.management.agentSkills.errors.cli_failed');
    expect(await screen.findByTestId('agent-skill-featured-installed-agent-browser')).toBeDefined();
  });

  it('disables single and batch featured install buttons when no target machines are selected or none are online, and guards mid-batch machine switch & category/clear actions', async () => {
    const view = render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');

    // Select category + clear selection.
    fireEvent.click(screen.getByTestId('agent-skills-featured-tab-office'));
    fireEvent.click(screen.getByTestId('agent-skills-featured-select-category'));
    const batchButton = screen.getByTestId('agent-skills-featured-batch-install') as HTMLButtonElement;
    expect(batchButton.textContent).toContain('"count":4');
    expect(batchButton.disabled).toBe(false);

    // Untick mac -> targets.size === 0 -> single & batch install buttons disabled and no calls fired.
    fireEvent.click(screen.getByRole('checkbox', { name: 'mini-2' }));
    expect(batchButton.disabled).toBe(true);
    expect((screen.getByTestId('agent-skill-featured-install-docx') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(batchButton);
    fireEvent.click(screen.getByTestId('agent-skill-featured-install-docx'));
    expect(runAgentSkills).not.toHaveBeenCalled();

    // Clear selection resets count to 0.
    fireEvent.click(screen.getByTestId('agent-skills-featured-clear'));
    expect(batchButton.textContent).toContain('"count":0');

    // Re-tick mac, start batch, switch active view to linux mid-batch -> mac batch must not overwrite linux list.
    fireEvent.click(screen.getByRole('checkbox', { name: 'mini-2' }));
    fireEvent.click(screen.getByTestId('agent-skills-featured-select-category'));
    let resolveMacBatch!: (val: { ok: boolean; output: string; skills: Array<{ name: string; description: string }> }) => void;
    runAgentSkills.mockReturnValueOnce(new Promise((res) => { resolveMacBatch = res; }));
    listAgentSkills.mockResolvedValueOnce([{ name: 'linux-only-skill', description: 'Only on linux' }]);

    fireEvent.click(batchButton);
    const machineSelect = await screen.findByLabelText('sharedContext.management.agentSkills.machineLabel') as HTMLSelectElement;
    await screen.findByRole('option', { name: 'vm-124' });
    machineSelect.value = 'linux';
    fireEvent(machineSelect, new Event('change', { bubbles: true }));
    expect(await screen.findByText('linux-only-skill')).toBeDefined();

    const callsAfterSwitch = listAgentSkills.mock.calls.length;
    resolveMacBatch({ ok: true, output: 'Done on mac', skills: [{ name: 'mac-stale-skill', description: 'Stale' }] });
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('linux-only-skill')).toBeDefined();
    expect(screen.queryByText('mac-stale-skill')).toBeNull();
    expect(listAgentSkills.mock.calls.length).toBe(callsAfterSwitch);
    view.unmount();
  });

  it('ships complete non-empty featured i18n keys across all 7 locales matching AGENT_SKILLS_FEATURED_CATALOG', () => {
    const flatten = (value: unknown, prefix = ''): string[] => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix];
      return Object.entries(value as Record<string, unknown>)
        .flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k));
    };
    const keysets = SUPPORTED_LOCALES.map((locale) => {
      const jsonPath = resolve(
        process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'),
        'src/i18n/locales',
        `${locale}.json`,
      );
      const data = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<string, any>;
      const featured = data.sharedContext?.management?.agentSkills?.featured;
      expect(featured, locale).toBeDefined();
      for (const entry of AGENT_SKILLS_FEATURED_CATALOG) {
        const val = entry.summaryKey.split('.').reduce<unknown>(
          (cur, part) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined),
          data,
        );
        expect(typeof val === 'string' && val.trim().length > 0, `${locale}:${entry.summaryKey}`).toBe(true);
      }
      const keys = flatten(featured).sort();
      for (const k of keys) {
        const val = k.split('.').reduce<unknown>(
          (cur, part) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined),
          featured,
        );
        expect(typeof val === 'string' && val.trim().length > 0, `${locale}:${k}`).toBe(true);
      }
      return keys;
    });
    for (const ks of keysets.slice(1)) expect(ks).toEqual(keysets[0]);
  });

  it('excludes offline or unloaded initial serverId from effective targets and blocks installs until an online machine is selected', async () => {
    apiFetch.mockRejectedValueOnce(new Error('network_down'));
    const failedView = render(h(AgentSkillsPanel, { serverId: 'gone' }));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('agent-skills-featured-select-office'));
    fireEvent.input(screen.getByLabelText('sharedContext.management.agentSkills.sourceLabel'), {
      target: { value: 'anthropics/skills' },
    });

    const failedBatchBtn = screen.getByTestId('agent-skills-featured-batch-install') as HTMLButtonElement;
    const failedOneBtn = screen.getByTestId('agent-skill-featured-install-docx') as HTMLButtonElement;
    const failedManualBtn = screen.getByText('sharedContext.management.agentSkills.install').closest('button') as HTMLButtonElement;
    expect(failedBatchBtn.disabled).toBe(true);
    expect(failedBatchBtn.textContent).toContain('"machines":0');
    expect(failedOneBtn.disabled).toBe(true);
    expect(failedManualBtn.disabled).toBe(true);
    fireEvent.click(failedBatchBtn);
    fireEvent.click(failedOneBtn);
    fireEvent.click(failedManualBtn);
    expect(runAgentSkills).not.toHaveBeenCalled();
    failedView.unmount();

    // When machine list loads with initial serverId='gone' offline, effective targets remain 0 until online vm-124 is ticked.
    render(h(AgentSkillsPanel, { serverId: 'gone' }));
    const linuxCheckbox = await screen.findByRole('checkbox', { name: 'vm-124' }) as HTMLInputElement;
    expect(linuxCheckbox.checked).toBe(false);
    expect(screen.queryByRole('checkbox', { name: 'old-box' })).toBeNull();

    fireEvent.click(screen.getByTestId('agent-skills-featured-select-office'));
    const batchBtn = screen.getByTestId('agent-skills-featured-batch-install') as HTMLButtonElement;
    expect(batchBtn.disabled).toBe(true);
    expect(batchBtn.textContent).toContain('"machines":0');
    expect((screen.getByTestId('agent-skill-featured-install-docx') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(linuxCheckbox);
    expect(batchBtn.disabled).toBe(false);
    expect(batchBtn.textContent).toContain('"machines":1');

    fireEvent.click(batchBtn);
    await waitFor(() => expect(runAgentSkills).toHaveBeenCalledTimes(1));
    expect(runAgentSkills).toHaveBeenCalledWith('linux', {
      action: 'add',
      source: 'anthropics/skills',
      names: ['docx', 'xlsx', 'pptx', 'pdf'],
    });
    expect(runAgentSkills).not.toHaveBeenCalledWith('gone', expect.anything());
  });

  it('clears previous machine skills and featured installed badges immediately when switching machines while loading', async () => {
    listAgentSkills.mockResolvedValueOnce([
      { name: 'docx', description: 'Word', source: 'anthropics/skills' },
    ]);
    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    expect(await screen.findByTestId('agent-skill-featured-installed-docx')).toBeDefined();
    const updateAllBtn = screen.getByText('sharedContext.management.agentSkills.updateAll').closest('button') as HTMLButtonElement;
    expect(updateAllBtn.disabled).toBe(false);

    let resolveLinux!: (rows: Array<{ name: string; description: string; source?: string }>) => void;
    listAgentSkills.mockReturnValueOnce(new Promise((res) => { resolveLinux = res; }));

    const machineSelect = await screen.findByLabelText('sharedContext.management.agentSkills.machineLabel') as HTMLSelectElement;
    await screen.findByRole('option', { name: 'vm-124' });
    machineSelect.value = 'linux';
    fireEvent(machineSelect, new Event('change', { bubbles: true }));

    // Immediately during loading on linux, mac's installed badge and updateAll availability must be cleared.
    expect(screen.getByText('common.loading')).toBeDefined();
    expect(screen.queryByTestId('agent-skill-featured-installed-docx')).toBeNull();
    expect(updateAllBtn.disabled).toBe(true);

    resolveLinux([{ name: 'agent-browser', description: 'Browser', source: 'vercel-labs/agent-browser' }]);
    expect(await screen.findByTestId('agent-skill-featured-installed-agent-browser')).toBeDefined();
    expect(screen.queryByTestId('agent-skill-featured-installed-docx')).toBeNull();
    expect(updateAllBtn.disabled).toBe(false);
  });

  it('does not revert newer refreshed skills back to an earlier batch group when the final group lacks skills', async () => {
    listAgentSkills.mockResolvedValueOnce([]);
    const view = render(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 0 }));
    await screen.findByText('sharedContext.management.agentSkills.empty');

    let resolveGroup2!: (res: Awaited<ReturnType<typeof runAgentSkills>>) => void;
    const pendingGroup2 = new Promise<Awaited<ReturnType<typeof runAgentSkills>>>((res) => {
      resolveGroup2 = res;
    });
    runAgentSkills
      .mockResolvedValueOnce({
        ok: true,
        output: 'Group 1 done',
        skills: [{ name: 'docx', description: 'Word', source: 'anthropics/skills' }],
      })
      .mockReturnValueOnce(pendingGroup2);

    fireEvent.click(screen.getByRole('checkbox', {
      name: /"name":"docx","source":"anthropics\/skills"/,
    }));
    fireEvent.click(screen.getByRole('checkbox', {
      name: /"name":"agent-browser","source":"vercel-labs\/agent-browser"/,
    }));
    fireEvent.click(screen.getByTestId('agent-skills-featured-batch-install'));

    // Group 1 commits immediately while Group 2 is pending.
    expect(await screen.findByTestId('agent-skill-featured-installed-docx')).toBeDefined();

    // Concurrent refresh resolves with newer inventory [docx, agent-browser].
    listAgentSkills.mockResolvedValueOnce([
      { name: 'docx', description: 'Word', source: 'anthropics/skills' },
      { name: 'agent-browser', description: 'Browser', source: 'vercel-labs/agent-browser' },
    ]);
    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 1 }));
    expect(await screen.findByTestId('agent-skill-featured-installed-agent-browser')).toBeDefined();

    // Final group returns failure without skills snapshot -> fallback loadForMachine runs and must never revert to Group 1.
    listAgentSkills.mockResolvedValueOnce([
      { name: 'docx', description: 'Word', source: 'anthropics/skills' },
      { name: 'agent-browser', description: 'Browser', source: 'vercel-labs/agent-browser' },
    ]);
    resolveGroup2({ ok: false, error: 'daemon_offline' });
    await waitFor(() => expect(screen.queryByText('sharedContext.management.agentSkills.installing')).toBeNull());

    expect(screen.getByTestId('agent-skill-featured-installed-docx')).toBeDefined();
    expect(screen.getByTestId('agent-skill-featured-installed-agent-browser')).toBeDefined();
  });

  it('does not overwrite active machine refreshes when a slower sibling machine finishes later in a batch', async () => {
    listAgentSkills.mockResolvedValueOnce([]);
    const view = render(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 0 }));
    await screen.findByText('sharedContext.management.agentSkills.empty');

    let resolveLinuxGroup1!: (res: Awaited<ReturnType<typeof runAgentSkills>>) => void;
    const pendingLinuxGroup1 = new Promise<Awaited<ReturnType<typeof runAgentSkills>>>((res) => {
      resolveLinuxGroup1 = res;
    });
    runAgentSkills.mockImplementation(async (serverId, req) => {
      const request = req as { source?: string };
      if (serverId === 'mac' && request.source === 'anthropics/skills') {
        return {
          ok: true,
          output: 'mac g1',
          skills: [{ name: 'docx', description: 'Word', source: 'anthropics/skills' }],
        };
      }
      if (serverId === 'mac') {
        return {
          ok: true,
          output: 'mac g2',
          skills: [
            { name: 'docx', description: 'Word', source: 'anthropics/skills' },
            { name: 'agent-browser', description: 'Browser', source: 'vercel-labs/agent-browser' },
          ],
        };
      }
      return pendingLinuxGroup1;
    });

    fireEvent.click(await screen.findByRole('checkbox', { name: 'vm-124' }));
    fireEvent.click(screen.getByRole('checkbox', {
      name: /"name":"docx","source":"anthropics\/skills"/,
    }));
    fireEvent.click(screen.getByRole('checkbox', {
      name: /"name":"agent-browser","source":"vercel-labs\/agent-browser"/,
    }));
    fireEvent.click(screen.getByTestId('agent-skills-featured-batch-install'));

    // Mac completes both groups while Linux is still pending.
    expect(await screen.findByTestId('agent-skill-featured-installed-agent-browser')).toBeDefined();

    // Concurrent refresh on mac brings an even newer skill (`playwright-cli`).
    listAgentSkills.mockResolvedValueOnce([
      { name: 'docx', description: 'Word', source: 'anthropics/skills' },
      { name: 'agent-browser', description: 'Browser', source: 'vercel-labs/agent-browser' },
      { name: 'playwright-cli', description: 'Playwright', source: 'microsoft/playwright-cli' },
    ]);
    view.rerender(h(AgentSkillsPanel, { serverId: 'mac', refreshSignal: 1 }));
    expect(await screen.findByTestId('agent-skill-featured-installed-playwright-cli')).toBeDefined();

    // Slow sibling finishes later -> must not replay mac's older G2 snapshot over `playwright-cli`.
    resolveLinuxGroup1({ ok: true, output: 'linux done', skills: [{ name: 'linux-skill', description: 'Linux' }] });
    await waitFor(() => expect(screen.queryByText('sharedContext.management.agentSkills.installing')).toBeNull());
    expect(screen.getByTestId('agent-skill-featured-installed-playwright-cli')).toBeDefined();
    expect(screen.getByTestId('agent-skill-featured-installed-agent-browser')).toBeDefined();
  });

  it('ignores out-of-order directory search responses, clears searching when query changes, and re-enables retry after 502', async () => {
    let resolveSlow!: (v: unknown) => void;
    let rejectFast!: (err: unknown) => void;
    searchDirectory
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFast = reject; }))
      .mockResolvedValueOnce([{ name: 'recovered', source: 'org/recovered', installs: 99 }]);

    render(h(AgentSkillsPanel, { serverId: 'mac' }));
    await screen.findByText('wecomcli-doc');

    const searchInput = screen.getByLabelText('sharedContext.management.agentSkills.searchLabel');
    const getSearchBtn = () => screen.getByRole('button', {
      name: /sharedContext\.management\.agentSkills\.search/,
    }) as HTMLButtonElement;

    fireEvent.input(searchInput, { target: { value: 'slow-query' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(getSearchBtn().disabled).toBe(true);

    // Editing query mid-flight cancels searching state so user can submit newer search immediately
    fireEvent.input(searchInput, { target: { value: 'fast-query' } });
    expect(getSearchBtn().disabled).toBe(false);
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    // Stale slow query resolves first -> must NOT display slow results or end newer search's spinner
    resolveSlow([{ name: 'stale-slow', source: 'old/stale', installs: 1 }]);
    await Promise.resolve();
    expect(screen.queryByText('stale-slow')).toBeNull();
    expect(getSearchBtn().disabled).toBe(true);

    // Fast query fails with 502 -> shows directoryUnavailable and re-enables search button for retry
    rejectFast(new Error('502'));
    expect(await screen.findByText('sharedContext.management.agentSkills.directoryUnavailable')).toBeDefined();
    expect(getSearchBtn().disabled).toBe(false);

    fireEvent.click(getSearchBtn());
    const results = await screen.findByTestId('agent-skills-search-results');
    expect(results.textContent).toContain('recovered');
  });
});
