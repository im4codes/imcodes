import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  UI_LOCALES,
  UI_LOCALE_DEFAULT,
  matchUiLocale,
  type UiLocale,
} from '../../shared/ui-locale.js';

export interface GuideChapterEntry {
  number: number;
  id: string;
  slug: string;
  title: string;
  file: string;
  headings: string[];
  byteSize: number;
}

export interface GuideLocaleIndex {
  title: string;
  version: string;
  chapters: GuideChapterEntry[];
}

export interface GuideIndexDocument {
  version: string;
  generatedFrom: string;
  locales: Partial<Record<UiLocale, GuideLocaleIndex>>;
}

export interface GuideCliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GuideCliOptions {
  guideDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface GuideSearchMatch {
  number: number;
  id: string;
  slug: string;
  title: string;
  score: number;
  matchedHeadings: string[];
  snippets: string[];
  command: string;
}

const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 12;
const MAX_SNIPPETS_PER_CHAPTER = 3;
const MAX_SNIPPET_CHARS = 180;

export function normalizeGuideLocale(raw: string | null | undefined): UiLocale | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === 'C' || trimmed.toUpperCase() === 'POSIX') return null;
  const baseTag = trimmed.split('.')[0]?.split('@')[0]?.trim() ?? trimmed;
  return matchUiLocale(baseTag);
}

export function resolveGuideLocale(
  explicitLang?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): UiLocale {
  const candidates = [
    explicitLang,
    env.IMCODES_UI_LOCALE,
    env.LC_ALL,
    env.LANG,
  ];
  for (const candidate of candidates) {
    const matched = normalizeGuideLocale(candidate);
    if (matched) return matched;
  }
  return UI_LOCALE_DEFAULT;
}

export function resolveDefaultGuideDir(moduleUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl));
  const candidates = [
    resolve(here, '../../guide'), // Built dist/src/cli/guide.js -> dist/guide
    resolve(here, '../../dist/guide'), // Dev tsx src/cli/guide.ts -> dist/guide
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.json'))) return candidate;
  }
  return candidates[0]!;
}

function loadGuideIndex(guideDir: string): { ok: true; index: GuideIndexDocument } | { ok: false; message: string } {
  const indexPath = join(guideDir, 'index.json');
  if (!existsSync(indexPath)) {
    return {
      ok: false,
      message: `IM.codes offline guide not found at ${indexPath}. Run \`npm run build\` to generate dist/guide.\n`,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as GuideIndexDocument;
    if (!parsed || typeof parsed !== 'object' || !parsed.locales || typeof parsed.locales !== 'object') {
      return {
        ok: false,
        message: `IM.codes offline guide index at ${indexPath} is invalid.\n`,
      };
    }
    return { ok: true, index: parsed };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Failed to read IM.codes offline guide index at ${indexPath}: ${detail}\n`,
    };
  }
}

function selectLocaleData(
  index: GuideIndexDocument,
  requested: UiLocale,
): { locale: UiLocale; data: GuideLocaleIndex } | null {
  const direct = index.locales[requested];
  if (direct) return { locale: requested, data: direct };
  const fallback = index.locales[UI_LOCALE_DEFAULT];
  if (fallback) return { locale: UI_LOCALE_DEFAULT, data: fallback };
  for (const loc of UI_LOCALES) {
    const entry = index.locales[loc];
    if (entry) return { locale: loc, data: entry };
  }
  return null;
}

function readChapterMarkdown(guideDir: string, chapter: GuideChapterEntry): string {
  return readFileSync(join(guideDir, ...chapter.file.split('/')), 'utf8');
}

function formatHelp(): string {
  return [
    'IM.codes Offline User Guide CLI',
    '',
    'Usage:',
    '  imcodes guide [list] [--lang <locale>] [--json]',
    '  imcodes guide <chapter> [--lang <locale>] [--json]',
    '  imcodes guide search <query...> [--lang <locale>] [--limit <n>] [--json]',
    '',
    'Examples:',
    '  imcodes guide list --lang zh-CN',
    '  imcodes guide 6 --lang zh-CN',
    '  imcodes guide ch06 --lang en',
    '  imcodes guide search "BYOK" --lang zh-CN',
    '',
    `Supported locales: ${UI_LOCALES.join(', ')}`,
    '',
  ].join('\n');
}

function parseGuideArgs(argv: readonly string[]): {
  ok: true;
  help: boolean;
  lang?: string;
  json: boolean;
  limit: number;
  positionals: string[];
} | { ok: false; error: string } {
  let help = false;
  let lang: string | undefined;
  let json = false;
  let limit = DEFAULT_SEARCH_LIMIT;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--lang') {
      const next = argv[i + 1];
      if (!next) return { ok: false, error: 'Missing value for --lang\n' };
      lang = next;
      i += 1;
    } else if (arg.startsWith('--lang=')) {
      const val = arg.slice('--lang='.length);
      if (!val) return { ok: false, error: 'Missing value for --lang\n' };
      lang = val;
    } else if (arg === '--limit') {
      const next = argv[i + 1];
      const parsed = next ? Number.parseInt(next, 10) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { ok: false, error: 'Invalid value for --limit (expected positive integer)\n' };
      }
      limit = Math.min(parsed, MAX_SEARCH_LIMIT);
      i += 1;
    } else if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { ok: false, error: 'Invalid value for --limit (expected positive integer)\n' };
      }
      limit = Math.min(parsed, MAX_SEARCH_LIMIT);
    } else if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown option: ${arg}\n` };
    } else {
      positionals.push(arg);
    }
  }

  return { ok: true, help, lang, json, limit, positionals };
}

