import { describe, expect, it } from 'vitest';
import {
  AGENT_SKILL_CATEGORY,
  agentSkillCategoryKey,
  agentSkillDirectoryGroup,
  agentSkillDisplayTitle,
  agentSkillPrimaryGroup,
  agentSkillSourceLabel,
  buildAgentSkillMarker,
  deduplicateAgentSkillMarkersAgainstText,
  deduplicateAgentSkills,
  filterAgentSkills,
  isProjectAgentSkillGroup,
  isTopLevelAgentSkillEntry,
  parseAgentSkillMarkers,
  parseAgentSkillReference,
  parseAgentSkillSearchQuery,
  resolveAgentSkillReference,
  scanAgentSkillReferenceAt,
  splitTextByAgentSkillReferences,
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

  it('extracts directory groups, project scope, and functional categories cleanly', () => {
    expect(agentSkillDirectoryGroup({ displayPath: '.claude/skills/openspec-apply-change', layer: 'project' })).toBe('.claude/skills');
    expect(agentSkillDirectoryGroup({ displayPath: '~/.agents/skills/wecomcli-calendar', layer: 'user' })).toBe('~/.agents/skills');
    expect(agentSkillDirectoryGroup({ displayPath: '~/.claude/skills/agents-sdk', layer: 'user' })).toBe('~/.claude/skills');
    expect(agentSkillDirectoryGroup({ displayPath: '~/.gemini/skills/graphify', layer: 'user' })).toBe('~/.gemini/skills');
    expect(agentSkillDirectoryGroup({ displayPath: '.codex\\skills\\my-skill\\SKILL.md', layer: 'project' })).toBe('.codex/skills');
    expect(agentSkillDirectoryGroup({ layer: 'project' })).toBe('project');
    expect(agentSkillDirectoryGroup({ layer: 'user' })).toBe('user');
    expect(agentSkillDirectoryGroup({})).toBe('other');

    expect(agentSkillPrimaryGroup({ source: 'WeComTeam/wecom-cli', author: 'wecom', displayPath: '~/.agents/skills/wecomcli-calendar', layer: 'user_default' })).toBe('WeComTeam/wecom-cli');
    expect(agentSkillPrimaryGroup({ author: 'openspec', displayPath: '.claude/skills/openspec-apply-change', layer: 'project_escape_hatch' })).toBe('openspec');
    expect(agentSkillPrimaryGroup({ displayPath: '.claude/skills/openspec-apply-change', layer: 'project_escape_hatch' })).toBe('.claude/skills');
    expect(agentSkillPrimaryGroup({ displayPath: '~/.claude/skills/agents-sdk', layer: 'user_default' })).toBe('~/.claude/skills');
    expect(agentSkillPrimaryGroup({ layer: 'project_escape_hatch' })).toBe('project');
    expect(agentSkillPrimaryGroup({ layer: 'user_default' })).toBe('user');
    expect(agentSkillDisplayTitle({ name: 'wecomcli-calendar', title: '企业微信日程技能' })).toBe('企业微信日程技能');
    expect(agentSkillDisplayTitle({ name: 'custom-tool' })).toBe('custom-tool');

    expect(isProjectAgentSkillGroup('.claude/skills')).toBe(true);
    expect(isProjectAgentSkillGroup('project')).toBe(true);
    expect(isProjectAgentSkillGroup('~/.agents/skills')).toBe(false);
    expect(isProjectAgentSkillGroup('WeComTeam/wecom-cli', { displayPath: '~/.agents/skills/wecomcli-doc', layer: 'user_default' })).toBe(false);
    expect(isProjectAgentSkillGroup('user')).toBe(false);

    expect(agentSkillCategoryKey({ name: 'docx', description: 'Word' })).toBe(AGENT_SKILL_CATEGORY.OFFICE);
    expect(agentSkillCategoryKey({ name: 'wecomcli-calendar', description: 'Schedule', source: 'WeComTeam/wecom-cli' })).toBe(AGENT_SKILL_CATEGORY.COLLABORATION);
    expect(agentSkillCategoryKey({ name: 'wrangler', description: 'Cloudflare Workers CLI' })).toBe(AGENT_SKILL_CATEGORY.CLOUD);
    expect(agentSkillCategoryKey({ name: 'openspec-explore', description: 'Explore change' })).toBe(AGENT_SKILL_CATEGORY.ENGINEERING);
    expect(agentSkillCategoryKey({ name: 'playwright-cli', description: 'Browser automation' })).toBe(AGENT_SKILL_CATEGORY.AUTOMATION);
    expect(agentSkillCategoryKey({ name: 'frontend-design', description: 'Design UI' })).toBe(AGENT_SKILL_CATEGORY.DESIGN);
    expect(agentSkillCategoryKey({ name: 'my-custom-tool', description: 'Internal helper' })).toBe(AGENT_SKILL_CATEGORY.OTHER);
  });

  it('parses npx commands, shorthands, and prefix qualifiers without breaking ordinary or $ filtering', () => {
    expect(parseAgentSkillSearchQuery('npx skills find cloudflare')).toEqual({
      raw: 'npx skills find cloudflare',
      terms: ['cloudflare'],
      isNpxCommand: true,
      onlineQuery: 'cloudflare',
    });
    expect(parseAgentSkillSearchQuery('npx -y skills add anthropics/skills --skill pdf -g')).toEqual({
      raw: 'npx -y skills add anthropics/skills --skill pdf -g',
      terms: [],
      npxSource: 'anthropics/skills',
      npxSkill: 'pdf',
      isNpxCommand: true,
      onlineQuery: 'pdf',
    });
    expect(parseAgentSkillSearchQuery('skills i WeComTeam/wecom-cli@wecomcli-doc')).toEqual({
      raw: 'skills i WeComTeam/wecom-cli@wecomcli-doc',
      terms: [],
      npxSource: 'WeComTeam/wecom-cli',
      npxSkill: 'wecomcli-doc',
      isNpxCommand: true,
      onlineQuery: 'wecomcli-doc',
    });
    expect(parseAgentSkillSearchQuery('dir:.claude cat:engineering mounted:true apply')).toEqual({
      raw: 'dir:.claude cat:engineering mounted:true apply',
      terms: ['apply'],
      dirFilter: '.claude',
      categoryFilter: 'engineering',
      mountedFilter: true,
      isNpxCommand: false,
      onlineQuery: 'apply',
    });

    const skills = [
      {
        name: 'openspec-apply-change',
        description: 'Apply OpenSpec change',
        displayPath: '.claude/skills/openspec-apply-change',
        layer: 'project' as const,
      },
      {
        name: 'wecomcli-doc',
        description: 'WeCom doc helper',
        source: 'WeComTeam/wecom-cli',
        displayPath: '~/.agents/skills/wecomcli-doc',
        layer: 'user' as const,
      },
      {
        name: 'wrangler',
        description: 'Cloudflare Workers CLI',
        displayPath: '~/.claude/skills/wrangler',
        layer: 'user' as const,
      },
    ];
    expect(filterAgentSkills(skills, 'group:wecom-cli').map((s) => s.name)).toEqual(['wecomcli-doc']);
    expect(filterAgentSkills(skills, 'dir:.claude/skills').map((s) => s.name)).toEqual(['openspec-apply-change']);
    expect(filterAgentSkills(skills, 'dir:~/.claude').map((s) => s.name)).toEqual(['wrangler']);
    expect(filterAgentSkills(skills, 'layer:project').map((s) => s.name)).toEqual(['openspec-apply-change']);
    expect(filterAgentSkills(skills, 'cat:cloud').map((s) => s.name)).toEqual(['wrangler']);
    expect(filterAgentSkills(skills, 'npx skills find wecom doc').map((s) => s.name)).toEqual(['wecomcli-doc']);
    expect(filterAgentSkills(skills, 'npx skills add WeComTeam/wecom-cli --skill wecomcli-doc').map((s) => s.name)).toEqual(['wecomcli-doc']);
    expect(
      filterAgentSkills(skills, 'mounted:true', {
        mountedMarkers: new Set([buildAgentSkillMarker(skills[2]!, skills)]),
      }).map((s) => s.name),
    ).toEqual(['wrangler']);
  });

  it('deduplicates copies across directories/registries while keeping distinct explicit sources', () => {
    const deduped = deduplicateAgentSkills([
      { name: 'wrangler', description: '', displayPath: '~/.imcodes/skills/wrangler', uri: 'skill://user/wrangler', layer: 'user' as const },
      { name: 'wrangler', description: 'Cloudflare CLI', displayPath: '~/.claude/skills/wrangler', uri: 'skill://user_default/wrangler', layer: 'user_default' as const },
      { name: 'openspec-apply-change', description: 'Global', displayPath: '~/.claude/skills/openspec-apply-change', layer: 'user_default' as const },
      { name: 'openspec-apply-change', description: 'Project', displayPath: '.claude/skills/openspec-apply-change', layer: 'project_escape_hatch' as const },
      { name: 'wecomcli-doc', description: 'User copy', displayPath: '~/.claude/skills/wecomcli-doc', layer: 'user_default' as const },
      { name: 'wecomcli-doc', description: 'Repo copy', source: 'WeComTeam/wecom-cli', displayPath: '~/.agents/skills/wecomcli-doc', layer: 'user_default' as const },
      { name: 'locked', description: 'Project locked', displayPath: '.claude/skills/locked', layer: 'project_escape_hatch' as const },
      { name: 'locked', description: 'User locked', source: 'team/locked', displayPath: '~/.agents/skills/locked', layer: 'user_default' as const },
      { name: 'deploy', description: 'Team deploy', source: 'team/deploy', displayPath: '.claude/skills/deploy', layer: 'project_escape_hatch' as const },
      { name: 'deploy', description: 'Personal deploy', source: 'user/personal', displayPath: '~/.claude/skills/deploy', layer: 'user_default' as const },
      { name: 'writer', description: 'User writer', source: 'https://example.org/team(release)/writer', uri: 'skill://user/writer', layer: 'user' as const },
      { name: 'writer', description: 'Project writer', source: 'https://example.org/' + 'a'.repeat(280), uri: 'skill://project/writer', layer: 'project' as const },
    ]);

    expect(deduped.map((s) => [s.name, s.source ?? s.displayPath])).toEqual([
      ['wrangler', '~/.claude/skills/wrangler'],
      ['openspec-apply-change', '.claude/skills/openspec-apply-change'],
      ['wecomcli-doc', 'WeComTeam/wecom-cli'],
      ['locked', '.claude/skills/locked'],
      ['deploy', 'team/deploy'],
      ['deploy', 'user/personal'],
      ['writer', 'https://example.org/team(release)/writer'],
      ['writer', 'https://example.org/' + 'a'.repeat(280)],
    ]);
    // Winning object preserves exact identity without borrowing source from losing copy
    expect(deduped.find((s) => s.name === 'locked')?.source).toBeUndefined();
  });

  it('splits text by valid skill markers in O(n) while ignoring malformed, nested, or oversized openers', () => {
    expect(splitTextByAgentSkillReferences('')).toEqual([]);
    expect(splitTextByAgentSkillReferences('plain text without skills')).toEqual([
      { type: 'text', value: 'plain text without skills', start: 0, end: 25 },
    ]);

    expect(
      splitTextByAgentSkillReferences(
        '$$(remote-host-tools@skill://user_default/remote-host-tools) check $$(docx) and $$(custom@project:custom)',
      ),
    ).toEqual([
      {
        type: 'skill',
        value: '$$(remote-host-tools@skill://user_default/remote-host-tools)',
        start: 0,
        end: 60,
        name: 'remote-host-tools',
        source: 'skill://user_default/remote-host-tools',
      },
      { type: 'text', value: ' check ', start: 60, end: 67 },
      { type: 'skill', value: '$$(docx)', start: 67, end: 75, name: 'docx' },
      { type: 'text', value: ' and ', start: 75, end: 80 },
      {
        type: 'skill',
        value: '$$(custom@project:custom)',
        start: 80,
        end: 105,
        name: 'custom',
        source: 'project:custom',
      },
    ]);

    // Unclosed, nested parens, newlines, invalid names, and >300-char bodies stay plain text
    // while still picking up valid subsequent markers (including overlapping $$(foo$$(bar))).
    const oversizedNoClose = `$$(${'a'.repeat(305)} $$(docx)`;
    expect(splitTextByAgentSkillReferences(oversizedNoClose)).toEqual([
      { type: 'text', value: `$$(${'a'.repeat(305)} `, start: 0, end: 309 },
      { type: 'skill', value: '$$(docx)', start: 309, end: 317, name: 'docx' },
    ]);

    expect(splitTextByAgentSkillReferences('$$(foo$$(docx))')).toEqual([
      { type: 'text', value: '$$(foo', start: 0, end: 6 },
      { type: 'skill', value: '$$(docx)', start: 6, end: 14, name: 'docx' },
      { type: 'text', value: ')', start: 14, end: 15 },
    ]);

    const boundaryValid = `$$(writer@${'b'.repeat(300 - 'writer@'.length)})`;
    expect(splitTextByAgentSkillReferences(boundaryValid)).toEqual([
      {
        type: 'skill',
        value: boundaryValid,
        start: 0,
        end: boundaryValid.length,
        name: 'writer',
        source: 'b'.repeat(300 - 'writer@'.length),
      },
    ]);

    const boundaryOversized = `$$(writer@${'b'.repeat(301 - 'writer@'.length)})`;
    expect(splitTextByAgentSkillReferences(boundaryOversized)).toEqual([
      { type: 'text', value: boundaryOversized, start: 0, end: boundaryOversized.length },
    ]);

    for (const malformed of [
      '$$(unclosed',
      '$$(foo(bar))',
      '$$(UPPERCASE)',
      '$$(a\nb)',
      '$$()',
    ]) {
      expect(splitTextByAgentSkillReferences(malformed)).toEqual([
        { type: 'text', value: malformed, start: 0, end: malformed.length },
      ]);
    }

    // Boundary overlap when $$( starts near the 300-char cutoff
    const overlapAtCutoff = `$$(${'a'.repeat(299)}$$(docx)`;
    expect(splitTextByAgentSkillReferences(overlapAtCutoff)).toEqual([
      { type: 'text', value: `$$(${'a'.repeat(299)}`, start: 0, end: 302 },
      { type: 'skill', value: '$$(docx)', start: 302, end: 310, name: 'docx' },
    ]);
    expect(scanAgentSkillReferenceAt('x $$(docx)', 0).matched).toBe(false);
  });
});
