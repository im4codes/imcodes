import { groupAgentSkillSelectionsBySource } from './agent-skills.js';

/**
 * Pure metadata catalog for OPC 2.0 industry capability packs (Skills and
 * external MCP tool recommendations). Contains no Node, DOM, or browser side
 * effects and intentionally does not modify `AGENT_SKILLS_FEATURED_CATALOG`.
 */

export const OPC_CAPABILITY_BLUEPRINT_IDS = {
  FOREIGN_TRADE_SOHO: 'foreign_trade_soho',
  ECOMMERCE_STORE: 'ecommerce_store',
  CONTENT_MEDIA: 'content_media',
  CONSULTING_AGENCY: 'consulting_agency',
  INDIE_SAAS: 'indie_saas',
  GENERAL_OWNER: 'general_owner',
  BLANK_CUSTOM: 'blank_custom',
} as const;

export type OpcCapabilityBlueprintId =
  typeof OPC_CAPABILITY_BLUEPRINT_IDS[keyof typeof OPC_CAPABILITY_BLUEPRINT_IDS];

export const OPC_CAPABILITY_BLUEPRINT_ID_LIST: readonly OpcCapabilityBlueprintId[] = Object.freeze([
  OPC_CAPABILITY_BLUEPRINT_IDS.FOREIGN_TRADE_SOHO,
  OPC_CAPABILITY_BLUEPRINT_IDS.ECOMMERCE_STORE,
  OPC_CAPABILITY_BLUEPRINT_IDS.CONTENT_MEDIA,
  OPC_CAPABILITY_BLUEPRINT_IDS.CONSULTING_AGENCY,
  OPC_CAPABILITY_BLUEPRINT_IDS.INDIE_SAAS,
  OPC_CAPABILITY_BLUEPRINT_IDS.GENERAL_OWNER,
  OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM,
]);

export interface OpcRecommendedSkill {
  id: string;
  source: string;
  name: string;
  titleKey: string;
  summaryKey: string;
  deptRefIds: readonly string[];
  defaultSelected: boolean;
}

export interface OpcRecommendedMcp {
  id: string;
  titleKey: string;
  summaryKey: string;
  registryQuery: string;
  deptRefIds: readonly string[];
  requiresAuth: boolean;
  setupPromptKey: string;
}

export interface OpcCapabilityPack {
  blueprintId: OpcCapabilityBlueprintId;
  titleKey: string;
  summaryKey: string;
  skills: readonly OpcRecommendedSkill[];
  mcps: readonly OpcRecommendedMcp[];
}

export interface OpcCapabilityBundle {
  skills: OpcRecommendedSkill[];
  mcps: OpcRecommendedMcp[];
}

interface SkillTemplate {
  id: string;
  source: string;
  name: string;
  key: string;
}

interface McpMatchSpec {
  /** Exact config names accepted as aliases (e.g. `gh` for GitHub MCP). */
  exactNames?: readonly string[];
  /** Token-boundary names matched against the configured server name. */
  nameTokens: readonly string[];
  /** Exact npm/registry package identifiers (preserving any `@scope/`). */
  packages?: readonly string[];
  /** Token-boundary names matched strictly against the package basename (scope stripped). */
  packageTokens: readonly string[];
  /** Known service domains (matched as exact hostname or `.domain` suffix). */
  hosts: readonly string[];
}

interface McpTemplate {
  id: string;
  key: string;
  registryQuery: string;
  requiresAuth: boolean;
  match: McpMatchSpec;
}

