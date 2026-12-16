import {
  AGENT_SKILLS_DIRECTORY,
  AGENT_SKILLS_FEATURED_CATALOG,
  AGENT_SKILLS_FEATURED_CATEGORY,
  PROJECT_AGENT_SKILL_DISPLAY_ROOTS,
  USER_AGENT_SKILL_DISPLAY_ROOTS,
  isAgentSkillName,
  isAgentSkillSource,
  type AgentSkillEntry,
} from './agent-skills.js';

/** The composer marker used for a skill reference. */
export const AGENT_SKILL_REFERENCE_MARKER = '$$(' as const;

/** Keep references small: this is a name/source selector, never file content. */
export const AGENT_SKILL_REFERENCE_MAX_CHARS = 300 as const;

export interface AgentSkillReference {
  name: string;
  source?: string;
}

export interface AgentSkillTextSegment {
  type: 'text' | 'skill';
  value: string;
  start: number;
  end: number;
  name?: string;
  source?: string;
}

export type AgentSkillReferenceScanResult =
  | { matched: true; end: number; name: string; source?: string; nextScanFrom: number }
  | { matched: false; nextScanFrom: number };

/**
 * Whether a listed skill is a direct payload of one of the supported skill
 * roots. Registry builders intentionally recurse so that runtime resolution
 * can still find legacy/nested entries, but the composer should only expose
 * the root's own skills. Keep this test on the redacted display/URI fields so
 * no host path is ever sent to the browser.
 */
export function isTopLevelAgentSkillEntry(
  skill: Pick<AgentSkillEntry, 'displayPath' | 'uri'>,
): boolean {
  const value = skill.displayPath?.trim() || skill.uri?.trim();
  if (!value) return true;
  const normalized = value.replace(/\\/gu, '/');
  const roots = [...USER_AGENT_SKILL_DISPLAY_ROOTS, ...PROJECT_AGENT_SKILL_DISPLAY_ROOTS];
  const root = roots.find((candidate) => normalized === candidate || normalized.startsWith(`${candidate}/`));
  if (root) {
    const relative = normalized.slice(root.length).replace(/^\/+/, '');
    const segments = relative.split('/').filter(Boolean);
    return segments.length === 1
      || (segments.length === 2 && segments[1]!.toLocaleLowerCase() === 'skill.md');
  }
  if (normalized.toLocaleLowerCase().startsWith('skill://')) {
    // Registry URIs encode the registry key (which may contain `/`) into one
    // URI segment. Decode before applying the same direct-payload rule.
    const slash = normalized.indexOf('/', 'skill://'.length);
    if (slash < 0) return true;
    let key = normalized.slice(slash + 1);
    try { key = decodeURIComponent(key); } catch { return true; }
    const segments = key.split('/').filter(Boolean);
    // Managed/opaque registry URIs do not expose a filesystem hierarchy; the
    // registry entry itself is the top-level payload.
    const layer = normalized.slice('skill://'.length, slash).toLocaleLowerCase();
    if (layer === 'managed' || layer === 'managed_registry') return true;
    return segments.length === 1
      || (segments.length === 2 && segments[1]!.toLocaleLowerCase() === 'skill.md');
  }
  // Opaque source URIs and redacted paths cannot prove nesting. Keep them so
  // a valid top-level managed/source entry is not hidden fail-closed.
  return true;
}

type AgentSkillMarkerFields = Pick<AgentSkillEntry, 'name' | 'source' | 'sourceUrl' | 'uri' | 'displayPath' | 'layer'>;

function skillMatchesQualification(skill: AgentSkillMarkerFields, qualification: string): boolean {
  return skill.source?.trim() === qualification
    || skill.sourceUrl?.trim() === qualification
    || skill.uri?.trim() === qualification
    || skill.displayPath?.trim() === qualification
    || (skill.layer ? `${skill.layer}:${skill.name}` === qualification : false);
}

