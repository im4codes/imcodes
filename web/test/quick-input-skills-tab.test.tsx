/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { createRef } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_SKILLS_ACTION, AGENT_SKILLS_ERROR, AGENT_SKILL_OP_PHASE, type AgentSkillEntry } from '@shared/agent-skills.js';
import { resetAgentSkillsStoreForTests } from '../src/api/agent-skills-store.js';

const searchDirectoryMock = vi.fn();
const runAgentSkillsMock = vi.fn();
const listAgentSkillsStateMock = vi.fn(async () => ({ skills: [], remoteFinished: false }));
const cancelAgentSkillOpMock = vi.fn(async (_serverId: string, opId: string) => ({ ok: true, opId }));
vi.mock('../src/api/agent-skills.js', () => ({
  searchAgentSkillsDirectory: (...args: unknown[]) => searchDirectoryMock(...args),
  runAgentSkills: (...args: unknown[]) => runAgentSkillsMock(...args),
  listAgentSkillsState: (...args: unknown[]) => listAgentSkillsStateMock(...args),
  cancelAgentSkillOp: (...args: unknown[]) => cancelAgentSkillOpMock(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key), i18n: { language: 'en', changeLanguage: vi.fn() } }),
}));
vi.mock('../src/components/file-browser-lazy.js', () => ({ FileBrowser: () => null }));
vi.mock('../src/hooks/useAliases.js', () => ({
  useAliases: () => ({
    aliases: [], filtered: [], loaded: true, loading: false, error: null,
    refetch: vi.fn(), create: vi.fn(), remove: vi.fn(),
  }),
}));
const copyToClipboardMock = vi.fn((_text: string, onSuccess?: () => void) => { onSuccess?.(); });
vi.mock('../src/util/clipboard.js', () => ({
  copyToClipboard: (text: string, onSuccess?: () => void) => copyToClipboardMock(text, onSuccess),
}));

import { QuickInputPanel } from '../src/components/QuickInputPanel.js';

beforeEach(() => {
  resetAgentSkillsStoreForTests();
  listAgentSkillsStateMock.mockReset();
  listAgentSkillsStateMock.mockResolvedValue({ skills: [], remoteFinished: false });
  cancelAgentSkillOpMock.mockReset();
  cancelAgentSkillOpMock.mockImplementation(async (_serverId: string, opId: string) => ({ ok: true, opId }));
});

function props(over: Record<string, unknown> = {}) {
  return {
    open: true,
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onSend: vi.fn(),
    agentType: 'claude-code-sdk',
    sessionName: 'deck_app_brain',
    data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
    loaded: true,
    onAddCommand: vi.fn(), onAddPhrase: vi.fn(), onRemoveCommand: vi.fn(), onRemovePhrase: vi.fn(),
    onRemoveHistory: vi.fn(), onRemoveSessionHistory: vi.fn(), onClearHistory: vi.fn(), onClearSessionHistory: vi.fn(),
    ...over,
  } as any;
}