const SKILL_TEMPLATES = {
  'gws-gmail': {
    id: 'gws-gmail',
    source: 'googleworkspace/cli',
    name: 'gws-gmail',
    key: 'gwsGmail',
  },
  'gws-gmail-send': {
    id: 'gws-gmail-send',
    source: 'googleworkspace/cli',
    name: 'gws-gmail-send',
    key: 'gwsGmailSend',
  },
  'gws-gmail-triage': {
    id: 'gws-gmail-triage',
    source: 'googleworkspace/cli',
    name: 'gws-gmail-triage',
    key: 'gwsGmailTriage',
  },
  'gws-calendar': {
    id: 'gws-calendar',
    source: 'googleworkspace/cli',
    name: 'gws-calendar',
    key: 'gwsCalendar',
  },
  'cold-email': {
    id: 'cold-email',
    source: 'coreyhaines31/marketingskills',
    name: 'cold-email',
    key: 'coldEmail',
  },
  'email-sequence': {
    id: 'email-sequence',
    source: 'coreyhaines31/marketingskills',
    name: 'email-sequence',
    key: 'emailSequence',
  },
  'copywriting': {
    id: 'copywriting',
    source: 'coreyhaines31/marketingskills',
    name: 'copywriting',
    key: 'copywriting',
  },
  'marketing-psychology': {
    id: 'marketing-psychology',
    source: 'coreyhaines31/marketingskills',
    name: 'marketing-psychology',
    key: 'marketingPsychology',
  },
  'page-cro': {
    id: 'page-cro',
    source: 'coreyhaines31/marketingskills',
    name: 'page-cro',
    key: 'pageCro',
  },
  'paid-ads': {
    id: 'paid-ads',
    source: 'coreyhaines31/marketingskills',
    name: 'paid-ads',
    key: 'paidAds',
  },
  'seo-audit': {
    id: 'seo-audit',
    source: 'coreyhaines31/marketingskills',
    name: 'seo-audit',
    key: 'seoAudit',
  },
  'content-strategy': {
    id: 'content-strategy',
    source: 'coreyhaines31/marketingskills',
    name: 'content-strategy',
    key: 'contentStrategy',
  },
  'social-content': {
    id: 'social-content',
    source: 'coreyhaines31/marketingskills',
    name: 'social-content',
    key: 'socialContent',
  },
  'sales-enablement': {
    id: 'sales-enablement',
    source: 'coreyhaines31/marketingskills',
    name: 'sales-enablement',
    key: 'salesEnablement',
  },
  'docx': {
    id: 'docx',
    source: 'anthropics/skills',
    name: 'docx',
    key: 'docx',
  },
  'xlsx': {
    id: 'xlsx',
    source: 'anthropics/skills',
    name: 'xlsx',
    key: 'xlsx',
  },
  'pptx': {
    id: 'pptx',
    source: 'anthropics/skills',
    name: 'pptx',
    key: 'pptx',
  },
  'pdf': {
    id: 'pdf',
    source: 'anthropics/skills',
    name: 'pdf',
    key: 'pdf',
  },
  'doc-coauthoring': {
    id: 'doc-coauthoring',
    source: 'anthropics/skills',
    name: 'doc-coauthoring',
    key: 'docCoauthoring',
  },
  'canvas-design': {
    id: 'canvas-design',
    source: 'anthropics/skills',
    name: 'canvas-design',
    key: 'canvasDesign',
  },
  'frontend-design': {
    id: 'frontend-design',
    source: 'anthropics/skills',
    name: 'frontend-design',
    key: 'frontendDesign',
  },
  'invoice-chase': {
    id: 'invoice-chase',
    source: 'anthropics/knowledge-work-plugins',
    name: 'invoice-chase',
    key: 'invoiceChase',
  },
  'agent-browser': {
    id: 'agent-browser',
    source: 'vercel-labs/agent-browser',
    name: 'agent-browser',
    key: 'agentBrowser',
  },
  'product-launch-video': {
    id: 'product-launch-video',
    source: 'heygen-com/hyperframes',
    name: 'product-launch-video',
    key: 'productLaunchVideo',
  },
  'hyperframes': {
    id: 'hyperframes',
    source: 'heygen-com/hyperframes',
    name: 'hyperframes',
    key: 'hyperframes',
  },
  'general-video': {
    id: 'general-video',
    source: 'heygen-com/hyperframes',
    name: 'general-video',
    key: 'generalVideo',
  },
  'remotion-create': {
    id: 'remotion-create',
    source: 'remotion-dev/skills',
    name: 'remotion-create',
    key: 'remotionCreate',
  },
  'remotion-captions': {
    id: 'remotion-captions',
    source: 'remotion-dev/skills',
    name: 'remotion-captions',
    key: 'remotionCaptions',
  },
  'research': {
    id: 'research',
    source: 'mattpocock/skills',
    name: 'research',
    key: 'research',
  },
  'brainstorming': {
    id: 'brainstorming',
    source: 'obra/superpowers',
    name: 'brainstorming',
    key: 'brainstorming',
  },
  'writing-plans': {
    id: 'writing-plans',
    source: 'obra/superpowers',
    name: 'writing-plans',
    key: 'writingPlans',
  },
  'playwright-cli': {
    id: 'playwright-cli',
    source: 'microsoft/playwright-cli',
    name: 'playwright-cli',
    key: 'playwrightCli',
  },
} as const satisfies Record<string, SkillTemplate>;