/** Build the safe marker shown in the human-facing composer/timeline. */
export function buildAgentSkillMarker(
  skill: AgentSkillMarkerFields,
  skills?: readonly AgentSkillMarkerFields[],
): string {
  const explicitCandidates = [
    skill.source?.trim(),
    skill.sourceUrl?.trim(),
    skill.uri?.trim(),
    skill.displayPath?.trim(),
  ].filter((value): value is string => Boolean(value));
  const validExplicit = explicitCandidates.filter(
    (key) => parseAgentSkillReference(`${skill.name}@${key}`) !== null,
  );
  const layerCandidate = skill.layer ? `${skill.layer}:${skill.name}` : undefined;
  const validLayer = layerCandidate && parseAgentSkillReference(`${skill.name}@${layerCandidate}`) !== null
    ? layerCandidate
    : undefined;
  const validAll = validLayer ? [...validExplicit, validLayer] : validExplicit;
  const duplicates = skills?.filter((entry) => entry.name === skill.name) ?? [];
  let qualification: string | undefined = validExplicit[0];
  if (duplicates.length > 1) {
    const uniqueKey = validAll.find(
      (key) => duplicates.filter((entry) => skillMatchesQualification(entry, key)).length === 1,
    );
    qualification = uniqueKey ?? validAll[0];
  } else if (!qualification && explicitCandidates.length === 0) {
    qualification = undefined;
  }
  const safeName = skill.name.trim();
  return `${AGENT_SKILL_REFERENCE_MARKER}${safeName}${qualification ? `@${qualification}` : ''})`;
}

/** Parse one marker body, accepting `name` or the disambiguating `name@source`. */
export function parseAgentSkillReference(value: unknown): AgentSkillReference | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > AGENT_SKILL_REFERENCE_MAX_CHARS) return null;
  const at = raw.indexOf('@');
  const name = (at < 0 ? raw : raw.slice(0, at)).trim();
  const source = at < 0 ? undefined : raw.slice(at + 1).trim();
  if (!isAgentSkillName(name)) return null;
  if (source !== undefined && (!source || source.length > AGENT_SKILL_REFERENCE_MAX_CHARS || /[\r\n()]/u.test(source))) return null;
  return source ? { name, source } : { name };
}

/** Extract distinct valid marker bodies in first-occurrence order. */
export function parseAgentSkillMarkers(text: string): string[] {
  if (!text || !text.includes(AGENT_SKILL_REFERENCE_MARKER)) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const pattern = /\$\$\(([^()\r\n]{1,300})\)/gu;
  for (const match of text.matchAll(pattern)) {
    const body = match[1]?.trim();
    if (!body || !parseAgentSkillReference(body) || seen.has(body)) continue;
    seen.add(body);
    found.push(body);
  }
  return found;
}

/**
 * Scan one `$$(<name>)` or `$$(<name>@<source>)` skill reference starting at `start`
 * in strict bounded linear time. Returns `matched: false` with a monotonic
 * `nextScanFrom` cursor when no valid marker matches.
 */
export function scanAgentSkillReferenceAt(text: string, start: number): AgentSkillReferenceScanResult {
  if (!text.startsWith(AGENT_SKILL_REFERENCE_MARKER, start)) {
    return { matched: false, nextScanFrom: Math.min(text.length, start + 1) };
  }
  const bodyStart = start + AGENT_SKILL_REFERENCE_MARKER.length;
  const scanEnd = Math.min(text.length, bodyStart + AGENT_SKILL_REFERENCE_MAX_CHARS + 1);
  for (let i = bodyStart; i < scanEnd; i += 1) {
    const ch = text[i]!;
    if (ch === ')') {
      const parsed = parseAgentSkillReference(text.slice(bodyStart, i));
      if (!parsed) {
        return { matched: false, nextScanFrom: i + 1 };
      }
      return {
        matched: true,
        end: i + 1,
        name: parsed.name,
        ...(parsed.source ? { source: parsed.source } : {}),
        nextScanFrom: i + 1,
      };
    }
    if (ch === '(') {
      const markerRestart = i - (AGENT_SKILL_REFERENCE_MARKER.length - 1);
      if (markerRestart >= bodyStart && text.startsWith(AGENT_SKILL_REFERENCE_MARKER, markerRestart)) {
        return { matched: false, nextScanFrom: markerRestart };
      }
      return { matched: false, nextScanFrom: i + 1 };
    }
    if (ch === '\r' || ch === '\n') {
      return { matched: false, nextScanFrom: i + 1 };
    }
  }
  if (scanEnd === text.length) {
    return { matched: false, nextScanFrom: text.length };
  }
  return {
    matched: false,
    nextScanFrom: Math.max(bodyStart, scanEnd - (AGENT_SKILL_REFERENCE_MARKER.length - 1)),
  };
}