function parseChapterSelector(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  const numMatch = trimmed.match(/^(?:ch(?:apter)?[-_\s]*)?0*(\d+)(?:-sec)?$/);
  if (!numMatch) return null;
  const num = Number.parseInt(numMatch[1]!, 10);
  return Number.isFinite(num) && num >= 1 ? num : null;
}

function findChapter(
  chapters: readonly GuideChapterEntry[],
  selector: string,
): { ok: true; chapter: GuideChapterEntry } | { ok: false; message: string } {
  const number = parseChapterSelector(selector);
  if (number !== null) {
    const exact = chapters.find((ch) => ch.number === number);
    if (exact) return { ok: true, chapter: exact };
    return {
      ok: false,
      message: `Chapter ${number} not found. Available chapters: 1-${chapters.length}. Run \`imcodes guide list\` to browse.\n`,
    };
  }

  const needle = selector.trim().toLowerCase();
  if (!needle) {
    return { ok: false, message: 'Empty chapter selector. Run `imcodes guide list` to browse.\n' };
  }
  const titleMatches = chapters.filter((ch) => ch.title.toLowerCase().includes(needle));
  if (titleMatches.length === 1) return { ok: true, chapter: titleMatches[0]! };
  if (titleMatches.length > 1) {
    const options = titleMatches.map((ch) => `  ${ch.number}: ${ch.title}`).join('\n');
    return {
      ok: false,
      message: `Ambiguous chapter selector "${selector}". Matches:\n${options}\nUse a chapter number (e.g. \`imcodes guide ${titleMatches[0]!.number}\`).\n`,
    };
  }

  const headingMatches = chapters.filter((ch) =>
    ch.headings.some((h) => h.toLowerCase().includes(needle)),
  );
  if (headingMatches.length === 1) return { ok: true, chapter: headingMatches[0]! };
  if (headingMatches.length > 1) {
    const options = headingMatches.map((ch) => `  ${ch.number}: ${ch.title}`).join('\n');
    return {
      ok: false,
      message: `Multiple chapters match "${selector}":\n${options}\nUse a chapter number or \`imcodes guide search "${selector}"\`.\n`,
    };
  }

  return {
    ok: false,
    message: `No chapter matched "${selector}". Try \`imcodes guide search "${selector}"\` or \`imcodes guide list\`.\n`,
  };
}