type SkillTemplateId = keyof typeof SKILL_TEMPLATES;

const MCP_TEMPLATES = {
  'gmail-email': {
    id: 'gmail-email',
    key: 'gmailEmail',
    registryQuery: 'gmail',
    requiresAuth: true,
    match: {
      exactNames: ['gmail-email'],
      nameTokens: ['gmail'],
      packages: ['@gongrzhe/server-gmail-autoauth-mcp'],
      packageTokens: ['gmail'],
      hosts: ['gmail.googleapis.com', 'mail.google.com'],
    },
  },
  'imap-email': {
    id: 'imap-email',
    key: 'imapEmail',
    registryQuery: 'imap',
    requiresAuth: true,
    match: {
      exactNames: ['imap-email'],
      nameTokens: ['imap'],
      packageTokens: ['imap'],
      hosts: [],
    },
  },
  'google-workspace': {
    id: 'google-workspace',
    key: 'googleWorkspace',
    registryQuery: 'google-workspace',
    requiresAuth: true,
    match: {
      exactNames: ['google-workspace', 'gws'],
      nameTokens: ['google-workspace'],
      packages: ['@googleworkspace/mcp'],
      packageTokens: ['google-workspace'],
      hosts: ['workspace.google.com', 'workspace.googleapis.com'],
    },
  },
  'playwright': {
    id: 'playwright',
    key: 'playwright',
    registryQuery: 'playwright',
    requiresAuth: false,
    match: {
      nameTokens: ['playwright'],
      packages: ['@playwright/mcp', '@executeautomation/playwright-mcp-server'],
      packageTokens: ['playwright'],
      hosts: [],
    },
  },
  'ffmpeg-video': {
    id: 'ffmpeg-video',
    key: 'ffmpegVideo',
    registryQuery: 'ffmpeg',
    requiresAuth: false,
    match: {
      exactNames: ['ffmpeg-video'],
      nameTokens: ['ffmpeg'],
      packageTokens: ['ffmpeg'],
      hosts: [],
    },
  },
  'notion-kb': {
    id: 'notion-kb',
    key: 'notionKb',
    registryQuery: 'notion',
    requiresAuth: true,
    match: {
      exactNames: ['notion-kb'],
      nameTokens: ['notion'],
      packages: ['@notionhq/notion-mcp-server'],
      packageTokens: ['notion'],
      hosts: ['notion.com', 'notion.so'],
    },
  },
  'github': {
    id: 'github',
    key: 'github',
    registryQuery: 'github',
    requiresAuth: true,
    match: {
      exactNames: ['gh', 'github-mcp'],
      nameTokens: ['github'],
      packages: ['@modelcontextprotocol/server-github', '@github/mcp-server', 'github-mcp-server'],
      packageTokens: ['github'],
      hosts: ['github.com', 'api.githubcopilot.com', 'githubcopilot.com'],
    },
  },
  'stripe': {
    id: 'stripe',
    key: 'stripe',
    registryQuery: 'stripe',
    requiresAuth: true,
    match: {
      nameTokens: ['stripe'],
      packages: ['@stripe/mcp', '@stripe/agent-toolkit'],
      packageTokens: ['stripe'],
      hosts: ['stripe.com'],
    },
  },
} as const satisfies Record<string, McpTemplate>;

type McpTemplateId = keyof typeof MCP_TEMPLATES;

function skillEntry(
  id: SkillTemplateId,
  deptRefIds: readonly string[],
  defaultSelected = true,
): OpcRecommendedSkill {
  const tpl = SKILL_TEMPLATES[id];
  return Object.freeze({
    id: tpl.id,
    source: tpl.source,
    name: tpl.name,
    titleKey: `opcCapabilities.skills.${tpl.key}.title`,
    summaryKey: `opcCapabilities.skills.${tpl.key}.summary`,
    deptRefIds: Object.freeze([...deptRefIds]),
    defaultSelected,
  });
}

