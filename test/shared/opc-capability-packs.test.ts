import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_SKILLS_FEATURED_CATALOG,
  groupAgentSkillSelectionsBySource,
  isAgentSkillName,
  isAgentSkillSource,
} from '../../shared/agent-skills.js';
import {
  OPC_CAPABILITY_BLUEPRINT_IDS,
  OPC_CAPABILITY_BLUEPRINT_ID_LIST,
  OPC_CAPABILITY_PACKS,
  getOpcCapabilityPack,
  getOpcDepartmentCapabilities,
  groupOpcSkillsBySource,
  isOpcMcpConfigured,
  isOpcSkillInstalled,
  recommendOpcCapabilitiesForDepartment,
} from '../../shared/opc-capability-packs.js';

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

function readPath(obj: unknown, keyPath: string): unknown {
  return keyPath.split('.').reduce<unknown>((current, segment) => (
    current && typeof current === 'object' ? (current as Record<string, unknown>)[segment] : undefined
  ), obj);
}

describe('opc-capability-packs', () => {
  it('defines all 7 required blueprints with exact skills and MCP entries and leaves featured catalog untouched', () => {
    expect(AGENT_SKILLS_FEATURED_CATALOG).toHaveLength(14);
    expect(OPC_CAPABILITY_BLUEPRINT_ID_LIST).toEqual([
      'foreign_trade_soho',
      'ecommerce_store',
      'content_media',
      'consulting_agency',
      'indie_saas',
      'general_owner',
      'blank_custom',
    ]);
    expect(Object.keys(OPC_CAPABILITY_PACKS).sort()).toEqual([...OPC_CAPABILITY_BLUEPRINT_ID_LIST].sort());

    const expectedSkills: Record<string, string[]> = {
      foreign_trade_soho: [
        'googleworkspace/cli:gws-gmail',
        'googleworkspace/cli:gws-gmail-send',
        'googleworkspace/cli:gws-gmail-triage',
        'coreyhaines31/marketingskills:cold-email',
        'coreyhaines31/marketingskills:email-sequence',
        'anthropics/skills:xlsx',
        'anthropics/skills:pdf',
        'anthropics/knowledge-work-plugins:invoice-chase',
        'vercel-labs/agent-browser:agent-browser',
      ],
      ecommerce_store: [
        'coreyhaines31/marketingskills:copywriting',
        'coreyhaines31/marketingskills:marketing-psychology',
        'coreyhaines31/marketingskills:page-cro',
        'coreyhaines31/marketingskills:paid-ads',
        'coreyhaines31/marketingskills:seo-audit',
        'heygen-com/hyperframes:product-launch-video',
        'anthropics/skills:xlsx',
        'vercel-labs/agent-browser:agent-browser',
      ],
      content_media: [
        'heygen-com/hyperframes:hyperframes',
        'heygen-com/hyperframes:general-video',
        'remotion-dev/skills:remotion-create',
        'remotion-dev/skills:remotion-captions',
        'coreyhaines31/marketingskills:content-strategy',
        'coreyhaines31/marketingskills:copywriting',
        'coreyhaines31/marketingskills:social-content',
        'anthropics/skills:canvas-design',
        'mattpocock/skills:research',
      ],
      consulting_agency: [
        'anthropics/skills:docx',
        'anthropics/skills:pptx',
        'anthropics/skills:pdf',
        'anthropics/skills:doc-coauthoring',
        'mattpocock/skills:research',
        'coreyhaines31/marketingskills:sales-enablement',
        'googleworkspace/cli:gws-gmail',
        'anthropics/knowledge-work-plugins:invoice-chase',
      ],
      indie_saas: [
        'obra/superpowers:brainstorming',
        'obra/superpowers:writing-plans',
        'anthropics/skills:frontend-design',
        'microsoft/playwright-cli:playwright-cli',
        'coreyhaines31/marketingskills:seo-audit',
        'coreyhaines31/marketingskills:copywriting',
        'coreyhaines31/marketingskills:email-sequence',
      ],
      general_owner: [
        'anthropics/skills:docx',
        'anthropics/skills:xlsx',
        'anthropics/skills:pptx',
        'anthropics/skills:pdf',
        'googleworkspace/cli:gws-gmail',
        'googleworkspace/cli:gws-gmail-triage',
        'googleworkspace/cli:gws-calendar',
        'mattpocock/skills:research',
        'vercel-labs/agent-browser:agent-browser',
      ],
      blank_custom: [
        'anthropics/skills:docx',
        'anthropics/skills:xlsx',
        'anthropics/skills:pdf',
        'mattpocock/skills:research',
      ],
    };

    const expectedMcps: Record<string, string[]> = {
      foreign_trade_soho: ['gmail-email:gmail', 'imap-email:imap', 'google-workspace:google-workspace'],
      ecommerce_store: ['gmail-email:gmail', 'playwright:playwright'],
      content_media: ['ffmpeg-video:ffmpeg', 'gmail-email:gmail', 'notion-kb:notion'],
      consulting_agency: ['gmail-email:gmail', 'google-workspace:google-workspace', 'notion-kb:notion'],
      indie_saas: ['github:github', 'playwright:playwright', 'stripe:stripe'],
      general_owner: ['gmail-email:gmail', 'google-workspace:google-workspace', 'notion-kb:notion'],
      blank_custom: ['gmail-email:gmail'],
    };

    for (const id of OPC_CAPABILITY_BLUEPRINT_ID_LIST) {
      const pack = getOpcCapabilityPack(id);
      expect(pack.blueprintId).toBe(id);
      expect(pack.skills.map((s) => `${s.source}:${s.name}`)).toEqual(expectedSkills[id]);
      expect(pack.mcps.map((m) => `${m.id}:${m.registryQuery}`)).toEqual(expectedMcps[id]);

      const skillIds = new Set<string>();
      const skillPairs = new Set<string>();
      for (const skill of pack.skills) {
        expect(isAgentSkillSource(skill.source), `${id}:${skill.source}`).toBe(true);
        expect(isAgentSkillName(skill.name), `${id}:${skill.name}`).toBe(true);
        expect(skillIds.has(skill.id), `duplicate skill id ${id}:${skill.id}`).toBe(false);
        expect(skillPairs.has(`${skill.source}:${skill.name}`), `duplicate skill pair ${id}:${skill.source}:${skill.name}`).toBe(false);
        skillIds.add(skill.id);
        skillPairs.add(`${skill.source}:${skill.name}`);
      }

      const mcpIds = new Set<string>();
      for (const mcp of pack.mcps) {
        expect(mcpIds.has(mcp.id), `duplicate mcp id ${id}:${mcp.id}`).toBe(false);
        mcpIds.add(mcp.id);
      }
    }
  });

  it('safely falls back to blank_custom for unknown blueprint IDs', () => {
    const unknown = getOpcCapabilityPack('nonexistent_blueprint');
    expect(unknown.blueprintId).toBe(OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM);

    const deptUnknown = getOpcDepartmentCapabilities('nonexistent_blueprint', 'finance');
    expect(deptUnknown.skills.map((s) => s.id)).toEqual(['xlsx', 'pdf']);
    expect(getOpcDepartmentCapabilities('foreign_trade_soho', '   ')).toEqual({ skills: [], mcps: [] });
  });

  it('filters department capabilities and matches bilingual CN/EN department names and duties without duplicates', () => {
    const sales = getOpcDepartmentCapabilities('foreign_trade_soho', 'SALES');
    expect(sales.skills.some((s) => s.id === 'cold-email')).toBe(true);
    expect(sales.mcps.some((m) => m.id === 'gmail-email')).toBe(true);

    expect(recommendOpcCapabilitiesForDepartment({})).toEqual({ skills: [], mcps: [] });
    expect(recommendOpcCapabilitiesForDepartment({ blueprintId: 'unknown' })).toEqual({ skills: [], mcps: [] });

    const mixed = recommendOpcCapabilitiesForDepartment({
      blueprintId: 'foreign_trade_soho',
      departmentName: '外贸邮件与财务部',
      duty: 'Handle cold email outreach, inquiry triage, and invoice follow-up',
    });
    const skillIds = mixed.skills.map((s) => s.id);
    const mcpIds = mixed.mcps.map((m) => m.id);
    expect(new Set(skillIds).size).toBe(skillIds.length);
    expect(new Set(mcpIds).size).toBe(mcpIds.length);
    expect(skillIds).toEqual(expect.arrayContaining(['gws-gmail', 'cold-email', 'invoice-chase', 'xlsx', 'pdf']));
    expect(mcpIds).toEqual(expect.arrayContaining(['gmail-email', 'imap-email', 'google-workspace', 'stripe']));
    // Pack entries are ordered ahead of cross-pack additions like stripe.
    expect(mcpIds.indexOf('gmail-email')).toBeLessThan(mcpIds.indexOf('stripe'));

    const video = recommendOpcCapabilitiesForDepartment({
      departmentName: 'Video Production',
      duty: '剪辑字幕与社媒发布',
    });
    expect(video.skills.map((s) => s.id)).toEqual(expect.arrayContaining(['remotion-captions', 'social-content']));
    expect(video.mcps.map((m) => m.id)).toContain('ffmpeg-video');

    // Bare '开发' must NOT match '开发信' in foreign trade departments.
    const coldOutreach = recommendOpcCapabilitiesForDepartment({
      blueprintId: 'foreign_trade_soho',
      departmentName: '海外获客与开发信部',
      duty: '开发信撰写、询盘回复与跟单',
    });
    for (const engSkill of ['brainstorming', 'writing-plans', 'frontend-design', 'playwright-cli']) {
      expect(coldOutreach.skills.map((s) => s.id)).not.toContain(engSkill);
    }
    expect(coldOutreach.skills.map((s) => s.id)).toEqual(expect.arrayContaining(['gws-gmail', 'cold-email', 'email-sequence']));

    // Explicit Chinese software-development terms still match engineering skills.
    const softwareEng = recommendOpcCapabilitiesForDepartment({
      departmentName: '软件开发部',
      duty: '负责前端开发与自动化测试',
    });
    expect(softwareEng.skills.map((s) => s.id)).toEqual(expect.arrayContaining(['brainstorming', 'writing-plans', 'frontend-design', 'playwright-cli']));

    // packOnlyWhenMatched scopes matched departments strictly to the active industry pack.
    const foreignTradePackSkillIds = new Set(getOpcCapabilityPack('foreign_trade_soho').skills.map((s) => s.id));
    const foreignTradePackMcpIds = new Set(getOpcCapabilityPack('foreign_trade_soho').mcps.map((m) => m.id));
    const scopedOutreach = recommendOpcCapabilitiesForDepartment({
      blueprintId: 'foreign_trade_soho',
      departmentName: '海外获客与开发信部',
      duty: '负责外贸开发信、邮件跟进与客户报价',
      packOnlyWhenMatched: true,
    });
    expect(scopedOutreach.skills.length).toBeGreaterThan(0);
    expect(scopedOutreach.skills.every((s) => foreignTradePackSkillIds.has(s.id))).toBe(true);
    expect(scopedOutreach.mcps.every((m) => foreignTradePackMcpIds.has(m.id))).toBe(true);

    // Custom out-of-pack department still falls back to cross-pack recommendations.
    const customVideo = recommendOpcCapabilitiesForDepartment({
      blueprintId: 'foreign_trade_soho',
      departmentName: '短视频拍摄部',
      duty: '拍摄剪辑字幕',
      packOnlyWhenMatched: true,
    });
    expect(customVideo.skills.map((s) => s.id)).toEqual(expect.arrayContaining(['hyperframes', 'remotion-captions']));
    expect(customVideo.mcps.map((m) => m.id)).toContain('ffmpeg-video');
  });

  it('reuses groupAgentSkillSelectionsBySource and matches installed skills/MCPs without false positives', () => {
    const pack = getOpcCapabilityPack('foreign_trade_soho');
    expect(groupOpcSkillsBySource(pack.skills)).toEqual(groupAgentSkillSelectionsBySource(pack.skills));

    expect(isOpcSkillInstalled(
      { source: 'googleworkspace/cli', name: 'gws-gmail' },
      [{ name: 'GWS-GMAIL', source: 'GoogleWorkspace/CLI' }],
    )).toBe(true);
    // Daemon installs skills strictly by directory name, so a same-name skill from another repo must be treated as installed.
    expect(isOpcSkillInstalled(
      { source: 'googleworkspace/cli', name: 'gws-gmail' },
      [{ name: 'gws-gmail', source: 'other/repo' }],
    )).toBe(true);
    expect(isOpcSkillInstalled(
      { source: 'anthropics/skills', name: 'pdf' },
      [{ name: 'pdf' }],
    )).toBe(true);
    expect(isOpcSkillInstalled(
      { source: 'anthropics/skills', name: 'pdf' },
      [{ name: 'docx', source: 'anthropics/skills' }],
    )).toBe(false);

    expect(isOpcMcpConfigured(
      { id: 'imap-email', registryQuery: 'imap' },
      [{ name: 'sitemap-helper' }, { name: 'imcodes-memory' }],
    )).toBe(false);
    expect(isOpcMcpConfigured(
      { id: 'imap-email', registryQuery: 'imap' },
      [{ name: 'mail-imap-bridge' }],
    )).toBe(true);
    expect(isOpcMcpConfigured(
      { id: 'google-workspace', registryQuery: 'google-workspace' },
      [{ name: 'custom-gws', packageName: '@acme/google_workspace-mcp' }],
    )).toBe(true);
    // Package publisher scope must NOT masquerade as tool identity.
    expect(isOpcMcpConfigured(
      { id: 'stripe', registryQuery: 'stripe' },
      [{ name: 'docs-mcp', packageName: '@stripe/docs-mcp-server' }],
    )).toBe(false);
    expect(isOpcMcpConfigured(
      { id: 'github', registryQuery: 'github' },
      [{ name: 'docs-mcp', packageName: 'io.github.acme/docs-mcp' }],
    )).toBe(false);
    expect(isOpcMcpConfigured(
      { id: 'stripe', registryQuery: 'stripe' },
      [{ name: 'billing', packageName: '@stripe/mcp' }],
    )).toBe(true);
    // Legitimate GitHub alias + Copilot MCP host must be detected.
    expect(isOpcMcpConfigured(
      { id: 'github', registryQuery: 'github' },
      [{ name: 'gh', url: 'https://api.githubcopilot.com/mcp/' }],
    )).toBe(true);
    expect(isOpcMcpConfigured(
      { id: 'github', registryQuery: 'github' },
      [{ name: 'gh-pages' }],
    )).toBe(false);
    expect(isOpcMcpConfigured(
      { id: 'stripe', registryQuery: 'stripe' },
      [{ name: 'payments', url: 'https://mcp.stripe.com/v1' }],
    )).toBe(true);
    expect(isOpcMcpConfigured(
      { id: 'stripe', registryQuery: 'stripe' },
      [{ name: 'payments', url: 'https://stripe.example.com/v1' }],
    )).toBe(false);
  });

  it('has every blueprint, skill, and MCP i18n key present and non-empty in all 7 locales', () => {
    const keySet = new Set<string>();
    for (const id of OPC_CAPABILITY_BLUEPRINT_ID_LIST) {
      const pack = getOpcCapabilityPack(id);
      keySet.add(pack.titleKey);
      keySet.add(pack.summaryKey);
      for (const skill of pack.skills) {
        keySet.add(skill.titleKey);
        keySet.add(skill.summaryKey);
      }
      for (const mcp of pack.mcps) {
        keySet.add(mcp.titleKey);
        keySet.add(mcp.summaryKey);
        keySet.add(mcp.setupPromptKey);
      }
    }

    const localeMaps = new Map<string, Record<string, unknown>>();
    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(resolve(process.cwd(), `web/src/i18n/locales/${locale}.json`), 'utf8')) as Record<string, unknown>;
      localeMaps.set(locale, json);
      for (const key of keySet) {
        const value = readPath(json, key);
        expect(value, `${locale}:${key}`).toEqual(expect.any(String));
        expect((value as string).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }

    // Verify full structural key parity across opcCapabilities.* for all 7 locales.
    const flattenKeys = (obj: unknown, prefix = ''): string[] => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const next = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...flattenKeys(v, next));
        else out.push(next);
      }
      return out.sort();
    };
    const enKeys = flattenKeys(localeMaps.get('en')!.opcCapabilities);
    expect(enKeys.length).toBeGreaterThan(100);
    for (const locale of LOCALES) {
      expect(flattenKeys(localeMaps.get(locale)!.opcCapabilities), locale).toEqual(enKeys);
    }
  });
});
