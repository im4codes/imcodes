import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import type { AgentSkillEntry } from '@shared/agent-skills.js';
import type { AgentMcpList } from '@shared/agent-mcp.js';

const listAgentSkills = vi.fn(async (_serverId: string): Promise<AgentSkillEntry[]> => []);
const runAgentSkills = vi.fn(async (_serverId: string, _req: unknown) => ({ ok: true, skills: [] as AgentSkillEntry[] }));
const listAgentMcp = vi.fn(async (_serverId: string): Promise<AgentMcpList> => ({ servers: [], agents: [] }));

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: (serverId: string) => listAgentSkills(serverId),
  runAgentSkills: (serverId: string, req: unknown) => runAgentSkills(serverId, req),
}));
vi.mock('../src/api/agent-mcp.js', () => ({
  listAgentMcp: (serverId: string) => listAgentMcp(serverId),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

const { OpcCapabilityPackPanel } = await import('../src/components/opc/OpcCapabilityPackPanel.js');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  listAgentSkills.mockReset();
  runAgentSkills.mockReset();
  listAgentMcp.mockReset();
  listAgentSkills.mockResolvedValue([]);
  runAgentSkills.mockResolvedValue({ ok: true, skills: [] });
  listAgentMcp.mockResolvedValue({ servers: [], agents: [] });
});

afterEach(() => cleanup());

describe('OpcCapabilityPackPanel', () => {
  it('switches industries, detects live installed skills and configured MCPs, and fires callbacks', async () => {
    listAgentSkills.mockResolvedValue([
      { name: 'XLSX', description: 'Sheets', source: 'anthropics/skills' },
      { name: 'pdf', description: 'PDF', source: 'anthropics/skills' },
    ]);
    listAgentMcp.mockResolvedValue({
      servers: [
        { name: 'gmail', transport: 'http', url: 'https://gmail.mcp.dev', envNames: [], headerNames: [], agents: ['codex'] },
        { name: 'sitemap-tool', transport: 'stdio', command: 'npx', envNames: [], headerNames: [], agents: ['codex'] },
      ],
      agents: [{ agent: 'codex', displayName: 'Codex' }],
    });

    const onBlueprintChange = vi.fn();
    const onOpenSkillsMarket = vi.fn();
    const onConfigureMcp = vi.fn();
    const onAskLeadToConfigureMcp = vi.fn();

    render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-1',
      initialBlueprintId: 'foreign_trade_soho',
      onBlueprintChange,
      onOpenSkillsMarket,
      onConfigureMcp,
      onAskLeadToConfigureMcp,
    }));

    expect(await screen.findByTestId('opc-cap-skills-progress')).toBeDefined();
    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":2,"total":9');
    });

    const gmailCard = screen.getByTestId('opc-cap-mcps-grid').querySelector('[data-mcp-id="gmail-email"]')!;
    const imapCard = screen.getByTestId('opc-cap-mcps-grid').querySelector('[data-mcp-id="imap-email"]')!;
    expect(gmailCard.textContent).toContain('opcCapabilities.status.configured');
    expect(imapCard.textContent).toContain('opcCapabilities.status.notConfigured');

    fireEvent.click(within(imapCard as HTMLElement).getByText('opcCapabilities.actions.configureMcp'));
    expect(onConfigureMcp).toHaveBeenCalledWith('imap', expect.objectContaining({ id: 'imap-email', registryQuery: 'imap' }));

    fireEvent.click(within(imapCard as HTMLElement).getByText('opcCapabilities.actions.askLeadToConfigure'));
    expect(onAskLeadToConfigureMcp).toHaveBeenCalledWith(
      'opcCapabilities.mcps.imapEmail.setupPrompt',
      expect.objectContaining({ id: 'imap-email' }),
    );

    fireEvent.click(screen.getByText('opcCapabilities.actions.browseMarket'));
    expect(onOpenSkillsMarket).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: 'opcCapabilities.blueprints.indie_saas.title' }));
    expect(onBlueprintChange).toHaveBeenCalledWith('indie_saas');
    expect(screen.getByTestId('opc-cap-mcps-grid').querySelector('[data-mcp-id="github"]')).not.toBeNull();
  });

  it('batch-installs missing skills skipping installed ones, continues past partial failures, and retries only failed items', async () => {
    const installed: AgentSkillEntry[] = [
      { name: 'xlsx', description: 'Excel', source: 'anthropics/skills' },
      { name: 'pdf', description: 'PDF', source: 'anthropics/skills' },
    ];
    listAgentSkills.mockResolvedValue(installed);

    runAgentSkills.mockImplementation(async (_serverId, req) => {
      const payload = req as { source: string; names: string[] };
      if (payload.source === 'coreyhaines31/marketingskills') {
        return { ok: false, error: 'cli_failed' };
      }
      installed.push(...payload.names.map((name) => ({ name, description: name, source: payload.source })));
      return { ok: true, skills: [...installed] };
    });

    render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-1',
      initialBlueprintId: 'foreign_trade_soho',
    }));

    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":2,"total":9');
    });

    fireEvent.click(screen.getByTestId('opc-cap-install-missing'));

    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-install-notice').textContent).toContain('"succeeded":5,"failed":2');
    });

    // anthropics/skills was skipped because xlsx and pdf were already installed.
    const calledSources = runAgentSkills.mock.calls.map(([, req]) => (req as { source: string }).source);
    expect(calledSources).toEqual([
      'googleworkspace/cli',
      'coreyhaines31/marketingskills',
      'anthropics/knowledge-work-plugins',
      'vercel-labs/agent-browser',
    ]);

    // Retry failed items runs only the 2 skills that failed.
    runAgentSkills.mockClear();
    runAgentSkills.mockImplementation(async (_serverId, req) => {
      const payload = req as { source: string; names: string[] };
      installed.push(...payload.names.map((name) => ({ name, description: name, source: payload.source })));
      return { ok: true, skills: [...installed] };
    });

    fireEvent.click(screen.getByTestId('opc-cap-retry-failed'));
    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":9,"total":9');
    });
    expect(runAgentSkills).toHaveBeenCalledTimes(1);
    expect(runAgentSkills).toHaveBeenCalledWith('srv-1', {
      action: 'add',
      source: 'coreyhaines31/marketingskills',
      names: ['cold-email', 'email-sequence'],
    });
  });

  it('supports single-skill installation and disables install controls when serverId is absent', async () => {
    const view = render(h(OpcCapabilityPackPanel, {
      initialBlueprintId: 'blank_custom',
    }));
    expect((screen.getByTestId('opc-cap-install-missing') as HTMLButtonElement).disabled).toBe(true);
    expect(listAgentSkills).not.toHaveBeenCalled();

    view.rerender(h(OpcCapabilityPackPanel, {
      serverId: 'srv-1',
      initialBlueprintId: 'blank_custom',
    }));
    await waitFor(() => {
      expect(listAgentSkills).toHaveBeenCalledWith('srv-1');
    });

    runAgentSkills.mockResolvedValueOnce({
      ok: true,
      skills: [{ name: 'docx', description: 'Word', source: 'anthropics/skills' }],
    });
    const docxCard = screen.getByTestId('opc-cap-skills-grid').querySelector('[data-skill-id="docx"]')!;
    fireEvent.click(within(docxCard as HTMLElement).getByText('opcCapabilities.actions.installOne'));

    await waitFor(() => {
      expect(runAgentSkills).toHaveBeenCalledWith('srv-1', {
        action: 'add',
        source: 'anthropics/skills',
        names: ['docx'],
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":1,"total":4');
    });
  });

  it('ignores stale listAgentSkills and listAgentMcp responses after switching serverId', async () => {
    const oldSkills = deferred<AgentSkillEntry[]>();
    const newSkills = deferred<AgentSkillEntry[]>();
    const oldMcp = deferred<AgentMcpList>();
    const newMcp = deferred<AgentMcpList>();

    listAgentSkills.mockImplementation((id) => (id === 'srv-old' ? oldSkills.promise : newSkills.promise));
    listAgentMcp.mockImplementation((id) => (id === 'srv-old' ? oldMcp.promise : newMcp.promise));

    const view = render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-old',
      initialBlueprintId: 'blank_custom',
    }));
    view.rerender(h(OpcCapabilityPackPanel, {
      serverId: 'srv-new',
      initialBlueprintId: 'blank_custom',
    }));

    newSkills.resolve([{ name: 'docx', description: 'Word', source: 'anthropics/skills' }]);
    newMcp.resolve({
      servers: [{ name: 'gmail', transport: 'http', url: 'https://gmail.mcp.dev', envNames: [], headerNames: [], agents: ['codex'] }],
      agents: [],
    });
    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":1,"total":4');
    });

    // Stale responses resolve afterwards with conflicting data; UI must keep srv-new state.
    oldSkills.resolve([
      { name: 'docx', description: 'Word', source: 'anthropics/skills' },
      { name: 'xlsx', description: 'Excel', source: 'anthropics/skills' },
      { name: 'pdf', description: 'PDF', source: 'anthropics/skills' },
      { name: 'research', description: 'Research', source: 'mattpocock/skills' },
    ]);
    oldMcp.resolve({ servers: [], agents: [] });

    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":1,"total":4');
    const gmailCard = screen.getByTestId('opc-cap-mcps-grid').querySelector('[data-mcp-id="gmail-email"]')!;
    expect(gmailCard.textContent).toContain('opcCapabilities.status.configured');
  });

  it('releases busy state without leaking notice when switching blueprint during an in-flight install', async () => {
    const installDeferred = deferred<{ ok: boolean; skills: AgentSkillEntry[] }>();
    runAgentSkills.mockImplementation(() => installDeferred.promise);

    render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-1',
      initialBlueprintId: 'blank_custom',
    }));
    await waitFor(() => expect(listAgentSkills).toHaveBeenCalledWith('srv-1'));

    const docxCard = screen.getByTestId('opc-cap-skills-grid').querySelector('[data-skill-id="docx"]')!;
    fireEvent.click(within(docxCard as HTMLElement).getByText('opcCapabilities.actions.installOne'));
    expect((screen.getByTestId('opc-cap-install-missing') as HTMLButtonElement).disabled).toBe(true);

    // Switch blueprint while the install is still running.
    fireEvent.click(screen.getByRole('tab', { name: 'opcCapabilities.blueprints.indie_saas.title' }));
    installDeferred.resolve({
      ok: true,
      skills: [{ name: 'docx', description: 'Word', source: 'anthropics/skills' }],
    });

    await waitFor(() => {
      expect((screen.getByTestId('opc-cap-install-missing') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.queryByTestId('opc-cap-install-notice')).toBeNull();
  });

  it('skips same-name skills from other repos and blocks installs while skill list failed to load until retry succeeds', async () => {
    listAgentSkills.mockRejectedValueOnce(new Error('offline'));
    render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-1',
      initialBlueprintId: 'blank_custom',
    }));

    expect(await screen.findByText('opcCapabilities.states.skillsLoadError')).toBeDefined();
    expect((screen.getByTestId('opc-cap-install-missing') as HTMLButtonElement).disabled).toBe(true);
    const docxCard = screen.getByTestId('opc-cap-skills-grid').querySelector('[data-skill-id="docx"]')!;
    expect((within(docxCard as HTMLElement).getByText('opcCapabilities.actions.installOne') as HTMLButtonElement).disabled).toBe(true);

    listAgentSkills.mockResolvedValueOnce([
      { name: 'PDF', description: 'Custom PDF', source: 'custom/fork' },
    ]);
    fireEvent.click(screen.getByText('opcCapabilities.actions.retry'));

    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":1,"total":4');
    });
    expect((screen.getByTestId('opc-cap-install-missing') as HTMLButtonElement).disabled).toBe(false);

    runAgentSkills.mockResolvedValue({ ok: true, skills: [{ name: 'PDF', description: 'Custom PDF', source: 'custom/fork' }] });
    fireEvent.click(screen.getByTestId('opc-cap-install-missing'));

    await waitFor(() => expect(runAgentSkills).toHaveBeenCalled());
    const installedNames = runAgentSkills.mock.calls.flatMap(([, req]) => (req as { names: string[] }).names);
    expect(installedNames).not.toContain('pdf');
    expect(installedNames).toEqual(['docx', 'xlsx', 'research']);
  });

  it('ignores stale install response snapshots after A -> B -> A server switch and reconciles safely', async () => {
    const staleInstall = deferred<{ ok: boolean; skills: AgentSkillEntry[] }>();
    let aListCalls = 0;
    listAgentSkills.mockImplementation(async (id: string) => {
      if (id === 'srv-b') return [];
      aListCalls += 1;
      if (aListCalls === 1) return [];
      return [
        { name: 'pdf', description: 'PDF', source: 'anthropics/skills' },
        { name: 'xlsx', description: 'Excel', source: 'anthropics/skills' },
      ];
    });
    runAgentSkills.mockImplementation(() => staleInstall.promise);

    const view = render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-a',
      initialBlueprintId: 'blank_custom',
    }));
    await waitFor(() => expect(aListCalls).toBe(1));

    // Start install on visit 1 of srv-a.
    const docxCard = screen.getByTestId('opc-cap-skills-grid').querySelector('[data-skill-id="docx"]')!;
    fireEvent.click(within(docxCard as HTMLElement).getByText('opcCapabilities.actions.installOne'));

    // Switch A -> B -> A (visit 3); fresh list returns 2/4 installed.
    view.rerender(h(OpcCapabilityPackPanel, {
      serverId: 'srv-b',
      initialBlueprintId: 'blank_custom',
    }));
    view.rerender(h(OpcCapabilityPackPanel, {
      serverId: 'srv-a',
      initialBlueprintId: 'blank_custom',
    }));
    await waitFor(() => {
      expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":2,"total":4');
    });

    // Stale install from visit 1 returns only [docx]; it must NOT overwrite visit 3's [pdf, xlsx], and reconciles via a guarded reload.
    staleInstall.resolve({
      ok: true,
      skills: [{ name: 'docx', description: 'Word', source: 'anthropics/skills' }],
    });
    await waitFor(() => expect(aListCalls).toBe(3));
    expect(screen.getByTestId('opc-cap-skills-progress').textContent).toContain('"installed":2,"total":4');
    expect(screen.queryByTestId('opc-cap-install-notice')).toBeNull();
  });

  it('recognizes GitHub alias with copilot host and ignores npm publisher scopes in MCP status', async () => {
    listAgentMcp.mockResolvedValue({
      servers: [
        { name: 'gh', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', envNames: [], headerNames: ['Authorization'], agents: ['claude-code'] },
        { name: 'docs-mcp', transport: 'stdio', packageName: '@stripe/docs-mcp-server', envNames: [], headerNames: [], agents: ['claude-code'] },
      ],
      agents: [{ agent: 'claude-code', displayName: 'Claude Code' }],
    });

    render(h(OpcCapabilityPackPanel, {
      serverId: 'srv-1',
      initialBlueprintId: 'indie_saas',
    }));

    await waitFor(() => expect(listAgentMcp).toHaveBeenCalledWith('srv-1'));
    const githubCard = screen.getByTestId('opc-cap-mcps-grid').querySelector('[data-mcp-id="github"]')!;
    const stripeCard = screen.getByTestId('opc-cap-mcps-grid').querySelector('[data-mcp-id="stripe"]')!;
    expect(githubCard.textContent).toContain('opcCapabilities.status.configured');
    expect(stripeCard.textContent).toContain('opcCapabilities.status.notConfigured');
  });
});