function mcpEntry(
  id: McpTemplateId,
  deptRefIds: readonly string[],
): OpcRecommendedMcp {
  const tpl = MCP_TEMPLATES[id];
  return Object.freeze({
    id: tpl.id,
    titleKey: `opcCapabilities.mcps.${tpl.key}.title`,
    summaryKey: `opcCapabilities.mcps.${tpl.key}.summary`,
    registryQuery: tpl.registryQuery,
    deptRefIds: Object.freeze([...deptRefIds]),
    requiresAuth: tpl.requiresAuth,
    setupPromptKey: `opcCapabilities.mcps.${tpl.key}.setupPrompt`,
  });
}

export const OPC_CAPABILITY_PACKS: Readonly<Record<OpcCapabilityBlueprintId, OpcCapabilityPack>> = Object.freeze({
  [OPC_CAPABILITY_BLUEPRINT_IDS.FOREIGN_TRADE_SOHO]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.FOREIGN_TRADE_SOHO,
    titleKey: 'opcCapabilities.blueprints.foreign_trade_soho.title',
    summaryKey: 'opcCapabilities.blueprints.foreign_trade_soho.summary',
    skills: Object.freeze([
      skillEntry('gws-gmail', ['sales', 'support', 'operations']),
      skillEntry('gws-gmail-send', ['sales', 'support']),
      skillEntry('gws-gmail-triage', ['support', 'operations']),
      skillEntry('cold-email', ['sales', 'marketing']),
      skillEntry('email-sequence', ['sales', 'marketing']),
      skillEntry('xlsx', ['finance', 'operations', 'sales']),
      skillEntry('pdf', ['finance', 'sales', 'operations']),
      skillEntry('invoice-chase', ['finance', 'sales']),
      skillEntry('agent-browser', ['research', 'marketing', 'operations']),
    ]),
    mcps: Object.freeze([
      mcpEntry('gmail-email', ['sales', 'support', 'operations']),
      mcpEntry('imap-email', ['sales', 'support', 'operations']),
      mcpEntry('google-workspace', ['sales', 'finance', 'operations']),
    ]),
  }),

  [OPC_CAPABILITY_BLUEPRINT_IDS.ECOMMERCE_STORE]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.ECOMMERCE_STORE,
    titleKey: 'opcCapabilities.blueprints.ecommerce_store.title',
    summaryKey: 'opcCapabilities.blueprints.ecommerce_store.summary',
    skills: Object.freeze([
      skillEntry('copywriting', ['marketing', 'merchandising']),
      skillEntry('marketing-psychology', ['marketing', 'growth']),
      skillEntry('page-cro', ['marketing', 'operations']),
      skillEntry('paid-ads', ['marketing', 'growth']),
      skillEntry('seo-audit', ['marketing', 'growth']),
      skillEntry('product-launch-video', ['marketing', 'creative']),
      skillEntry('xlsx', ['finance', 'operations', 'merchandising']),
      skillEntry('agent-browser', ['operations', 'research', 'support']),
    ]),
    mcps: Object.freeze([
      mcpEntry('gmail-email', ['support', 'operations']),
      mcpEntry('playwright', ['operations', 'research', 'marketing']),
    ]),
  }),

  [OPC_CAPABILITY_BLUEPRINT_IDS.CONTENT_MEDIA]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.CONTENT_MEDIA,
    titleKey: 'opcCapabilities.blueprints.content_media.title',
    summaryKey: 'opcCapabilities.blueprints.content_media.summary',
    skills: Object.freeze([
      skillEntry('hyperframes', ['video', 'production']),
      skillEntry('general-video', ['video', 'production']),
      skillEntry('remotion-create', ['video', 'production']),
      skillEntry('remotion-captions', ['video', 'production']),
      skillEntry('content-strategy', ['editorial', 'marketing']),
      skillEntry('copywriting', ['editorial', 'marketing']),
      skillEntry('social-content', ['marketing', 'distribution']),
      skillEntry('canvas-design', ['design', 'production']),
      skillEntry('research', ['editorial', 'research']),
    ]),
    mcps: Object.freeze([
      mcpEntry('ffmpeg-video', ['video', 'production']),
      mcpEntry('gmail-email', ['partnerships', 'operations']),
      mcpEntry('notion-kb', ['editorial', 'operations']),
    ]),
  }),

  [OPC_CAPABILITY_BLUEPRINT_IDS.CONSULTING_AGENCY]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.CONSULTING_AGENCY,
    titleKey: 'opcCapabilities.blueprints.consulting_agency.title',
    summaryKey: 'opcCapabilities.blueprints.consulting_agency.summary',
    skills: Object.freeze([
      skillEntry('docx', ['delivery', 'operations']),
      skillEntry('pptx', ['delivery', 'sales']),
      skillEntry('pdf', ['delivery', 'finance']),
      skillEntry('doc-coauthoring', ['delivery', 'research']),
      skillEntry('research', ['research', 'delivery']),
      skillEntry('sales-enablement', ['sales', 'delivery']),
      skillEntry('gws-gmail', ['sales', 'operations']),
      skillEntry('invoice-chase', ['finance', 'operations']),
    ]),
    mcps: Object.freeze([
      mcpEntry('gmail-email', ['sales', 'operations']),
      mcpEntry('google-workspace', ['delivery', 'operations']),
      mcpEntry('notion-kb', ['delivery', 'research']),
    ]),
  }),

  [OPC_CAPABILITY_BLUEPRINT_IDS.INDIE_SAAS]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.INDIE_SAAS,
    titleKey: 'opcCapabilities.blueprints.indie_saas.title',
    summaryKey: 'opcCapabilities.blueprints.indie_saas.summary',
    skills: Object.freeze([
      skillEntry('brainstorming', ['product', 'engineering']),
      skillEntry('writing-plans', ['product', 'engineering']),
      skillEntry('frontend-design', ['product', 'engineering', 'design']),
      skillEntry('playwright-cli', ['engineering', 'qa']),
      skillEntry('seo-audit', ['growth', 'marketing']),
      skillEntry('copywriting', ['growth', 'marketing']),
      skillEntry('email-sequence', ['growth', 'support']),
    ]),
    mcps: Object.freeze([
      mcpEntry('github', ['engineering', 'qa']),
      mcpEntry('playwright', ['engineering', 'qa']),
      mcpEntry('stripe', ['finance', 'operations', 'growth']),
    ]),
  }),

  [OPC_CAPABILITY_BLUEPRINT_IDS.GENERAL_OWNER]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.GENERAL_OWNER,
    titleKey: 'opcCapabilities.blueprints.general_owner.title',
    summaryKey: 'opcCapabilities.blueprints.general_owner.summary',
    skills: Object.freeze([
      skillEntry('docx', ['operations', 'admin']),
      skillEntry('xlsx', ['finance', 'operations']),
      skillEntry('pptx', ['operations', 'sales']),
      skillEntry('pdf', ['finance', 'operations']),
      skillEntry('gws-gmail', ['operations', 'admin']),
      skillEntry('gws-gmail-triage', ['admin', 'support']),
      skillEntry('gws-calendar', ['admin', 'operations']),
      skillEntry('research', ['research', 'strategy']),
      skillEntry('agent-browser', ['operations', 'research']),
    ]),
    mcps: Object.freeze([
      mcpEntry('gmail-email', ['admin', 'operations']),
      mcpEntry('google-workspace', ['admin', 'operations']),
      mcpEntry('notion-kb', ['operations', 'research']),
    ]),
  }),

  [OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM]: Object.freeze({
    blueprintId: OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM,
    titleKey: 'opcCapabilities.blueprints.blank_custom.title',
    summaryKey: 'opcCapabilities.blueprints.blank_custom.summary',
    skills: Object.freeze([
      skillEntry('docx', ['operations']),
      skillEntry('xlsx', ['operations', 'finance']),
      skillEntry('pdf', ['operations', 'finance']),
      skillEntry('research', ['research', 'operations']),
    ]),
    mcps: Object.freeze([
      mcpEntry('gmail-email', ['operations']),
    ]),
  }),
});

