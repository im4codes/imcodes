import { describe, expect, it } from 'vitest';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_PROMPT_MAX_BYTES,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '../../shared/advisory-council.js';
import { buildAdvisoryCouncilSection } from '../../src/daemon/advisory-council-prompt.js';

function makeSlot(overrides: Partial<AdvisoryCouncilSlotConfig> = {}): AdvisoryCouncilSlotConfig {
  return {
    slotId: 'slot_a',
    roleKey: 'architect',
    roleLabel: 'Principal Architect',
    stance: 'Verify boundary conditions and modularity',
    agentType: 'codex-sdk',
    model: 'gpt-6.2-sol',
    sessionName: 'deck_sub_arch',
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AdvisoryCouncilConfig> = {}): AdvisoryCouncilConfig {
  return {
    templateId: 'balanced_3',
    defaultVisibility: ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
    timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    updatedAt: 1000,
    slots: [makeSlot()],
    ...overrides,
  };
}

describe('buildAdvisoryCouncilSection', () => {
  it('returns null when config is missing, empty, or every seat lacks a sessionName or is stopped', () => {
    expect(buildAdvisoryCouncilSection(null)).toBeNull();
    expect(buildAdvisoryCouncilSection(undefined)).toBeNull();
    expect(buildAdvisoryCouncilSection(makeConfig({ slots: [] }))).toBeNull();
    expect(buildAdvisoryCouncilSection(makeConfig({ slots: [makeSlot({ sessionName: '   ' })] }))).toBeNull();
    expect(buildAdvisoryCouncilSection(makeConfig({ slots: [makeSlot({ sessionName: undefined })] }))).toBeNull();

    const allStopped = buildAdvisoryCouncilSection(
      makeConfig({
        slots: [
          makeSlot({ slotId: 's1', sessionName: 'deck_sub_1' }),
          makeSlot({ slotId: 's2', sessionName: 'deck_sub_2' }),
        ],
      }),
      { getSession: () => ({ state: 'stopped' }) },
    );
    expect(allStopped).toBeNull();
  });

  it('excludes only explicitly stopped seats and keeps seats when lookup returns undefined or throws', () => {
    const section = buildAdvisoryCouncilSection(
      makeConfig({
        slots: [
          makeSlot({ slotId: 's1', roleLabel: 'Stopped Seat', sessionName: 'deck_sub_stopped' }),
          makeSlot({ slotId: 's2', roleLabel: 'Live Seat', sessionName: 'deck_sub_live' }),
          makeSlot({ slotId: 's3', roleLabel: 'Unknown Seat', sessionName: 'deck_sub_unknown' }),
        ],
      }),
      {
        getSession: (name) => {
          if (name === 'deck_sub_stopped') return { state: 'stopped' };
          if (name === 'deck_sub_live') return { state: 'idle' };
          throw new Error('transient store error');
        },
      },
    );
    expect(section).not.toBeNull();
    expect(section!.advisorCount).toBe(2);
    expect(section!.content).not.toContain('deck_sub_stopped');
    expect(section!.content).toContain('deck_sub_live');
    expect(section!.content).toContain('deck_sub_unknown');

    // When treatMissingAsRemoved=true (authoritative daemon store), deleted seats are excluded
    // while transient lookup errors still preserve configured seats.
    const authMap = new Map<string, { state: string }>([['deck_sub_live', { state: 'idle' }]]);
    const authSection = buildAdvisoryCouncilSection(
      makeConfig({
        slots: [
          makeSlot({ slotId: 's1', roleLabel: 'Deleted Seat', sessionName: 'deck_sub_deleted' }),
          makeSlot({ slotId: 's2', roleLabel: 'Live Seat', sessionName: 'deck_sub_live' }),
        ],
      }),
      {
        getSession: (name) => authMap.get(name),
        treatMissingAsRemoved: true,
      },
    );
    expect(authSection).not.toBeNull();
    expect(authSection!.advisorCount).toBe(1);
    expect(authSection!.content).not.toContain('deck_sub_deleted');
    expect(authSection!.content).toContain('deck_sub_live');

    authMap.delete('deck_sub_live');
    expect(
      buildAdvisoryCouncilSection(
        makeConfig({ slots: [makeSlot({ slotId: 's2', sessionName: 'deck_sub_live' })] }),
        { getSession: (name) => authMap.get(name), treatMissingAsRemoved: true },
      ),
    ).toBeNull();
  });

  it('emits deterministic sorted order, XML escaping, and review contract matching visibility', () => {
    const slotB = makeSlot({
      slotId: 'slot_b',
      roleKey: 'critic',
      roleLabel: 'Risk <Critic> & "Auditor"',
      stance: 'Spot regressions <fast>',
      agentType: 'claude-code-sdk',
      model: 'sonnet',
      sessionName: 'deck_sub_b',
    });
    const slotA = makeSlot({
      slotId: 'slot_a',
      roleKey: 'advocate',
      roleLabel: 'Product Advocate',
      stance: 'Keep UX concise',
      agentType: 'codex-sdk',
      model: 'gpt-6.2-sol',
      sessionName: 'deck_sub_a',
    });

    const sec1 = buildAdvisoryCouncilSection(
      makeConfig({
        templateId: 'tpl_"x"&<y>',
        defaultVisibility: ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC,
        timeoutSec: 180,
        slots: [slotB, slotA],
      }),
    );
    const sec2 = buildAdvisoryCouncilSection(
      makeConfig({
        templateId: 'tpl_"x"&<y>',
        defaultVisibility: ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC,
        timeoutSec: 180,
        slots: [slotA, slotB],
      }),
    );
    expect(sec1).not.toBeNull();
    expect(sec1!.content).toBe(sec2!.content);
    expect(sec1!.hash).toBe(sec2!.hash);
    expect(sec1!.content).toContain('templateId="tpl_&quot;x&quot;&amp;&lt;y&gt;"');
    expect(sec1!.content).toContain('defaultVisibility="public"');
    expect(sec1!.content).toContain('timeoutSec="180"');
    expect(sec1!.content).toContain('quick_collab_vote(action="create", reviewKind="council", visibility="public", includeHost=true, ...)');
    expect(sec1!.content).toContain('Risk &lt;Critic&gt; &amp; "Auditor"');
    expect(sec1!.content).toContain('Spot regressions &lt;fast&gt;');
    expect(sec1!.content.indexOf('deck_sub_a')).toBeLessThan(sec1!.content.indexOf('deck_sub_b'));
    expect(sec1!.content.trimEnd().endsWith('</advisory_council>')).toBe(true);
  });

  it('produces byte-identical content and hash across volatile advisor state flips and updatedAt changes', () => {
    const cfg1 = makeConfig({ updatedAt: 1000 });
    const cfg2 = makeConfig({ updatedAt: 9999999 });
    const secIdle = buildAdvisoryCouncilSection(cfg1, { getSession: () => ({ state: 'idle' }) });
    const secRunning = buildAdvisoryCouncilSection(cfg2, { getSession: () => ({ state: 'running' }) });
    expect(secIdle).not.toBeNull();
    expect(secRunning).not.toBeNull();
    expect(secIdle!.content).toBe(secRunning!.content);
    expect(secIdle!.hash).toBe(secRunning!.hash);
    expect(secIdle!.content).not.toMatch(/\b(idle|running|busy|updatedAt)\b/i);
  });

  it('stays within 2048 UTF-8 bytes under 5 extreme multi-byte advisors without breaking tags or contract', () => {
    const slots = Array.from({ length: 5 }, (_, i) => makeSlot({
      slotId: `超长席位_${i}_${'编'.repeat(20)}`,
      roleKey: `role_${i}`,
      roleLabel: `极端多字节首席参谋角色_${i}_全链路审查与风险把关`.repeat(4),
      stance: `坚持最严格边界条件检查、架构解耦和长期维护性，绝不妥协质量_${i}_`.repeat(6),
      agentType: 'agy-sdk',
      model: `gemini-ultra-enterprise-model-${i}-${'v'.repeat(40)}`,
      sessionName: `deck_sub_council_seat_${i}_${'long'.repeat(8)}`,
    }));

    const sec = buildAdvisoryCouncilSection(makeConfig({
      templateId: `template_multi_byte_${'长'.repeat(40)}`,
      defaultVisibility: ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND,
      slots,
    }));
    expect(sec).not.toBeNull();
    expect(Buffer.byteLength(sec!.content, 'utf8')).toBeLessThanOrEqual(ADVISORY_COUNCIL_PROMPT_MAX_BYTES);
    expect(sec!.content).toContain('<advisory_council ');
    expect(sec!.content).toContain('quick_collab_vote(action="create", reviewKind="council", visibility="blind", includeHost=true, ...)');
    expect(sec!.content.trimEnd().endsWith('</advisory_council>')).toBe(true);
    if (sec!.advisorCount < 5) {
      expect(sec!.content).toContain(`(+${5 - sec!.advisorCount} more)`);
    }
  });
});
