import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_GUIDE_SOURCE_DIR, buildGuideDocs } from '../../scripts/build-guide-docs.mjs';
import { normalizeGuideLocale, resolveGuideLocale, runGuideCli } from '../../src/cli/guide.js';

let guideDir = '';

beforeAll(() => {
  guideDir = mkdtempSync(join(tmpdir(), 'imcodes-guide-cli-'));
  buildGuideDocs({ sourceDir: DEFAULT_GUIDE_SOURCE_DIR, outDir: guideDir });
});

afterAll(() => {
  if (guideDir) rmSync(guideDir, { recursive: true, force: true });
});

describe('imcodes guide CLI', () => {
  it('normalizes POSIX and BCP-47 locales cleanly and respects precedence', () => {
    expect(normalizeGuideLocale('zh_CN.UTF-8')).toBe('zh-CN');
    expect(normalizeGuideLocale('zh-TW')).toBe('zh-TW');
    expect(normalizeGuideLocale('zh_HK.UTF-8')).toBe('zh-TW');
    expect(normalizeGuideLocale('zh-Hant')).toBe('zh-TW');
    expect(normalizeGuideLocale('ja_JP.UTF-8')).toBe('ja');
    expect(normalizeGuideLocale('ko-KR')).toBe('ko');
    expect(normalizeGuideLocale('es_ES.UTF-8')).toBe('es');
    expect(normalizeGuideLocale('ru-RU')).toBe('ru');
    expect(normalizeGuideLocale('en_US.UTF-8')).toBe('en');
    expect(normalizeGuideLocale('C')).toBeNull();
    expect(normalizeGuideLocale('fr-FR')).toBeNull();

    expect(resolveGuideLocale(undefined, { LANG: 'zh_CN.UTF-8' })).toBe('zh-CN');
    expect(resolveGuideLocale(undefined, { IMCODES_UI_LOCALE: 'ja', LANG: 'zh_CN.UTF-8' })).toBe('ja');
    expect(resolveGuideLocale('zh-TW', { IMCODES_UI_LOCALE: 'ja', LANG: 'zh_CN.UTF-8' })).toBe('zh-TW');
    expect(resolveGuideLocale(undefined, { LANG: 'fr_FR.UTF-8' })).toBe('en');
  });

  it('lists complete 13-chapter master TOC with all subsections (no truncation) for bare invocation, list, and --json', async () => {
    const bare = await runGuideCli([], { guideDir, env: { LANG: 'zh_CN.UTF-8' } });
    expect(bare.exitCode).toBe(0);
    expect(bare.stdout).toContain('第 1 章');
    expect(bare.stdout).toContain('第 12 章');
    expect(bare.stdout).toContain('第 13 章');
    expect(bare.stdout).toContain('6.8');
    expect(bare.stdout).toContain('6.9');
    expect(bare.stdout).toContain('9.5');
    expect(bare.stdout).toContain('13.1');
    expect(bare.stdout).toContain('13.4');
    expect(bare.stdout).toContain('13.5');
    expect(bare.stdout).not.toMatch(/\(\+\d+\)/);
    expect(bare.stdout).toContain('imcodes guide <1-13> --lang zh-CN');

    const jsonRes = await runGuideCli(['list', '--lang', 'en', '--json'], { guideDir });
    expect(jsonRes.exitCode).toBe(0);
    const payload = JSON.parse(jsonRes.stdout) as {
      locale: string;
      chapters: Array<{ number: number; slug: string; headings: string[] }>;
    };
    expect(payload.locale).toBe('en');
    expect(payload.chapters).toHaveLength(13);
    expect(payload.chapters[5]?.slug).toBe('ch06');
    expect(payload.chapters[12]?.slug).toBe('ch13');

    // Every subsection heading from index.json must appear in plain-text list output.
    const enList = await runGuideCli(['list', '--lang', 'en'], { guideDir });
    expect(enList.exitCode).toBe(0);
    expect(enList.stdout).not.toMatch(/\(\+\d+\)/);
    for (const ch of payload.chapters) {
      for (const heading of ch.headings) {
        expect(enList.stdout, `missing heading in ch${ch.number}: ${heading}`).toContain(heading);
      }
    }
  });

  it('looks up individual chapters by number, slug, section id, and unambiguous keyword', async () => {
    for (const selector of ['6', 'ch6', 'ch06', 'ch6-sec']) {
      const res = await runGuideCli([selector, '--lang', 'zh-CN'], { guideDir });
      expect(res.exitCode, selector).toBe(0);
      expect(res.stdout, selector).toContain('## 第 6 章');
      expect(res.stdout, selector).toContain('添加智能体');
    }

    const byKeyword = await runGuideCli(['BYOK', '--lang', 'en'], { guideDir });
    expect(byKeyword.exitCode).toBe(0);
    expect(byKeyword.stdout).toContain('## Chapter 5');

    const jsonCh = await runGuideCli(['6', '--lang=en', '--json'], { guideDir });
    expect(jsonCh.exitCode).toBe(0);
    const parsed = JSON.parse(jsonCh.stdout) as { locale: string; chapter: { number: number }; markdown: string };
    expect(parsed.locale).toBe('en');
    expect(parsed.chapter.number).toBe(6);
    expect(parsed.markdown).toContain('## Chapter 6');

    const ch13Zh = await runGuideCli(['13', '--lang', 'zh-CN'], { guideDir });
    expect(ch13Zh.exitCode).toBe(0);
    expect(ch13Zh.stdout).toContain('## 第 13 章');
    expect(ch13Zh.stdout).toContain('企业微信');

    const outOfRange = await runGuideCli(['99', '--lang', 'en'], { guideDir });
    expect(outOfRange.exitCode).toBe(1);
    expect(outOfRange.stderr).toContain('Chapter 99 not found');
  });

  it('searches across chapters with snippets, --limit, --json, and handles misses gracefully', async () => {
    const zhSearch = await runGuideCli(['search', '添加智能体', '--lang', 'zh-CN'], { guideDir });
    expect(zhSearch.exitCode).toBe(0);
    expect(zhSearch.stdout).toContain('[6]');
    expect(zhSearch.stdout).toContain('imcodes guide 6 --lang zh-CN');

    const byokSearch = await runGuideCli(['search', 'BYOK', '--lang', 'en', '--limit', '2', '--json'], { guideDir });
    expect(byokSearch.exitCode).toBe(0);
    const parsed = JSON.parse(byokSearch.stdout) as { matches: Array<{ number: number; command: string }> };
    expect(parsed.matches.length).toBeGreaterThan(0);
    expect(parsed.matches.length).toBeLessThanOrEqual(2);
    expect(parsed.matches[0]?.number).toBe(5);

    const preCheck = await runGuideCli(['search', 'preCheck', '--lang', 'zh-CN'], { guideDir });
    expect(preCheck.exitCode).toBe(0);
    expect(preCheck.stdout).toContain('[9]');

    const allSearch = await runGuideCli(['search', '@all', '--lang', 'zh-CN'], { guideDir });
    expect(allSearch.exitCode).toBe(0);
    expect(allSearch.stdout).toContain('[6]');

    const miss = await runGuideCli(['search', 'zzz_nonexistent_token_999', '--lang', 'en'], { guideDir });
    expect(miss.exitCode).toBe(0);
    expect(miss.stdout).toContain('No matches');

    const emptyQuery = await runGuideCli(['search', '--lang', 'en'], { guideDir });
    expect(emptyQuery.exitCode).toBe(2);
  });

  it('centers long-line search snippets around the matched phrase/term so hits are never truncated away', async () => {
    // Real EN guide regressions from audit:
    // 1. "counterexamples" in EN Chapter 6
    const enCounter = await runGuideCli(['search', 'counterexamples', '--lang', 'en'], { guideDir });
    expect(enCounter.exitCode).toBe(0);
    expect(enCounter.stdout).toContain('[6]');
    expect(enCounter.stdout.toLowerCase()).toContain('counterexamples');

    const enCounterJson = await runGuideCli(['search', 'counterexamples', '--lang', 'en', '--json'], { guideDir });
    const counterParsed = JSON.parse(enCounterJson.stdout) as { matches: Array<{ number: number; snippets: string[] }> };
    const ch6Match = counterParsed.matches.find((m) => m.number === 6);
    expect(ch6Match).toBeDefined();
    expect(ch6Match!.snippets.some((s) => s.toLowerCase().includes('counterexamples'))).toBe(true);

    // 2. "BYOK" in EN Chapter 11 (beyond char 180 on a long line)
    const enByokJson = await runGuideCli(['search', 'BYOK', '--lang', 'en', '--limit', '13', '--json'], { guideDir });
    const byokParsed = JSON.parse(enByokJson.stdout) as { matches: Array<{ number: number; snippets: string[] }> };
    const ch11Match = byokParsed.matches.find((m) => m.number === 11);
    expect(ch11Match).toBeDefined();
    expect(ch11Match!.snippets.some((s) => s.includes('BYOK'))).toBe(true);

    // 3. Synthetic tail match past char 400 with both leading and trailing context ellipses.
    const synthDir = mkdtempSync(join(tmpdir(), 'imcodes-guide-snippet-'));
    try {
      mkdirSync(join(synthDir, 'en'), { recursive: true });
      const longLine = `${'prefix '.repeat(60)}needle_tail_token${' suffix'.repeat(40)}`;
      const md = `## Chapter 1 · Long Line\n\n${longLine}\n`;
      writeFileSync(join(synthDir, 'en', 'ch01.md'), md, 'utf8');
      writeFileSync(
        join(synthDir, 'index.json'),
        JSON.stringify({
          version: 'v1.0',
          generatedFrom: 'test',
          locales: {
            en: {
              title: 'Test Guide',
              version: 'v1.0',
              chapters: [{ number: 1, id: 'ch1-sec', slug: 'ch01', title: 'Chapter 1 · Long Line', file: 'en/ch01.md', headings: [], byteSize: Buffer.byteLength(md, 'utf8') }],
            },
          },
        }),
        'utf8',
      );
      const res = await runGuideCli(['search', 'needle_tail_token', '--lang', 'en', '--json'], { guideDir: synthDir });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout) as { matches: Array<{ snippets: string[] }> };
      const snippet = parsed.matches[0]!.snippets[0]!;
      expect(snippet).toContain('needle_tail_token');
      expect(snippet.startsWith('…')).toBe(true);
      expect(snippet.endsWith('…')).toBe(true);
      expect(snippet.length).toBeLessThanOrEqual(180);
    } finally {
      rmSync(synthDir, { recursive: true, force: true });
    }
  });

  it('fails cleanly with actionable message when dist/guide/index.json is missing', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'imcodes-guide-missing-'));
    try {
      const res = await runGuideCli(['list'], { guideDir: emptyDir });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('npm run build');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