interface DepartmentKeywordRule {
  keywords: readonly string[];
  skills: readonly SkillTemplateId[];
  mcps: readonly McpTemplateId[];
}

const DEPARTMENT_KEYWORD_RULES: readonly DepartmentKeywordRule[] = [
  {
    keywords: ['外贸', '邮件', '开发信', '询盘', '邮箱', '客服', '跟单', '售后', 'email', 'mail', 'gmail', 'imap', 'inbox', 'outreach', 'foreign trade', 'export', 'soho', 'support', 'inquiry'],
    skills: ['gws-gmail', 'gws-gmail-send', 'gws-gmail-triage', 'cold-email', 'email-sequence'],
    mcps: ['gmail-email', 'imap-email', 'google-workspace'],
  },
  {
    keywords: ['财务', '会计', '发票', '催款', '收款', '账单', '报价', '核算', '表格', '对账', 'finance', 'accounting', 'invoice', 'billing', 'payment', 'quote', 'spreadsheet', 'excel', 'stripe'],
    skills: ['xlsx', 'pdf', 'invoice-chase'],
    mcps: ['stripe', 'google-workspace'],
  },
  {
    keywords: ['销售', '商务', '拓客', '客户', '增长', '成交', '渠道', 'sales', 'bd', 'business development', 'enablement', 'lead', 'crm'],
    skills: ['sales-enablement', 'cold-email', 'email-sequence', 'pptx'],
    mcps: ['gmail-email', 'google-workspace'],
  },
  {
    keywords: ['营销', '市场', '推广', '投放', '广告', '转化', '文案', '运营', '社媒', '电商', '选品', '商店', 'marketing', 'growth', 'ads', 'paid', 'seo', 'cro', 'copywriting', 'social', 'ecommerce', 'store', 'merchandising'],
    skills: ['copywriting', 'marketing-psychology', 'page-cro', 'paid-ads', 'seo-audit', 'content-strategy', 'social-content'],
    mcps: ['playwright', 'gmail-email'],
  },
  {
    keywords: ['视频', '剪辑', '字幕', '短剧', '口播', '播客', '自媒体', '内容', '拍摄', 'video', 'media', 'caption', 'subtitle', 'ffmpeg', 'remotion', 'hyperframes', 'youtube', 'tiktok', 'launch video'],
    skills: ['hyperframes', 'general-video', 'product-launch-video', 'remotion-create', 'remotion-captions', 'canvas-design'],
    mcps: ['ffmpeg-video', 'notion-kb'],
  },
  {
    keywords: ['设计', '视觉', '海报', '品牌', '前端', '界面', '美工', 'design', 'ui', 'ux', 'frontend', 'poster', 'visual', 'brand', 'canvas'],
    skills: ['frontend-design', 'canvas-design'],
    mcps: [],
  },
  {
    keywords: ['咨询', '顾问', '方案', '提案', '报告', '文档', '研究', '调研', '知识库', '法务', '合同', 'consulting', 'advisory', 'proposal', 'report', 'document', 'docs', 'research', 'knowledge', 'notion', 'presentation', 'slide', 'ppt'],
    skills: ['docx', 'pptx', 'pdf', 'doc-coauthoring', 'research'],
    mcps: ['notion-kb', 'google-workspace'],
  },
  {
    keywords: ['研发', '软件开发', '应用开发', '系统开发', '后端开发', '前端开发', '全栈开发', '代码开发', '程序开发', '工程', '产品', '技术', '测试', '质检', '自动化', '浏览器', '爬虫', 'engineering', 'dev', 'software', 'product', 'qa', 'test', 'testing', 'automation', 'browser', 'playwright', 'github', 'saas', 'code'],
    skills: ['brainstorming', 'writing-plans', 'frontend-design', 'playwright-cli', 'agent-browser'],
    mcps: ['github', 'playwright'],
  },
  {
    keywords: ['行政', '助理', '日程', '日历', '会议', '秘书', '总办', 'admin', 'assistant', 'calendar', 'schedule', 'meeting', 'executive'],
    skills: ['gws-calendar', 'gws-gmail-triage', 'docx'],
    mcps: ['google-workspace', 'gmail-email', 'notion-kb'],
  },
];

