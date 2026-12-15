import { describe, expect, it } from 'vitest';
import {
  agentSkillSourceLabel,
  buildAgentSkillMarker,
  deduplicateAgentSkillMarkersAgainstText,
  isTopLevelAgentSkillEntry,
  parseAgentSkillMarkers,
  parseAgentSkillReference,
  resolveAgentSkillReference,
} from '../../shared/agent-skill-references.js';

describe('agent skill reference markers', () => {
  it('builds and parses an optional source-qualified marker', () => {
    const marker = buildAgentSkillMarker({ name: 'writer', source: 'team/skills' });
    expect(marker).toBe('$$(writer@team/skills)');
    expect(parseAgentSkillReference('writer@team/skills')).toEqual({ name: 'writer', source: 'team/skills' });
    expect(parseAgentSkillMarkers(`x ${marker} ${marker}`)).toEqual(['writer@team/skills']);
  });

  it('disambiguates duplicate skill names across layers/sources when sibling skills are supplied', () => {
    const projectSkill = { name: 'writer', source: 'team/skills', uri: 'skill://project/writer', layer: 'project' as const };
    const userSkill = { name: 'writer', source: 'team/skills', uri: 'skill://user/writer', layer: 'user' as const };
    const handMadeProject = { name: 'custom', layer: 'project' as const };
    const handMadeUser = { name: 'custom', layer: 'user' as const };
    const all = [projectSkill, userSkill, handMadeProject, handMadeUser];

    expect(buildAgentSkillMarker(projectSkill, all)).toBe('$$(writer@skill://project/writer)');
    expect(buildAgentSkillMarker(userSkill, all)).toBe('$$(writer@skill://user/writer)');
    expect(buildAgentSkillMarker(handMadeProject, all)).toBe('$$(custom@project:custom)');
    expect(buildAgentSkillMarker(handMadeUser, all)).toBe('$$(custom@user:custom)');
  });

  it('skips parenthesized or >300-char sources and always round-trips through parseAgentSkillMarkers', () => {
    const parensUser = {
      name: 'writer',
      source: 'https://example.org/team(release)/writer',
      uri: 'skill://user/writer',
      layer: 'user' as const,
    };
    const longSourceProject = {
      name: 'writer',
      source: `https://example.org/${'a'.repeat(280)}`,
      uri: 'skill://project/writer',
      layer: 'project' as const,
    };
    const exact300Source = {
      name: 'writer',
      source: `https://example.org/${'b'.repeat(300 - 'writer@https://example.org/'.length)}`,
      uri: 'skill://managed/writer',
      layer: 'user' as const,
    };
    const all = [parensUser, longSourceProject, exact300Source];

    const parensMarker = buildAgentSkillMarker(parensUser, all);
    expect(parensMarker).toBe('$$(writer@skill://user/writer)');
    expect(parseAgentSkillMarkers(parensMarker)).toEqual(['writer@skill://user/writer']);

    const longMarker = buildAgentSkillMarker(longSourceProject, all);
    expect(longMarker).toBe('$$(writer@skill://project/writer)');
    expect(parseAgentSkillMarkers(longMarker)).toEqual(['writer@skill://project/writer']);

    const boundaryMarker = buildAgentSkillMarker(exact300Source, all);
    expect(boundaryMarker).toBe(`$$(writer@${exact300Source.source})`);
    expect(parseAgentSkillMarkers(boundaryMarker)).toEqual([`writer@${exact300Source.source}`]);

    // Single skill with parenthesized source and no uri/displayPath falls back safely to bare name
    const singleInvalidSource = {
      name: 'solo',
      source: 'https://example.org/team(release)/solo',
    };
    const singleMarker = buildAgentSkillMarker(singleInvalidSource, [singleInvalidSource]);
    expect(singleMarker).toBe('$$(solo)');
    expect(parseAgentSkillMarkers(singleMarker)).toEqual(['solo']);
  });

  it('rejects unsafe references and provides a stable source fallback', () => {
    expect(parseAgentSkillReference('writer)')).toBeNull();
    expect(parseAgentSkillReference('../writer')).toBeNull();
    expect(parseAgentSkillReference('writer@')).toBeNull();
    expect(agentSkillSourceLabel({ name: 'writer' })).toBe('~/.agents/skills/writer');
  });

  it('keeps direct payloads and rejects deeper registry paths cross-platform', () => {
    const topLevel = [
      '~/.agents/skills/writer',
      '~/.claude/skills/openspec-explore',
      '~/.codex/skills/openspec-apply/SKILL.md',
      '~/.gemini/skills/openspec-propose',
      '~/.cursor/skills/cursor-skill',
      '~/.qwen/skills/qwen-skill',
      '~/.opencode/skills/opencode-skill',
      '~/.openclaw/skills/claw-skill',
      '.claude/skills/proj-skill',
      '.codex\\skills\\proj-codex\\skill.md',
      '~/.imcodes/skills/writer.md',
      '~/.imcodes/skills/writer/SKILL.md',
      '.imc\\skills\\writer\\skill.md',
      'skill://project_escape_hatch/writer',
      'skill://user_default/writer%2FSKILL.md',
    ];
    const nested = [
      '~/.claude/skills/group/sub/SKILL.md',
      '.claude/skills/group/sub/SKILL.md',
      '~/.imcodes/skills/category/writer.md',
      '.imc/skills/category/writer/SKILL.md',
      'skill://user_default/category%2Fwriter',
    ];
    for (const displayPath of topLevel) expect(isTopLevelAgentSkillEntry({ displayPath })).toBe(true);
    for (const displayPath of nested) expect(isTopLevelAgentSkillEntry({ displayPath })).toBe(false);
  });

  it('deduplicates canonical mounted markers against equivalent bare or alternate text references without suppressing ambiguous duplicates', () => {
    const uniqueReview = {
      name: 'review',
      source: 'team/review',
      uri: 'skill://project/review',
      layer: 'project' as const,
    };
    const projDeploy = {
      name: 'deploy',
      source: 'project/deploy',
      uri: 'skill://project/deploy',
      layer: 'project' as const,
    };
    const userDeploy = {
      name: 'deploy',
      source: 'user/deploy',
      uri: 'skill://user/deploy',
      layer: 'user' as const,
    };
    const all = [uniqueReview, projDeploy, userDeploy];

    expect(resolveAgentSkillReference({ name: 'review' }, all)).toBe(uniqueReview);
    expect(resolveAgentSkillReference({ name: 'deploy' }, all)).toBeUndefined();
    expect(resolveAgentSkillReference({ name: 'deploy', source: 'project/deploy' }, all)).toBe(projDeploy);

    // Bare $$(review) or alternate uri matches unique $$(review@team/review) -> deduplicated
    expect(
      deduplicateAgentSkillMarkersAgainstText(['$$(review@team/review)'], 'run $$(review) now', all),
    ).toEqual([]);
    expect(
      deduplicateAgentSkillMarkersAgainstText(['$$(review@team/review)'], 'run $$(review@skill://project/review)', all),
    ).toEqual([]);

    // Ambiguous bare $$(deploy) does NOT drop explicit qualified mounts
    expect(
      deduplicateAgentSkillMarkersAgainstText(
        ['$$(deploy@project/deploy)', '$$(deploy@user/deploy)'],
        'run $$(deploy)',
        all,
      ),
    ).toEqual(['$$(deploy@project/deploy)', '$$(deploy@user/deploy)']);

    // Explicit qualified $$(deploy@project/deploy) drops only project/deploy and retains user/deploy
    expect(
      deduplicateAgentSkillMarkersAgainstText(
        ['$$(deploy@project/deploy)', '$$(deploy@user/deploy)'],
        'run $$(deploy@project/deploy)',
        all,
      ),
    ).toEqual(['$$(deploy@user/deploy)']);
  });
});