/**
 * Split text by valid `$$(<name>)` / `$$(<name>@<source>)` skill markers in
 * strict O(n) linear time while leaving malformed/unclosed/oversized text untouched.
 */
export function splitTextByAgentSkillReferences(text: string): AgentSkillTextSegment[] {
  if (!text) return [];
  if (!text.includes(AGENT_SKILL_REFERENCE_MARKER)) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }

  const segments: AgentSkillTextSegment[] = [];
  let lastEmit = 0;
  let scanFrom = 0;

  while (scanFrom < text.length) {
    const start = text.indexOf(AGENT_SKILL_REFERENCE_MARKER, scanFrom);
    if (start === -1) break;

    const match = scanAgentSkillReferenceAt(text, start);
    if (!match.matched) {
      scanFrom = match.nextScanFrom;
      continue;
    }

    if (start > lastEmit) {
      segments.push({ type: 'text', value: text.slice(lastEmit, start), start: lastEmit, end: start });
    }
    segments.push({
      type: 'skill',
      value: text.slice(start, match.end),
      start,
      end: match.end,
      name: match.name,
      ...(match.source ? { source: match.source } : {}),
    });
    lastEmit = match.end;
    scanFrom = match.end;
  }

  if (lastEmit < text.length) {
    segments.push({ type: 'text', value: text.slice(lastEmit), start: lastEmit, end: text.length });
  }
  return segments;
}