export function isOpcCapabilityBlueprintId(value: string): value is OpcCapabilityBlueprintId {
  return OPC_CAPABILITY_BLUEPRINT_ID_LIST.includes(value as OpcCapabilityBlueprintId);
}

/** Returns the capability pack for a blueprint ID, falling back to `blank_custom`. */
export function getOpcCapabilityPack(blueprintId: string): OpcCapabilityPack {
  if (isOpcCapabilityBlueprintId(blueprintId)) {
    return OPC_CAPABILITY_PACKS[blueprintId];
  }
  return OPC_CAPABILITY_PACKS[OPC_CAPABILITY_BLUEPRINT_IDS.BLANK_CUSTOM];
}

/** Returns the pack skills and MCPs mapped to a specific department `refId`. */
export function getOpcDepartmentCapabilities(
  blueprintId: string,
  deptRefId: string,
): OpcCapabilityBundle {
  const normalizedDept = deptRefId.trim().toLowerCase();
  if (!normalizedDept) {
    return { skills: [], mcps: [] };
  }
  const pack = getOpcCapabilityPack(blueprintId);
  return {
    skills: pack.skills.filter((skill) => skill.deptRefIds.some((id) => id.toLowerCase() === normalizedDept)),
    mcps: pack.mcps.filter((mcp) => mcp.deptRefIds.some((id) => id.toLowerCase() === normalizedDept)),
  };
}