function truncateSnippet(line: string, lowerQuery: string, terms: readonly string[]): string {
  const cleaned = line.trim().replace(/\s+/g, ' ');
  if (cleaned.length <= MAX_SNIPPET_CHARS) return cleaned;

  const lower = cleaned.toLowerCase();
  let matchIndex = lowerQuery ? lower.indexOf(lowerQuery) : -1;
  let matchLength = matchIndex >= 0 ? lowerQuery.length : 0;
  if (matchIndex < 0) {
    for (const term of terms) {
      if (!term) continue;
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        matchIndex = idx;
        matchLength = term.length;
        break;
      }
    }
  }
  if (matchIndex < 0) {
    return `${cleaned.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
  }

  const budget = Math.max(matchLength, MAX_SNIPPET_CHARS - 2);
  let start = Math.max(0, matchIndex - Math.floor((budget - matchLength) / 2));
  let end = start + budget;
  if (end > cleaned.length) {
    end = cleaned.length;
    start = Math.max(0, end - budget);
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < cleaned.length ? '…' : '';
  return `${prefix}${cleaned.slice(start, end).trim()}${suffix}`;
}

function searchGuideChapters(
  guideDir: string,
  locale: UiLocale,
  data: GuideLocaleIndex,
  query: string,
  limit: number,
): GuideSearchMatch[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lowerQuery = trimmed.toLowerCase();
  const terms = lowerQuery.split(/\s+/).filter(Boolean);
  const matches: GuideSearchMatch[] = [];

  for (const ch of data.chapters) {
    const body = readChapterMarkdown(guideDir, ch);
    const titleLower = ch.title.toLowerCase();
    const matchedHeadings = ch.headings.filter((h) => {
      const hLower = h.toLowerCase();
      return hLower.includes(lowerQuery) || terms.every((term) => hLower.includes(term));
    });
    const bodyLower = body.toLowerCase();
    const hasPhrase = titleLower.includes(lowerQuery) || bodyLower.includes(lowerQuery);
    const hasAllTerms = terms.every((term) => titleLower.includes(term) || bodyLower.includes(term));
    if (!hasPhrase && !hasAllTerms) continue;

    let score = 0;
    if (titleLower.includes(lowerQuery)) score += 30;
    else if (terms.every((t) => titleLower.includes(t))) score += 15;
    score += matchedHeadings.length * 10;
    if (hasPhrase) score += 8;

    const snippets: string[] = [];
    const lines = body.split('\n');
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate || candidate.startsWith('## ')) continue;
      const lineLower = candidate.toLowerCase();
      const lineHit = lineLower.includes(lowerQuery) || terms.some((term) => lineLower.includes(term));
      if (!lineHit) continue;
      if (lineLower.includes(lowerQuery)) score += 3;
      else score += 1;
      const formatted = truncateSnippet(candidate, lowerQuery, terms);
      if (snippets.length < MAX_SNIPPETS_PER_CHAPTER && !snippets.includes(formatted)) {
        snippets.push(formatted);
      }
    }

    matches.push({
      number: ch.number,
      id: ch.id,
      slug: ch.slug,
      title: ch.title,
      score,
      matchedHeadings: matchedHeadings.slice(0, 3),
      snippets,
      command: `imcodes guide ${ch.number} --lang ${locale}`,
    });
  }

  matches.sort((a, b) => b.score - a.score || a.number - b.number);
  return matches.slice(0, limit);
}

export async function runGuideCli(
  argv: readonly string[],
  options: GuideCliOptions = {},
): Promise<GuideCliResult> {
  const parsed = parseGuideArgs(argv);
  if (!parsed.ok) {
    return { stdout: '', stderr: parsed.error, exitCode: 2 };
  }
  if (parsed.help) {
    return { stdout: formatHelp(), stderr: '', exitCode: 0 };
  }

  const guideDir = options.guideDir ?? resolveDefaultGuideDir();
  const loaded = loadGuideIndex(guideDir);
  if (!loaded.ok) {
    return { stdout: '', stderr: loaded.message, exitCode: 1 };
  }

  const requestedLocale = resolveGuideLocale(parsed.lang, options.env ?? process.env);
  const selected = selectLocaleData(loaded.index, requestedLocale);
  if (!selected) {
    return { stdout: '', stderr: 'No guide locales found in index.json.\n', exitCode: 1 };
  }
  const { locale, data } = selected;
  const [cmd, ...rest] = parsed.positionals;

  // `imcodes guide` or `imcodes guide list`
  if (!cmd || cmd === 'list' || cmd === 'toc') {
    if (parsed.json) {
      return {
        stdout: `${JSON.stringify({ locale, version: data.version, title: data.title, chapters: data.chapters }, null, 2)}\n`,
        stderr: '',
        exitCode: 0,
      };
    }
    const lines = [
      `${data.title} (${data.version} · ${locale})`,
      '',
    ];
    for (const ch of data.chapters) {
      lines.push(`${String(ch.number).padStart(2, ' ')}. ${ch.title}`);
      if (ch.headings.length > 0) {
        const preview = ch.headings.slice(0, 4).join(' | ');
        const suffix = ch.headings.length > 4 ? ` (+${ch.headings.length - 4})` : '';
        lines.push(`    ${preview}${suffix}`);
      }
    }
    lines.push('');
    lines.push(`Read a chapter: imcodes guide <1-${data.chapters.length}> --lang ${locale}`);
    lines.push(`Search keyword: imcodes guide search "<query>" --lang ${locale}`);
    return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 };
  }

  // `imcodes guide search <query...>`
  if (cmd === 'search') {
    const query = rest.join(' ').trim();
    if (!query) {
      return { stdout: '', stderr: 'Usage: imcodes guide search <query...> [--lang <locale>] [--limit <n>] [--json]\n', exitCode: 2 };
    }
    const matches = searchGuideChapters(guideDir, locale, data, query, parsed.limit);
    if (parsed.json) {
      return {
        stdout: `${JSON.stringify({ locale, version: data.version, query, matches }, null, 2)}\n`,
        stderr: '',
        exitCode: 0,
      };
    }
    if (matches.length === 0) {
      return {
        stdout: `No matches for "${query}" in ${locale} guide (${data.version}). Try \`imcodes guide list --lang ${locale}\` or a broader keyword.\n`,
        stderr: '',
        exitCode: 0,
      };
    }
    const lines = [`Matches for "${query}" (${locale} · ${data.version}):`, ''];
    for (const match of matches) {
      lines.push(`[${match.number}] ${match.title}`);
      if (match.matchedHeadings.length > 0) {
        lines.push(`  Headings: ${match.matchedHeadings.join(' | ')}`);
      }
      for (const snippet of match.snippets) {
        lines.push(`  - ${snippet}`);
      }
      lines.push(`  -> ${match.command}`);
      lines.push('');
    }
    return { stdout: `${lines.join('\n').trimEnd()}\n`, stderr: '', exitCode: 0 };
  }

  // `imcodes guide <chapter>`
  const selector = [cmd, ...rest].join(' ');
  const found = findChapter(data.chapters, selector);
  if (!found.ok) {
    return { stdout: '', stderr: found.message, exitCode: 1 };
  }
  const markdown = readChapterMarkdown(guideDir, found.chapter);
  if (parsed.json) {
    return {
      stdout: `${JSON.stringify({
        locale,
        version: data.version,
        chapter: found.chapter,
        markdown,
      }, null, 2)}\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  return { stdout: markdown, stderr: '', exitCode: 0 };
}