/** Resolve a marker without silently choosing between same-name sources. */
export function resolveAgentSkillReference<T extends AgentSkillMarkerFields>(
  reference: AgentSkillReference,
  skills: readonly T[],
): T | undefined {
  const candidates = skills.filter((skill) => skill.name === reference.name);
  if (reference.source) {
    return candidates.find((skill) => skillMatchesQualification(skill, reference.source!));
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * Filter candidate `$$(...)` markers so neither exact body matches nor
 * canonical references resolving to the exact same skill in `existingText`
 * (e.g. bare `$$(review)` vs qualified `$$(review@team/review)` when unique)
 * are emitted twice. Ambiguous bare names do not suppress qualified mounts.
 */
export function deduplicateAgentSkillMarkersAgainstText(
  markers: readonly string[],
  existingText: string,
  skills: readonly AgentSkillMarkerFields[] = [],
): string[] {
  const existingBodies = new Set(parseAgentSkillMarkers(existingText));
  const existingResolved = new Set<AgentSkillMarkerFields>();
  for (const body of existingBodies) {
    const ref = parseAgentSkillReference(body);
    const resolved = ref ? resolveAgentSkillReference(ref, skills) : undefined;
    if (resolved) existingResolved.add(resolved);
  }
  const kept: string[] = [];
  for (const marker of markers) {
    const [body] = parseAgentSkillMarkers(marker);
    if (!body) continue;
    if (existingBodies.has(body)) continue;
    const ref = parseAgentSkillReference(body);
    const resolved = ref ? resolveAgentSkillReference(ref, skills) : undefined;
    if (resolved && existingResolved.has(resolved)) continue;
    existingBodies.add(body);
    if (resolved) existingResolved.add(resolved);
    kept.push(marker);
  }
  return kept;
}

/** Human-facing source label, with a stable fallback for hand-made skills. */
export function agentSkillSourceLabel(skill: Pick<AgentSkillEntry, 'name' | 'source' | 'sourceUrl' | 'uri' | 'displayPath' | 'layer'>): string {
  return skill.source?.trim()
    || skill.sourceUrl?.trim()
    || skill.displayPath?.trim()
    || skill.uri?.trim()
    || (skill.layer ? `${skill.layer}:${skill.name}` : `~/.agents/skills/${skill.name}`);
}

export const AGENT_SKILL_CATEGORY = {
  OFFICE: AGENT_SKILLS_FEATURED_CATEGORY.OFFICE,
  COLLABORATION: 'collaboration',
  CLOUD: 'cloud',
  ENGINEERING: AGENT_SKILLS_FEATURED_CATEGORY.ENGINEERING,
  AUTOMATION: AGENT_SKILLS_FEATURED_CATEGORY.AUTOMATION,
  DESIGN: AGENT_SKILLS_FEATURED_CATEGORY.DESIGN,
  OTHER: 'other',
} as const;
export type AgentSkillCategoryKey = typeof AGENT_SKILL_CATEGORY[keyof typeof AGENT_SKILL_CATEGORY];

export const AGENT_SKILL_CATEGORIES: readonly AgentSkillCategoryKey[] = [
  AGENT_SKILL_CATEGORY.COLLABORATION,
  AGENT_SKILL_CATEGORY.CLOUD,
  AGENT_SKILL_CATEGORY.ENGINEERING,
  AGENT_SKILL_CATEGORY.OFFICE,
  AGENT_SKILL_CATEGORY.AUTOMATION,
  AGENT_SKILL_CATEGORY.DESIGN,
  AGENT_SKILL_CATEGORY.OTHER,
] as const;

export const AGENT_SKILL_GROUP_MODE = {
  DIR: 'dir',
  CATEGORY: 'category',
} as const;
export type AgentSkillGroupMode = typeof AGENT_SKILL_GROUP_MODE[keyof typeof AGENT_SKILL_GROUP_MODE];

/**
 * Extract the parent skill directory group from `displayPath` (e.g.
 * `.claude/skills`, `~/.agents/skills`, `~/.claude/skills`, `~/.gemini/skills`),
 * or normalize to `layer` / `'other'` when `displayPath` has no directory prefix.
 */
export function agentSkillDirectoryGroup(
  skill: Pick<AgentSkillEntry, 'displayPath' | 'layer'>,
): string {
  const raw = skill.displayPath?.trim();
  if (raw) {
    let normalized = raw.replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (/\/skill\.md$/iu.test(normalized)) {
      normalized = normalized.slice(0, -'/skill.md'.length);
    }
    const allRoots = [...PROJECT_AGENT_SKILL_DISPLAY_ROOTS, ...USER_AGENT_SKILL_DISPLAY_ROOTS];
    const matchedRoot = allRoots.find(
      (root) => normalized === root || normalized.startsWith(`${root}/`),
    );
    if (matchedRoot) return matchedRoot;
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash > 0) return normalized.slice(0, lastSlash);
  }
  const layer = skill.layer as string | undefined;
  if (layer === 'project' || layer === 'project_escape_hatch') return 'project';
  if (layer === 'user' || layer === 'user_default' || layer === 'user_project') return 'user';
  if (layer === 'builtin' || layer === 'builtin_fallback') return 'builtin';
  if (layer === 'workspace_shared' || layer === 'org_shared') return layer;
  return AGENT_SKILL_CATEGORY.OTHER;
}

/** Preferred human-readable label for a skill (extracted title first, directory name fallback). */
export function agentSkillDisplayTitle(
  skill: Pick<AgentSkillEntry, 'name' | 'title'>,
): string {
  return skill.title?.trim() || skill.name;
}

/**
 * Primary visual grouping key for the Skills picker:
 * prefer the package/repo `source` (e.g. `WeComTeam/wecom-cli`), then `author`
 * (e.g. `openspec`), then parent directory (`displayPath`) or normalized `layer`.
 */
export function agentSkillPrimaryGroup(
  skill: Pick<AgentSkillEntry, 'source' | 'author' | 'displayPath' | 'layer'>,
): string {
  const source = skill.source?.trim();
  if (source) return source;
  const author = skill.author?.trim();
  if (author) return author;
  return agentSkillDirectoryGroup(skill);
}

/** Whether a skill or directory group belongs to the project scope rather than global user scope. */
export function isProjectAgentSkillGroup(
  groupOrDir: string,
  skill?: Pick<AgentSkillEntry, 'displayPath' | 'layer'>,
): boolean {
  if (skill) {
    const layer = skill.layer as string | undefined;
    if (layer === 'project' || layer === 'project_escape_hatch') return true;
    if (layer === 'user' || layer === 'user_default' || layer === 'builtin' || layer === 'builtin_fallback') return false;
    const dirGroup = agentSkillDirectoryGroup(skill);
    return isProjectAgentSkillGroup(dirGroup);
  }
  if (groupOrDir === 'project' || groupOrDir === 'project_escape_hatch') return true;
  return (PROJECT_AGENT_SKILL_DISPLAY_ROOTS as readonly string[]).includes(groupOrDir)
    || groupOrDir.startsWith('.');
}

function deduplicateSkillPriority(
  skill: Pick<AgentSkillEntry, 'title' | 'author' | 'description' | 'source' | 'sourceUrl' | 'displayPath' | 'layer'>,
): number {
  let score = 0;
  if (isProjectAgentSkillGroup(agentSkillDirectoryGroup(skill), skill)) score += 100;
  if (skill.source?.trim()) score += 40;
  if (skill.sourceUrl?.trim()) score += 20;
  const layer = skill.layer as string | undefined;
  if (layer === 'user' || layer === 'user_default' || skill.displayPath?.startsWith('~')) score += 10;
  if (skill.title?.trim()) score += 3;
  if (skill.author?.trim()) score += 1;
  if (skill.description?.trim()) score += 2;
  if (skill.displayPath && !skill.displayPath.includes('.imc/') && !skill.displayPath.includes('.imcodes/')) score += 1;
  return score;
}

/**
 * Deduplicate skills across multi-agent directories and registry snapshots while
 * preserving distinct skills that intentionally share a name under different
 * explicit `source` packages (e.g. `team/deploy` vs `user/personal`).
 */
export function deduplicateAgentSkills<T extends Pick<AgentSkillEntry, 'name' | 'title' | 'author' | 'description' | 'source' | 'sourceUrl' | 'uri' | 'displayPath' | 'layer' | 'installedAt' | 'updatedAt'>>(
  skills: readonly T[],
): T[] {
  if (skills.length <= 1) return [...skills];
  const accepted: T[] = [];
  const slotByName = new Map<string, number[]>();

  for (const candidate of skills) {
    const nameKey = candidate.name.trim().toLocaleLowerCase();
    const slots = slotByName.get(nameKey);
    if (!slots) {
      slotByName.set(nameKey, [accepted.length]);
      accepted.push(candidate);
      continue;
    }

    const candMarker = buildAgentSkillMarker(candidate, skills);
    const candSrc = candidate.source?.trim().toLocaleLowerCase() ?? '';
    let merged = false;

    for (const slotIdx of slots) {
      const existing = accepted[slotIdx]!;
      const existingMarker = buildAgentSkillMarker(existing, skills);
      const existingSrc = existing.source?.trim().toLocaleLowerCase() ?? '';
      const sameMarker = candMarker === existingMarker;
      const conflictingExplicitSources = Boolean(candSrc && existingSrc && candSrc !== existingSrc);

      if (!sameMarker && conflictingExplicitSources) continue;

      const incomingWins = deduplicateSkillPriority(candidate) > deduplicateSkillPriority(existing);
      accepted[slotIdx] = incomingWins ? candidate : existing;
      merged = true;
      break;
    }

    if (!merged) {
      slots.push(accepted.length);
      accepted.push(candidate);
    }
  }

  return accepted;
}

const CATEGORY_RULES: ReadonlyArray<{ category: AgentSkillCategoryKey; pattern: RegExp }> = [
  {
    category: AGENT_SKILL_CATEGORY.COLLABORATION,
    pattern: /\b(wecomcli|wecom|feishu|lark|dingtalk|slack|email|calendar|meeting|smartsheet|smartpage|todo|contact|message|mail)\b|企业微信|微盘|日程|待办|通信录/iu,
  },
  {
    category: AGENT_SKILL_CATEGORY.CLOUD,
    pattern: /\b(cloudflare|wrangler|durable-objects|workers-best-practices|nextjs-on-cloudflare|agents-sdk|sandbox-stable|sandbox-next|sandbox-migrate|turnstile|basin|k2|deploy|docker|kubernetes|kubectl|k8s|terraform|aws|gcp|azure|r2)\b/iu,
  },
  {
    category: AGENT_SKILL_CATEGORY.AUTOMATION,
    pattern: /\b(agent-browser|playwright|puppeteer|selenium|browser|crawl|scrape|web-perf|lighthouse|cron|automation)\b/iu,
  },
  {
    category: AGENT_SKILL_CATEGORY.DESIGN,
    pattern: /\b(frontend-design|canvas-design|slideshow|figma|tailwind|ui|ux|design|css)\b/iu,
  },
  {
    category: AGENT_SKILL_CATEGORY.OFFICE,
    pattern: /\b(docx|xlsx|pptx|pdf|word|excel|spreadsheet|powerpoint|slides)\b/iu,
  },
  {
    category: AGENT_SKILL_CATEGORY.ENGINEERING,
    pattern: /\b(openspec|graphify|research|brainstorming|writing-plans|skill-creator|review|audit|security|test|debug|refactor|git|lint|sdk|mcp|code)\b/iu,
  },
];

/** Classify a skill into a human-friendly category while keeping directory grouping orthogonal. */
export function agentSkillCategoryKey(
  skill: Pick<AgentSkillEntry, 'name' | 'description' | 'source' | 'sourceUrl'>,
): AgentSkillCategoryKey {
  const nameLower = skill.name.trim().toLocaleLowerCase();
  const sourceLower = skill.source?.trim().toLocaleLowerCase();
  const featured = AGENT_SKILLS_FEATURED_CATALOG.find(
    (entry) => entry.name === nameLower && (!sourceLower || entry.source.toLocaleLowerCase() === sourceLower),
  );
  if (featured) return featured.category;

  const haystack = [skill.name, skill.source, skill.sourceUrl, skill.description].filter(Boolean).join(' ');
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(haystack)) return rule.category;
  }
  return AGENT_SKILL_CATEGORY.OTHER;
}