/**
 * Recommends deduplicated skills and MCPs for a department using bilingual
 * (Chinese + English) name and duty keyword matching. When a known blueprint
 * pack already contains a matched item, the pack entry's metadata is preserved
 * and ordered ahead of cross-pack matches.
 */
export function recommendOpcCapabilitiesForDepartment(input: {
  blueprintId?: string;
  departmentName?: string;
  duty?: string;
  packOnlyWhenMatched?: boolean;
}): OpcCapabilityBundle {
  const haystack = `${input.departmentName ?? ''} ${input.duty ?? ''}`.trim().toLowerCase();
  if (!haystack) {
    return { skills: [], mcps: [] };
  }

  const matchedSkillIds = new Set<SkillTemplateId>();
  const matchedMcpIds = new Set<McpTemplateId>();

  for (const rule of DEPARTMENT_KEYWORD_RULES) {
    if (rule.keywords.some((keyword) => haystack.includes(keyword))) {
      for (const skillId of rule.skills) matchedSkillIds.add(skillId);
      for (const mcpId of rule.mcps) matchedMcpIds.add(mcpId);
    }
  }

  if (matchedSkillIds.size === 0 && matchedMcpIds.size === 0) {
    return { skills: [], mcps: [] };
  }

  const pack = input.blueprintId ? getOpcCapabilityPack(input.blueprintId) : null;
  const packSkillByKey = new Map<string, OpcRecommendedSkill>();
  const packMcpById = new Map<string, OpcRecommendedMcp>();
  if (pack) {
    for (const skill of pack.skills) {
      packSkillByKey.set(`${skill.source}\0${skill.name}`, skill);
    }
    for (const mcp of pack.mcps) {
      packMcpById.set(mcp.id, mcp);
    }
  }

  const preferredSkills: OpcRecommendedSkill[] = [];
  const otherSkills: OpcRecommendedSkill[] = [];
  const seenSkills = new Set<string>();
  for (const skillId of matchedSkillIds) {
    const tpl = SKILL_TEMPLATES[skillId];
    const key = `${tpl.source}\0${tpl.name}`;
    if (seenSkills.has(key)) continue;
    seenSkills.add(key);
    const fromPack = packSkillByKey.get(key);
    if (fromPack) {
      preferredSkills.push(fromPack);
    } else {
      otherSkills.push(skillEntry(skillId, []));
    }
  }

  const preferredMcps: OpcRecommendedMcp[] = [];
  const otherMcps: OpcRecommendedMcp[] = [];
  const seenMcps = new Set<string>();
  for (const mcpId of matchedMcpIds) {
    if (seenMcps.has(mcpId)) continue;
    seenMcps.add(mcpId);
    const fromPack = packMcpById.get(mcpId);
    if (fromPack) {
      preferredMcps.push(fromPack);
    } else {
      otherMcps.push(mcpEntry(mcpId, []));
    }
  }

  const packOnly = input.packOnlyWhenMatched === true;
  return {
    skills: packOnly && preferredSkills.length > 0
      ? preferredSkills
      : [...preferredSkills, ...otherSkills],
    mcps: packOnly && preferredMcps.length > 0
      ? preferredMcps
      : [...preferredMcps, ...otherMcps],
  };
}