const sampleSkills: AgentSkillEntry[] = [
  {
    name: 'deploy',
    description: 'Deploy application builds safely to staging',
    source: 'team/deploy',
    uri: 'skill://project/deploy',
    layer: 'project',
    missingBins: ['kubectl'],
  },
  {
    name: 'deploy',
    description: 'Personal deploy checklist',
    source: 'user/personal',
    uri: 'skill://user/deploy',
    layer: 'user',
  },
  {
    name: 'review',
    description: 'Audit PRs for security and regressions',
    displayPath: '~/.agents/skills/review',
    layer: 'user',
  },
];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('QuickInputPanel skills tab', () => {
  it('shows the Skills tab in normal chat mode (keeping verification last) and hides it in quickOnly or without onInsertSkill', () => {
    const onInsertSkill = vi.fn();
    render(<QuickInputPanel {...props({
      ws: {},
      onInsertSkill,
      machines: [{ serverId: 'm1', nodeId: '1000000001', displayName: 'Mac', online: true, execEnabled: true }],
      skills: sampleSkills,
    })} />);

    const orderedTabs = Array.from(document.body.querySelectorAll('.qp-tab'));
    const skillsIdx = orderedTabs.findIndex((button) => button.getAttribute('data-testid') === 'qp-tab-skills');
    const filesIdx = orderedTabs.findIndex((button) => button.textContent?.includes('quick_input.tab_files'));
    const machineIdx = orderedTabs.findIndex((button) => button.textContent?.includes('quick_input.tab_machines'));
    const verificationIdx = orderedTabs.findIndex((button) => button.textContent?.includes('quick_input.tab_verification'));
    expect(filesIdx).toBe(1);
    expect(skillsIdx).toBeGreaterThan(filesIdx);
    expect(verificationIdx).toBe(machineIdx + 1);
    expect(verificationIdx).toBe(orderedTabs.length - 1);

    cleanup();
    render(<QuickInputPanel {...props({ quickOnly: true, onInsertSkill, skills: sampleSkills })} />);
    expect(document.body.querySelector('[data-testid="qp-tab-skills"]')).toBeNull();

    cleanup();
    render(<QuickInputPanel {...props({ skills: sampleSkills })} />);
    expect(document.body.querySelector('[data-testid="qp-tab-skills"]')).toBeNull();
  });

  it('refreshes on tab activation and manual click, disables duplicate refresh while loading, filters, and renders missingBins + empty states', () => {
    const onRefreshSkills = vi.fn();
    const onInsertSkill = vi.fn();
    const { rerender } = render(<QuickInputPanel {...props({
      skills: sampleSkills,
      skillsLoading: false,
      onRefreshSkills,
      onInsertSkill,
    })} />);

    expect(onRefreshSkills).not.toHaveBeenCalled();
    fireEvent.click(document.body.querySelector('[data-testid="qp-tab-skills"]')!);
    expect(onRefreshSkills).toHaveBeenCalledTimes(1);

    const refreshBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-refresh"]')!;
    fireEvent.click(refreshBtn);
    expect(onRefreshSkills).toHaveBeenCalledTimes(2);

    // Loading disables refresh to guard duplicate calls
    rerender(<QuickInputPanel {...props({
      skills: sampleSkills,
      skillsLoading: true,
      onRefreshSkills,
      onInsertSkill,
    })} />);
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-refresh"]')!.disabled).toBe(true);
    fireEvent.click(document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-refresh"]')!);
    expect(onRefreshSkills).toHaveBeenCalledTimes(2);

    rerender(<QuickInputPanel {...props({
      skills: sampleSkills,
      skillsLoading: false,
      onRefreshSkills,
      onInsertSkill,
    })} />);

    expect(document.body.textContent).toContain('missingBins:{"bins":"kubectl"}');
    expect(document.body.querySelector('[data-testid="qp-skill-count"]')!.textContent).toBe('3');

    // Filter by source or description
    const search = document.body.querySelector<HTMLInputElement>('[data-testid="qp-skill-search"]')!;
    fireEvent.input(search, { target: { value: 'security' } });
    expect(document.body.querySelector('[data-testid="qp-skill-count"]')!.textContent).toBe('1');
    expect(document.body.querySelectorAll('.qp-skill-item')).toHaveLength(1);
    expect(document.body.textContent).toContain('review');

    // No match state
    fireEvent.input(search, { target: { value: 'nonexistent-xyz' } });
    expect(document.body.querySelector('[data-testid="qp-skill-empty"]')!.textContent).toBe('skill.no_results');

    // Escape clears search
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(document.body.querySelector('[data-testid="qp-skill-count"]')!.textContent).toBe('3');

    // Empty skills inventory state
    rerender(<QuickInputPanel {...props({
      skills: [],
      skillsLoading: false,
      onRefreshSkills,
      onInsertSkill,
    })} />);
    expect(document.body.querySelector('[data-testid="qp-skill-empty"]')!.textContent).toBe('skill.empty');
  });

  it('inserts disambiguated marker and closes on click, and copies marker without closing on copy click', () => {
    const onInsertSkill = vi.fn();
    const onClose = vi.fn();
    render(<QuickInputPanel {...props({
      skills: sampleSkills,
      onInsertSkill,
      onClose,
    })} />);

    fireEvent.click(document.body.querySelector('[data-testid="qp-tab-skills"]')!);

    const buttons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn'));
    expect(buttons[0].getAttribute('data-skill-marker')).toBe('$$(deploy@team/deploy)');
    expect(buttons[1].getAttribute('data-skill-marker')).toBe('$$(deploy@user/personal)');
    expect(buttons[2].getAttribute('data-skill-marker')).toBe('$$(review@~/.agents/skills/review)');

    // Copy button copies without closing
    const copyBtns = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-copy-btn'));
    fireEvent.click(copyBtns[0]);
    expect(copyToClipboardMock).toHaveBeenCalledWith('$$(deploy@team/deploy)', expect.any(Function));
    expect(onClose).not.toHaveBeenCalled();

    // Clicking skill item inserts and closes
    fireEvent.click(buttons[1]);
    expect(onInsertSkill).toHaveBeenCalledWith(sampleSkills[1]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses parseable disambiguated markers for duplicate skills when source contains parentheses or exceeds 300 chars', async () => {
    const { parseAgentSkillMarkers } = await import('@shared/agent-skill-references.js');
    const trickySkills: AgentSkillEntry[] = [
      {
        name: 'writer',
        description: 'User writer with parens',
        source: 'https://example.org/team(release)/writer',
        uri: 'skill://user/writer',
        layer: 'user',
      },
      {
        name: 'writer',
        description: 'Project writer with >300 char source',
        source: `https://example.org/${'a'.repeat(280)}`,
        uri: 'skill://project/writer',
        layer: 'project',
      },
    ];
    const onInsertSkill = vi.fn();
    render(<QuickInputPanel {...props({ skills: trickySkills, onInsertSkill })} />);

    fireEvent.click(document.body.querySelector('[data-testid="qp-tab-skills"]')!);

    const buttons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn'));
    const userMarker = buttons[0].getAttribute('data-skill-marker')!;
    const projMarker = buttons[1].getAttribute('data-skill-marker')!;
    expect(userMarker).toBe('$$(writer@skill://user/writer)');
    expect(projMarker).toBe('$$(writer@skill://project/writer)');
    expect(parseAgentSkillMarkers(userMarker)).toEqual(['writer@skill://user/writer']);
    expect(parseAgentSkillMarkers(projMarker)).toEqual(['writer@skill://project/writer']);

    // Copy button also copies the same parseable marker
    const copyBtns = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-copy-btn'));
    fireEvent.click(copyBtns[0]);
    expect(copyToClipboardMock).toHaveBeenCalledWith('$$(writer@skill://user/writer)', expect.any(Function));
  });

  it('honors openTabRequest (except under quickOnly), highlights mountedSkillMarkers, and excludes extraAnchorRefs from outside-click close', () => {
    const onInsertSkill = vi.fn();
    const onClose = vi.fn();
    const onRefreshSkills = vi.fn();
    const onActiveTabChange = vi.fn();
    const extraBtnRef = createRef<HTMLButtonElement>();

    const { rerender } = render(
      <div>
        <button ref={extraBtnRef} type="button" data-testid="external-skills-btn">Skills</button>
        <QuickInputPanel {...props({
          skills: sampleSkills,
          onInsertSkill,
          onRefreshSkills,
          onClose,
          onActiveTabChange,
          openTabRequest: { tab: 'skills', seq: 1 },
          mountedSkillMarkers: new Set(['$$(deploy@user/personal)']),
          extraAnchorRefs: [extraBtnRef],
        })} />
      </div>,
    );

    // Opened straight into skills tab and requested initial refresh
    expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeTruthy();
    expect(onRefreshSkills).toHaveBeenCalledTimes(1);
    expect(onActiveTabChange).toHaveBeenLastCalledWith('skills');

    // Mounted skill row has visual highlight + badge + aria-selected
    const buttons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.qp-skill-item-btn'));
    expect(buttons[0].getAttribute('aria-selected')).toBe('false');
    expect(buttons[1].getAttribute('aria-selected')).toBe('true');
    expect(buttons[1].closest('.qp-skill-item')?.classList.contains('is-mounted')).toBe(true);
    expect(buttons[1].querySelector('[data-testid="qp-skill-mounted-deploy"]')?.textContent).toBe('quick_input.skill_mounted');

    // Clicking external anchor button (mousedown) must NOT close via outside-click handler
    fireEvent.mouseDown(extraBtnRef.current!);
    expect(onClose).not.toHaveBeenCalled();

    // Switching back to quick tab via openTabRequest works
    rerender(
      <div>
        <button ref={extraBtnRef} type="button" data-testid="external-skills-btn">Skills</button>
        <QuickInputPanel {...props({
          skills: sampleSkills,
          onInsertSkill,
          onRefreshSkills,
          onClose,
          onActiveTabChange,
          openTabRequest: { tab: 'quick', seq: 2 },
          mountedSkillMarkers: new Set(['$$(deploy@user/personal)']),
          extraAnchorRefs: [extraBtnRef],
        })} />
      </div>,
    );
    expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeNull();
    expect(onActiveTabChange).toHaveBeenLastCalledWith('quick');

    // quickOnly ignores openTabRequest: 'skills' and keeps quick-only UI
    cleanup();
    render(<QuickInputPanel {...props({
      quickOnly: true,
      onInsertSkill,
      skills: sampleSkills,
      openTabRequest: { tab: 'skills', seq: 3 },
    })} />);
    expect(document.body.querySelector('[data-testid="qp-tab-skills"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="qp-skill-search"]')).toBeNull();
  });

  it('groups by package source/author/dir, displays readable titles without path clutter, and deduplicates copies', () => {
    const groupedSkills: AgentSkillEntry[] = [
      {
        name: 'wecomcli-calendar',
        title: '企业微信日程技能',
        description: 'WeCom calendar',
        source: 'WeComTeam/wecom-cli',
        displayPath: '~/.agents/skills/wecomcli-calendar',
        layer: 'user_default',
      },
      {
        name: 'wecomcli-doc',
        title: '企业微信文档',
        description: 'WeCom docs',
        source: 'WeComTeam/wecom-cli',
        displayPath: '~/.agents/skills/wecomcli-doc',
        layer: 'user_default',
      },
      {
        name: 'openspec-apply-change',
        author: 'openspec',
        description: 'Apply change',
        displayPath: '.claude/skills/openspec-apply-change',
        layer: 'project_escape_hatch',
      },
      {
        name: 'agents-sdk',
        title: 'Cloudflare Agents SDK',
        description: 'Agents SDK',
        displayPath: '~/.claude/skills/agents-sdk',
        layer: 'user_default',
      },
      {
        name: 'agents-sdk',
        description: 'Duplicate in gemini',
        displayPath: '~/.gemini/skills/agents-sdk',
        layer: 'user_default',
      },
    ];

    render(<QuickInputPanel {...props({
      skills: groupedSkills,
      onInsertSkill: vi.fn(),
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);

    // Deduplicated from 5 -> 4 items
    expect(document.body.querySelector('[data-testid="qp-skill-count"]')?.textContent).toBe('4');
    expect(document.body.querySelectorAll('.qp-skill-item-btn')).toHaveLength(4);

    // Primary group titles: WeComTeam/wecom-cli, openspec, ~/.claude/skills
    const groupEls = Array.from(document.body.querySelectorAll<HTMLElement>('.qp-skill-group'));
    expect(groupEls.map((el) => el.getAttribute('data-skill-group'))).toEqual([
      'WeComTeam/wecom-cli',
      'openspec',
      '~/.claude/skills',
    ]);

    // Pills show readable title instead of raw path name or repeated source badge
    const calendarBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-item-wecomcli-calendar"]')!;
    const sdkBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-item-agents-sdk"]')!;
    expect(calendarBtn.textContent).toContain('企业微信日程技能');
    expect(calendarBtn.textContent).not.toContain('WeComTeam/wecom-cli');
    expect(calendarBtn.textContent).not.toContain('~/.agents/skills');
    expect(sdkBtn.textContent).toContain('Cloudflare Agents SDK');
    expect(sdkBtn.textContent).not.toContain('~/.claude/skills');
    expect(calendarBtn.getAttribute('title')).toContain('企业微信日程技能 (wecomcli-calendar)');
    expect(calendarBtn.getAttribute('title')).toContain('WeComTeam/wecom-cli');

    // Collapsing first group hides its 2 pills
    const firstHeader = groupEls[0]!.querySelector<HTMLButtonElement>('[data-testid="qp-skill-group-header"]')!;
    expect(firstHeader.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(firstHeader);
    expect(firstHeader.getAttribute('aria-expanded')).toBe('false');
    expect(document.body.querySelector('[data-testid="qp-skill-item-wecomcli-calendar"]')).toBeNull();

    // Category mode regroups by functional category and filters with chips
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-mode-category"]')!);
    const catGroups = Array.from(document.body.querySelectorAll<HTMLElement>('.qp-skill-group')).map((el) => el.getAttribute('data-skill-group'));
    expect(catGroups).toEqual(['collaboration', 'engineering', 'cloud']);

    const cloudFilter = document.body.querySelector<HTMLButtonElement>('[data-skill-filter="cloud"]')!;
    fireEvent.click(cloudFilter);
    expect(document.body.querySelector('[data-testid="qp-skill-count"]')?.textContent).toBe('1');
    expect(document.body.querySelector('[data-testid="qp-skill-item-agents-sdk"]')).toBeTruthy();
  });

  it('supports JetBrains-style Installed -> Marketplace handoff, npx search, 1-click install, serverId fallback, and race cancellation', async () => {
    searchDirectoryMock.mockReset();
    runAgentSkillsMock.mockReset();

    let resolveStale!: (v: unknown) => void;
    searchDirectoryMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce([
        { name: 'playwright-cli', source: 'microsoft/playwright-cli', installs: 4200 },
      ]);
    runAgentSkillsMock.mockResolvedValue({ ok: true, output: 'installed', skills: [] });

    const onRefreshSkills = vi.fn();
    const onInsertSkill = vi.fn();
    const installed: AgentSkillEntry[] = [
      {
        name: 'docx',
        title: 'Word Documents',
        description: 'Create and edit docx files',
        source: 'anthropics/skills',
        displayPath: '~/.agents/skills/docx',
        layer: 'user_default',
      },
    ];

    const { rerender } = render(<QuickInputPanel {...props({
      skills: installed,
      onInsertSkill,
      onRefreshSkills,
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);

    // Installed subtab active by default; local search filters without calling online directory
    const localInput = document.body.querySelector<HTMLInputElement>('[data-testid="qp-skill-search"]')!;
    fireEvent.input(localInput, { target: { value: 'playwright' } });
    expect(searchDirectoryMock).not.toHaveBeenCalled();

    // Jump to Marketplace with local zero-hit CTA -> triggers stale request #1
    const ctaBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-goto-marketplace"]')!;
    fireEvent.click(ctaBtn);
    expect(searchDirectoryMock).toHaveBeenCalledWith('playwright');
    expect(document.body.querySelector('[data-testid="qp-skill-marketplace-pane"]')).toBeTruthy();

    // Trigger newer npx search before request #1 resolves -> stale response must be ignored
    const marketInput = document.body.querySelector<HTMLInputElement>('[data-testid="qp-skill-market-search"]')!;
    fireEvent.input(marketInput, { target: { value: 'npx skills find playwright-cli' } });
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-search"]')!);
    expect(searchDirectoryMock).toHaveBeenLastCalledWith('playwright-cli');

    resolveStale([{ name: 'stale-skill', source: 'old/repo', installs: 1 }]);
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="qp-skill-npx-result-playwright-cli"]')).toBeTruthy();
    });
    expect(document.body.querySelector('[data-testid="qp-skill-npx-result-stale-skill"]')).toBeNull();

    // Without serverId, clicking install degrades cleanly without throwing
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-install-playwright-cli"]')!);
    expect(runAgentSkillsMock).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="qp-skill-npx-notice"]')?.textContent).toBe('quick_input.skills_npx_no_server');

    // Supply serverId -> install succeeds and refreshes skills
    rerender(<QuickInputPanel {...props({
      skills: installed,
      serverId: 'srv-1',
      onInsertSkill,
      onRefreshSkills,
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);
    onRefreshSkills.mockClear();
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-install-playwright-cli"]')!);
    await waitFor(() => {
      expect(runAgentSkillsMock).toHaveBeenCalledWith('srv-1', {
        action: 'add',
        source: 'microsoft/playwright-cli',
        names: ['playwright-cli'],
        opId: expect.any(String),
      });
    });
    expect(onRefreshSkills).toHaveBeenCalledTimes(1);

    // Clearing marketplace search shows Featured catalog where locally installed `docx` has Attach CTA
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-market-clear"]')!);
    expect(document.body.querySelector('[data-testid="qp-skill-featured-docx"]')).toBeTruthy();
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-market-attach-docx"]')!);
    expect(onInsertSkill).toHaveBeenCalledWith(installed[0]);
  });

  it('invalidates stale results on non-empty edits, resets loading on tab switches, isolates install/refresh per server, and redacts raw install output', async () => {
    searchDirectoryMock.mockReset();
    runAgentSkillsMock.mockReset();

    let resolveAlpha!: (v: unknown) => void;
    searchDirectoryMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveAlpha = resolve; }))
      .mockResolvedValueOnce([{ name: 'beta-skill', source: 'org/beta', installs: 10 }])
      .mockRejectedValueOnce(new Error('502'))
      .mockResolvedValueOnce([{ name: 'gamma-skill', source: 'org/gamma', installs: 20 }]);

    let resolveInstallA!: (v: unknown) => void;
    runAgentSkillsMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInstallA = resolve; }))
      .mockResolvedValueOnce({
        ok: false,
        error: 'cli_failed',
        output: 'unsafe_skills_root:/Users/secret/private/path/SKILL.md failed',
      })
      .mockResolvedValueOnce({ ok: true, output: 'ok', skills: [] });

    const refreshA = vi.fn();
    const refreshB = vi.fn();
    const view = render(<QuickInputPanel {...props({
      skills: [],
      serverId: 'srv-a',
      onInsertSkill: vi.fn(),
      onRefreshSkills: refreshA,
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);

    // Open Marketplace and search "alpha" (stays pending)
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);
    const marketInput = document.body.querySelector<HTMLInputElement>('[data-testid="qp-skill-market-search"]')!;
    const searchBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-search"]')!;
    fireEvent.input(marketInput, { target: { value: 'alpha' } });
    fireEvent.click(searchBtn());
    expect(searchBtn().disabled).toBe(true);

    // Switch back to Installed while loading, then return -> loading reset, search button clickable, stale alpha ignored
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-installed"]')!);
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);
    expect(document.body.querySelector('[data-testid="qp-skill-npx-loading"]')).toBeNull();
    expect(searchBtn().disabled).toBe(false);

    resolveAlpha([{ name: 'alpha-skill', source: 'org/alpha', installs: 5 }]);
    await Promise.resolve();
    expect(document.body.querySelector('[data-testid="qp-skill-npx-result-alpha-skill"]')).toBeNull();

    // Run search for "beta" -> change input to "gamma" (non-empty) -> stale beta results clear immediately
    fireEvent.input(document.body.querySelector('[data-testid="qp-skill-market-search"]')!, { target: { value: 'beta' } });
    fireEvent.click(searchBtn());
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="qp-skill-npx-result-beta-skill"]')).toBeTruthy();
    });

    fireEvent.input(document.body.querySelector('[data-testid="qp-skill-market-search"]')!, { target: { value: 'gamma' } });
    expect(document.body.querySelector('[data-testid="qp-skill-npx-panel"]')).toBeNull();

    // 502 failure resets button disabled=false so retrying "gamma" works
    fireEvent.click(searchBtn());
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="qp-skill-npx-error"]')).toBeTruthy();
    });
    expect(searchBtn().disabled).toBe(false);
    fireEvent.click(searchBtn());
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="qp-skill-npx-result-gamma-skill"]')).toBeTruthy();
    });

    // Start install on srv-a (pending), switch to srv-b -> late srv-a completion must NOT call refresh or mark installed on srv-b
    refreshA.mockClear();
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-install-gamma-skill"]')!);
    view.rerender(<QuickInputPanel {...props({
      skills: [],
      serverId: 'srv-b',
      onInsertSkill: vi.fn(),
      onRefreshSkills: refreshB,
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);
    resolveInstallA({ ok: true, output: 'ok', skills: [] });
    await Promise.resolve();
    expect(refreshA).not.toHaveBeenCalled();
    expect(refreshB).not.toHaveBeenCalled();
    const installBtnOnB = document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-gamma-skill"]')!;
    expect(installBtnOnB.disabled).toBe(false);
    expect(installBtnOnB.textContent).toBe('quick_input.skills_npx_install');

    // On srv-b: failure with host absolute path in result.output must NOT leak path, shows safe localized error, remains retryable
    fireEvent.click(installBtnOnB);
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="qp-skill-npx-notice"]')).toBeTruthy();
    });
    expect(document.body.textContent).not.toContain('/Users/secret');
    expect(document.body.textContent).not.toContain('unsafe_skills_root');
    expect(document.body.querySelector('[data-testid="qp-skill-npx-notice"]')?.textContent)
      .toBe('sharedContext.management.agentSkills.errors.cli_failed');
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-gamma-skill"]')!.disabled).toBe(false);

    // Retry succeeds -> shows Installed, then when refreshed skills remove gamma-skill, optimistic badge clears cleanly
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-install-gamma-skill"]')!);
    await waitFor(() => {
      expect(document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-gamma-skill"]')!.disabled).toBe(true);
    });
    expect(refreshB).toHaveBeenCalledTimes(1);

    // Authoritative refresh with updated skills array without gamma-skill resets button back to Install
    view.rerender(<QuickInputPanel {...props({
      skills: [{ name: 'other', description: 'Other', displayPath: '~/.agents/skills/other', layer: 'user_default' }],
      serverId: 'srv-b',
      onInsertSkill: vi.fn(),
      onRefreshSkills: refreshB,
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);
    expect(document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-gamma-skill"]')!.disabled).toBe(false);
  });

  it('supports concurrent multi-skill installs, close/reopen persistence with elapsed timer, and per-item cancel', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(1_000_000);
      runAgentSkillsMock.mockReset();

      const pendingResolvers = new Map<string, (val: unknown) => void>();
      runAgentSkillsMock.mockImplementation((_srv: string, req: { names?: string[]; opId: string }) => {
        const key = req.names?.[0] ?? req.opId;
        return new Promise((resolve) => {
          pendingResolvers.set(key, resolve);
        });
      });

      const view = render(<QuickInputPanel {...props({
        skills: [],
        serverId: 'srv-concurrent',
        onInsertSkill: vi.fn(),
        onRefreshSkills: vi.fn(),
        openTabRequest: { tab: 'skills', seq: 1 },
      })} />);

      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);
      const docxBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-docx"]')!;
      const xlsxBtn = () => document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-xlsx"]')!;

      // Clicking docx does NOT block clicking xlsx concurrently
      fireEvent.click(docxBtn());
      fireEvent.click(xlsxBtn());

      expect(runAgentSkillsMock).toHaveBeenCalledTimes(2);
      expect(docxBtn().disabled).toBe(true);
      expect(xlsxBtn().disabled).toBe(true);
      expect(document.body.querySelector('[data-testid="qp-skill-npx-cancel-docx"]')).toBeTruthy();
      expect(document.body.querySelector('[data-testid="qp-skill-npx-cancel-xlsx"]')).toBeTruthy();

      // Unmount / close panel and advance 5s, then reopen -> installing state and elapsed timer persist!
      view.unmount();
      await vi.advanceTimersByTimeAsync(5_000);

      const reopened = render(<QuickInputPanel {...props({
        skills: [],
        serverId: 'srv-concurrent',
        onInsertSkill: vi.fn(),
        onRefreshSkills: vi.fn(),
        openTabRequest: { tab: 'skills', seq: 2 },
      })} />);
      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);
      expect(docxBtn().disabled).toBe(true);
      expect(docxBtn().textContent).toContain('"elapsed":"5s"');
      expect(xlsxBtn().disabled).toBe(true);
      expect(xlsxBtn().textContent).toContain('"elapsed":"5s"');

      // Cancelling docx only clears docx; xlsx continues installing
      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-cancel-docx"]')!);
      await waitFor(() => {
        expect(cancelAgentSkillOpMock).toHaveBeenCalledTimes(1);
        expect(docxBtn().disabled).toBe(false);
      });
      pendingResolvers.get('docx')?.({ ok: false, error: AGENT_SKILLS_ERROR.CANCELLED });
      await Promise.resolve();
      expect(xlsxBtn().disabled).toBe(true);
      expect(document.body.querySelector('[data-testid="qp-skill-npx-notice"]')).toBeNull();

      pendingResolvers.get('xlsx')?.({ ok: true, output: 'installed xlsx', skills: [] });
      await waitFor(() => {
        expect(xlsxBtn().textContent).toBe('quick_input.skills_npx_installed');
      });
      reopened.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hydrates activeOps from daemon LIST_RESPONSE with progress percentage and elapsed time across reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const now = 2_000_000;
      vi.setSystemTime(now);
      listAgentSkillsStateMock.mockImplementation(async (serverId: string) => {
        const { syncServerAgentSkillOps } = await import('../src/api/agent-skills-store.js');
        syncServerAgentSkillOps(serverId, [{
          opId: 'op-daemon-1',
          action: AGENT_SKILLS_ACTION.ADD,
          source: 'anthropics/skills',
          names: ['pdf'],
          startedAt: now - 12_000,
          phase: AGENT_SKILL_OP_PHASE.DOWNLOADING,
          downloadedBytes: 45,
          totalBytes: 100,
          progressPct: 45,
        }]);
        return { skills: [], remoteFinished: false };
      });

      const view = render(<QuickInputPanel {...props({
        skills: [],
        serverId: 'srv-reload',
        onInsertSkill: vi.fn(),
        onRefreshSkills: vi.fn(),
        openTabRequest: { tab: 'skills', seq: 1 },
      })} />);
      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);

      await waitFor(() => {
        const pdfBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-pdf"]')!;
        expect(pdfBtn.disabled).toBe(true);
        expect(pdfBtn.textContent).toContain('"progress":45');
        expect(pdfBtn.textContent).toContain('"elapsed":"12s"');
      });

      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-cancel-pdf"]')!);
      await waitFor(() => {
        expect(cancelAgentSkillOpMock).toHaveBeenCalledWith('srv-reload', 'op-daemon-1');
        expect(document.body.querySelector<HTMLButtonElement>('[data-testid="qp-skill-npx-install-pdf"]')!.disabled).toBe(false);
      });
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows summary-first subtitles on featured rows and enriches online search rows with local or featured summaries before fallback', async () => {
    searchDirectoryMock.mockReset();
    searchDirectoryMock.mockResolvedValue([
      { name: 'docx', source: 'anthropics/skills', installs: 99 },
      { name: 'playwright-cli', source: 'microsoft/playwright-cli', installs: 42 },
      { name: 'custom-tool', source: 'acme/custom-tool', installs: 7 },
    ]);

    const installed: AgentSkillEntry[] = [
      {
        name: 'docx',
        source: 'anthropics/skills',
        description: 'Installed custom Word skill summary',
        displayPath: '~/.agents/skills/docx',
        layer: 'user_default',
      },
    ];

    render(<QuickInputPanel {...props({
      skills: installed,
      serverId: 'srv-1',
      onInsertSkill: vi.fn(),
      openTabRequest: { tab: 'skills', seq: 1 },
    })} />);

    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);

    // Featured rows render localized summary first, before source repo
    const featuredDocxSubtitle = document.body.querySelector(
      '[data-testid="qp-skill-featured-docx"] .qp-skill-npx-source',
    )?.textContent;
    expect(featuredDocxSubtitle).toBe(
      'sharedContext.management.agentSkills.featured.summaries.docx · anthropics/skills',
    );

    const featuredBrowserSubtitle = document.body.querySelector(
      '[data-testid="qp-skill-featured-agent-browser"] .qp-skill-npx-source',
    )?.textContent;
    expect(featuredBrowserSubtitle).toBe(
      'sharedContext.management.agentSkills.featured.summaries.agentBrowser · vercel-labs/agent-browser',
    );

    // Online search enriches from local installed description > featured summary > source · installs
    const marketInput = document.body.querySelector<HTMLInputElement>('[data-testid="qp-skill-market-search"]')!;
    fireEvent.input(marketInput, { target: { value: 'doc' } });
    fireEvent.click(document.body.querySelector('[data-testid="qp-skill-npx-search"]')!);

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="qp-skill-npx-result-docx"]')).toBeTruthy();
    });

    expect(
      document.body.querySelector('[data-testid="qp-skill-npx-result-docx"] .qp-skill-npx-source')?.textContent,
    ).toBe('Installed custom Word skill summary · anthropics/skills · quick_input.skills_npx_installs:{"count":99}');

    expect(
      document.body.querySelector('[data-testid="qp-skill-npx-result-playwright-cli"] .qp-skill-npx-source')?.textContent,
    ).toBe('sharedContext.management.agentSkills.featured.summaries.playwrightCli · microsoft/playwright-cli · quick_input.skills_npx_installs:{"count":42}');

    expect(
      document.body.querySelector('[data-testid="qp-skill-npx-result-custom-tool"] .qp-skill-npx-source')?.textContent,
    ).toBe('acme/custom-tool · quick_input.skills_npx_installs:{"count":7}');
  });

  it('pauses active skill operation polling and 1s clock while document is hidden, resumes once on visible, and leaves no duplicate subscriptions', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      const now = 2_000_000;
      vi.setSystemTime(now);
      listAgentSkillsStateMock.mockImplementation(async (serverId: string) => {
        const { syncServerAgentSkillOps } = await import('../src/api/agent-skills-store.js');
        syncServerAgentSkillOps(serverId, [{
          opId: 'op-vis-1',
          action: AGENT_SKILLS_ACTION.ADD,
          source: 'anthropics/skills',
          names: ['pdf'],
          startedAt: now - 5_000,
          phase: AGENT_SKILL_OP_PHASE.DOWNLOADING,
          downloadedBytes: 20,
          totalBytes: 100,
          progressPct: 20,
        }]);
        return { skills: [], remoteFinished: false };
      });

      const view = render(<QuickInputPanel {...props({
        skills: [],
        serverId: 'srv-vis-skills',
        onInsertSkill: vi.fn(),
        onRefreshSkills: vi.fn(),
        openTabRequest: { tab: 'skills', seq: 1 },
      })} />);
      fireEvent.click(document.body.querySelector('[data-testid="qp-skill-subtab-marketplace"]')!);
      await waitFor(() => expect(listAgentSkillsStateMock).toHaveBeenCalledTimes(1));

      // Hide document -> 10s advances with ZERO listAgentSkillsState polls!
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      listAgentSkillsStateMock.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listAgentSkillsStateMock).not.toHaveBeenCalled();

      // Restore visible -> triggers 1 immediate sync + resumes 2.5s cadence without duplicates
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(listAgentSkillsStateMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_600);
      expect(listAgentSkillsStateMock).toHaveBeenCalledTimes(2);

      view.unmount();
      listAgentSkillsStateMock.mockClear();
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(listAgentSkillsStateMock).not.toHaveBeenCalled();
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      vi.useRealTimers();
    }
  });
});