export interface ParsedAgentSkillSearchQuery {
  raw: string;
  terms: string[];
  groupFilter?: string;
  dirFilter?: string;
  sourceFilter?: string;
  layerFilter?: string;
  categoryFilter?: string;
  mountedFilter?: boolean;
  npxSource?: string;
  npxSkill?: string;
  isNpxCommand: boolean;
  onlineQuery: string;
}

function tokenizeQuery(raw: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  for (const match of raw.matchAll(pattern)) {
    const token = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (token) tokens.push(token);
  }
  return tokens;
}

function extractGithubShorthand(value: string): { source?: string; skill?: string } {
  const trimmed = value.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0 && !trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    const candidateSource = trimmed.slice(0, atIdx).trim();
    const candidateSkill = trimmed.slice(atIdx + 1).trim();
    if (isAgentSkillSource(candidateSource) && candidateSource.includes('/') && isAgentSkillName(candidateSkill)) {
      return { source: candidateSource, skill: candidateSkill };
    }
  }
  if (/^https?:\/\/github\.com\/([^/\s]+\/[^/\s#?]+)/iu.test(trimmed)) {
    const match = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s#?]+)/iu.exec(trimmed);
    const repo = match?.[1]?.replace(/\.git$/iu, '');
    if (repo && isAgentSkillSource(repo)) {
      return { source: repo };
    }
  }
  if (isAgentSkillSource(trimmed) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(trimmed)) {
    return { source: trimmed };
  }
  return {};
}

const NPX_COMMAND_VERBS = new Set(['find', 'search', 's', 'add', 'install', 'i']);
const NPX_SKIP_VALUE_FLAGS = new Set(['-a', '--agent']);
const NPX_NO_VALUE_FLAGS = new Set(['-y', '--yes', '-g', '--global', '--all']);

/**
 * Parse ordinary keywords, structured qualifiers (`dir:`, `path:`, `source:`,
 * `layer:`, `cat:`, `mounted:`), `owner/repo@skill`, and `npx skills find/add`
 * CLI commands into local filter predicates + clean `onlineQuery`.
 */
export function parseAgentSkillSearchQuery(raw: string): ParsedAgentSkillSearchQuery {
  const tokens = tokenizeQuery(raw);
  let idx = 0;
  let isNpxCommand = false;

  if (tokens[idx]?.toLocaleLowerCase() === 'npx') {
    isNpxCommand = true;
    idx += 1;
    while (idx < tokens.length && (tokens[idx] === '-y' || tokens[idx] === '--yes')) {
      idx += 1;
    }
  }
  if (tokens[idx]?.toLocaleLowerCase() === 'skills' && tokens[idx + 1] && NPX_COMMAND_VERBS.has(tokens[idx + 1]!.toLocaleLowerCase())) {
    isNpxCommand = true;
    idx += 2;
  }

  let groupFilter: string | undefined;
  let dirFilter: string | undefined;
  let sourceFilter: string | undefined;
  let layerFilter: string | undefined;
  let categoryFilter: string | undefined;
  let mountedFilter: boolean | undefined;
  let npxSource: string | undefined;
  let npxSkill: string | undefined;
  const terms: string[] = [];

  for (let i = idx; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const lower = token.toLocaleLowerCase();

    if (lower === '--skill' || lower === '-s') {
      const next = tokens[i + 1];
      if (next) {
        isNpxCommand = true;
        npxSkill = next.toLocaleLowerCase();
        i += 1;
      }
      continue;
    }
    if (lower.startsWith('--skill=')) {
      const val = token.slice('--skill='.length).trim();
      if (val) {
        isNpxCommand = true;
        npxSkill = val.toLocaleLowerCase();
      }
      continue;
    }
    if (NPX_SKIP_VALUE_FLAGS.has(lower)) {
      i += 1;
      continue;
    }
    if (NPX_NO_VALUE_FLAGS.has(lower)) {
      continue;
    }

    const colonIdx = token.indexOf(':');
    if (colonIdx > 0 && !token.startsWith('http://') && !token.startsWith('https://')) {
      const key = token.slice(0, colonIdx).toLocaleLowerCase();
      const val = token.slice(colonIdx + 1).trim();
      if (val) {
        if (key === 'group') { groupFilter = val.toLocaleLowerCase(); continue; }
        if (key === 'dir' || key === 'path') { dirFilter = val.toLocaleLowerCase(); continue; }
        if (key === 'source' || key === 'repo') { sourceFilter = val.toLocaleLowerCase(); continue; }
        if (key === 'layer') { layerFilter = val.toLocaleLowerCase(); continue; }
        if (key === 'cat' || key === 'category') { categoryFilter = val.toLocaleLowerCase(); continue; }
        if (key === 'mounted') {
          const valLower = val.toLocaleLowerCase();
          if (valLower === 'true' || valLower === '1' || valLower === 'yes') { mountedFilter = true; continue; }
          if (valLower === 'false' || valLower === '0' || valLower === 'no') { mountedFilter = false; continue; }
        }
      }
    }

    const gh = extractGithubShorthand(token);
    if (gh.source) {
      npxSource = gh.source;
      if (gh.skill) npxSkill = gh.skill.toLocaleLowerCase();
      continue;
    }

    terms.push(lower);
  }

  const onlineParts: string[] = [];
  if (npxSkill) onlineParts.push(npxSkill);
  if (npxSource && !npxSkill) onlineParts.push(npxSource);
  if (terms.length > 0) onlineParts.push(...terms);
  const onlineQuery = onlineParts.join(' ').trim().slice(0, AGENT_SKILLS_DIRECTORY.QUERY_CHARS);

  return {
    raw,
    terms,
    ...(groupFilter ? { groupFilter } : {}),
    ...(dirFilter ? { dirFilter } : {}),
    ...(sourceFilter ? { sourceFilter } : {}),
    ...(layerFilter ? { layerFilter } : {}),
    ...(categoryFilter ? { categoryFilter } : {}),
    ...(mountedFilter !== undefined ? { mountedFilter } : {}),
    ...(npxSource ? { npxSource } : {}),
    ...(npxSkill ? { npxSkill } : {}),
    isNpxCommand,
    onlineQuery,
  };
}

/** Filter agent skills by query text, directory/category/mounted qualifiers, and npx commands. */
export function filterAgentSkills<T extends Pick<AgentSkillEntry, 'name' | 'title' | 'author' | 'description' | 'source' | 'sourceUrl' | 'uri' | 'displayPath' | 'layer'>>(
  skills: readonly T[],
  query: string,
  options?: { mountedMarkers?: ReadonlySet<string> },
): T[] {
  const parsed = parseAgentSkillSearchQuery(query);
  const hasPredicates = parsed.terms.length > 0
    || Boolean(parsed.groupFilter)
    || Boolean(parsed.dirFilter)
    || Boolean(parsed.sourceFilter)
    || Boolean(parsed.layerFilter)
    || Boolean(parsed.categoryFilter)
    || parsed.mountedFilter !== undefined
    || Boolean(parsed.npxSource)
    || Boolean(parsed.npxSkill);
  if (!hasPredicates) return [...skills];

  return skills.filter((skill) => {
    const primaryGroup = agentSkillPrimaryGroup(skill);
    const dirGroup = agentSkillDirectoryGroup(skill);
    const category = agentSkillCategoryKey(skill);
    const sourceLabel = agentSkillSourceLabel(skill);

    if (parsed.groupFilter) {
      const gp = parsed.groupFilter;
      const groupOk = primaryGroup.toLocaleLowerCase().includes(gp)
        || dirGroup.toLocaleLowerCase().includes(gp);
      if (!groupOk) return false;
    }

    if (parsed.dirFilter) {
      const dirLower = dirGroup.toLocaleLowerCase();
      const displayLower = skill.displayPath?.toLocaleLowerCase() ?? '';
      const dirOk = parsed.dirFilter.startsWith('.') || parsed.dirFilter.startsWith('~/') || parsed.dirFilter.startsWith('/')
        ? dirLower.startsWith(parsed.dirFilter) || displayLower.startsWith(parsed.dirFilter)
        : dirLower.includes(parsed.dirFilter) || displayLower.includes(parsed.dirFilter);
      if (!dirOk) return false;
    }
    if (parsed.sourceFilter) {
      const sourceOk = [skill.source, skill.sourceUrl, skill.author, sourceLabel].some(
        (v) => v?.toLocaleLowerCase().includes(parsed.sourceFilter!),
      );
      if (!sourceOk) return false;
    }
    if (parsed.layerFilter) {
      if (!(skill.layer ?? '').toLocaleLowerCase().includes(parsed.layerFilter)) return false;
    }
    if (parsed.categoryFilter) {
      if (!category.toLocaleLowerCase().includes(parsed.categoryFilter)) return false;
    }
    if (parsed.mountedFilter !== undefined && options?.mountedMarkers) {
      const isMounted = options.mountedMarkers.has(buildAgentSkillMarker(skill, skills));
      if (isMounted !== parsed.mountedFilter) return false;
    }
    if (parsed.npxSkill) {
      const skillOk = skill.name.toLocaleLowerCase().includes(parsed.npxSkill)
        || (skill.description?.toLocaleLowerCase().includes(parsed.npxSkill) ?? false);
      if (!skillOk) return false;
    }
    if (parsed.npxSource) {
      const npxSourceLower = parsed.npxSource.toLocaleLowerCase();
      const sourceFields = [skill.source, skill.sourceUrl, sourceLabel, skill.displayPath];
      const matchesSource = sourceFields.some((v) => v?.toLocaleLowerCase().includes(npxSourceLower));
      // When `--skill name` narrowed the name and local entry lacks `source`, keep name match; otherwise check source or repo basename.
      const hasExplicitSource = Boolean(skill.source?.trim() || skill.sourceUrl?.trim());
      if (hasExplicitSource && !matchesSource) return false;
      if (!hasExplicitSource && !parsed.npxSkill) {
        const repoLeaf = npxSourceLower.split('/').pop() ?? npxSourceLower;
        if (!skill.name.toLocaleLowerCase().includes(repoLeaf) && !matchesSource) return false;
      }
    }

    if (parsed.terms.length > 0) {
      const fields = [
        skill.name,
        skill.title,
        skill.author,
        skill.description,
        skill.source,
        skill.sourceUrl,
        skill.displayPath,
        sourceLabel,
        primaryGroup,
        dirGroup,
        category,
      ];
      for (const term of parsed.terms) {
        if (!fields.some((value) => value?.toLocaleLowerCase().includes(term))) {
          return false;
        }
      }
    }
    return true;
  });
}
