/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { createRef } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSkillEntry } from '@shared/agent-skills.js';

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
});