/** Groups recommended skills by repository source using the shared helper. */
export function groupOpcSkillsBySource(
  skills: readonly Pick<OpcRecommendedSkill, 'source' | 'name'>[],
): Array<{ source: string; names: string[] }> {
  return groupAgentSkillSelectionsBySource(skills);
}

/**
 * Matches a recommended skill against installed skills by normalized skill name.
 * The daemon installs skills strictly by directory name, so any existing skill
 * with the same normalized name is treated as installed regardless of source
 * to prevent accidental overwrites.
 */
export function isOpcSkillInstalled(
  skill: Pick<OpcRecommendedSkill, 'name'> & Partial<Pick<OpcRecommendedSkill, 'source'>>,
  installed: readonly { name: string; source?: string }[],
): boolean {
  const targetName = skill.name.trim().toLowerCase();
  if (!targetName) return false;
  return installed.some((entry) => entry.name.trim().toLowerCase() === targetName);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function hasTokenMatch(haystack: string, token: string): boolean {
  if (!haystack || !token) return false;
  const pattern = escapeRegExp(token).replace(/[-_\s]+/gu, '[-_./\\s]+');
  return new RegExp(`(?:^|[^a-z0-9])${pattern}(?:$|[^a-z0-9])`, 'iu').test(haystack);
}

function normalizePackageIdentity(rawPackageName: string): { full: string; base: string } {
  const trimmed = rawPackageName.trim().toLowerCase();
  // Strip any trailing version suffix while preserving a leading npm `@scope/`.
  const versionIdx = trimmed.lastIndexOf('@');
  const full = versionIdx > 0 ? trimmed.slice(0, versionIdx) : trimmed;
  const slashIdx = full.lastIndexOf('/');
  const base = slashIdx >= 0 ? full.slice(slashIdx + 1) : full;
  return { full, base };
}

function matchesHost(hostname: string, knownHost: string): boolean {
  return hostname === knownHost || hostname.endsWith(`.${knownHost}`);
}

/**
 * Matches a recommended MCP tool against live configured MCP servers using
 * explicit alias names, package basename/full-identifier rules (never npm or
 * registry publisher scopes), and exact/subdomain host matching.
 */
export function isOpcMcpConfigured(
  mcp: Pick<OpcRecommendedMcp, 'id' | 'registryQuery'>,
  configured: readonly { name: string; packageName?: string; url?: string }[],
): boolean {
  const targetId = mcp.id.trim().toLowerCase();
  const targetQuery = mcp.registryQuery.trim().toLowerCase();
  if (!targetId && !targetQuery) return false;

  const template: McpTemplate | undefined = Object.prototype.hasOwnProperty.call(MCP_TEMPLATES, targetId)
    ? MCP_TEMPLATES[targetId as McpTemplateId]
    : undefined;
  const matchSpec: McpMatchSpec = template?.match ?? {
    exactNames: [targetId, targetQuery].filter(Boolean),
    nameTokens: [targetId, targetQuery].filter(Boolean),
    packageTokens: [targetQuery].filter(Boolean),
    hosts: [],
  };

  return configured.some((server) => {
    const serverName = server.name.trim().toLowerCase();
    if (serverName === 'imcodes-memory') return false;
    if (serverName === targetId || serverName === targetQuery) return true;
    if (matchSpec.exactNames?.includes(serverName)) return true;
    if (matchSpec.nameTokens.some((token) => hasTokenMatch(serverName, token))) return true;

    if (server.packageName) {
      const { full, base } = normalizePackageIdentity(server.packageName);
      if (matchSpec.packages?.includes(full)) return true;
      if (matchSpec.packageTokens.some((token) => hasTokenMatch(base, token))) return true;
    }

    if (server.url) {
      try {
        const hostname = new URL(server.url).hostname.toLowerCase();
        if (matchSpec.hosts.some((knownHost) => matchesHost(hostname, knownHost))) return true;
      } catch {
        // Ignore invalid URL strings from arbitrary agent configs.
      }
    }
    return false;
  });
}
