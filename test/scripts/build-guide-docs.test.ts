import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_GUIDE_SOURCE_DIR,
  SUPPORTED_GUIDE_LOCALES,
  buildGuideDocs,
  decodeHtmlEntities,
  extractChaptersFromGuideHtml,
} from '../../scripts/build-guide-docs.mjs';
import { UI_LOCALES } from '../../shared/ui-locale.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('build-guide-docs.mjs', () => {
  it('uses the canonical 7 UI locales from shared/ui-locale.ts', () => {
    expect([...SUPPORTED_GUIDE_LOCALES]).toEqual([...UI_LOCALES]);
  });

  it('decodes named and numeric HTML entities cleanly without double-unescaping', () => {
    expect(decodeHtmlEntities('A &amp; B &lt;tag&gt; &quot;hi&quot; &rarr; &#8592; &#x2192;')).toBe(
      'A & B <tag> "hi" → ← →',
    );
    expect(decodeHtmlEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
  });

  it('extracts all 7 landing/guide/*.html locales into 13 clean Markdown chapters + valid index.json', () => {
    const outDir = makeTempDir('imcodes-guide-out-');
    const result = buildGuideDocs({ sourceDir: DEFAULT_GUIDE_SOURCE_DIR, outDir });

    expect(result.skipped).toBe(false);
    expect(result.locales).toEqual([...UI_LOCALES]);
    expect(result.chapterCount).toBe(13);

    const indexPath = join(outDir, 'index.json');
    expect(existsSync(indexPath)).toBe(true);
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      version: string;
      generatedFrom: string;
      locales: Record<string, {
        title: string;
        version: string;
        chapters: Array<{
          number: number;
          id: string;
          slug: string;
          title: string;
          file: string;
          headings: string[];
          byteSize: number;
        }>;
      }>;
    };
    expect(index.generatedFrom).toBe('landing/guide');
    expect(index.version).toMatch(/^v\d+\.\d+/);

    const expectedChatToolsByLocale: Record<string, string[]> = {
      'zh-CN': ['企业微信', '飞书', '钉钉'],
      'zh-TW': ['LINE 官方帳號', 'Slack', 'Microsoft Teams', '企業微信'],
      en: ['Slack', 'Microsoft Teams', 'Discord'],
      ja: ['Slack', 'LINE WORKS', 'Chatwork', 'Microsoft Teams'],
      ko: ['Slack', 'KakaoWork', 'LINE WORKS', 'Microsoft Teams'],
      es: ['Slack', 'Microsoft Teams', 'Discord', 'Telegram Bot'],
      ru: ['Telegram Bot', 'Slack', 'Microsoft Teams', 'Discord'],
    };
    const bannedChatPhrases = /解密数据库|个人微信|個人微信|personal WeChat|個人向け WeChat|개인용 WeChat|WeChat personal|личного WeChat|database decryption|ローカル DB 復号|DB 복호화|descifrar bases de datos|расшифровки локальной базы/i;
    const internalRepoTermsInTitle = /公共仓|公共倉|Public Repo|パブリック|공개 저장소|repositorio público|публичн/i;

    for (const locale of UI_LOCALES) {
      const entry = index.locales[locale];
      expect(entry, locale).toBeDefined();
      expect(entry!.title.length).toBeGreaterThan(5);
      expect(entry!.chapters.length).toBe(13);

      for (let i = 0; i < 13; i += 1) {
        const ch = entry!.chapters[i]!;
        expect(ch.number).toBe(i + 1);
        expect(ch.id).toBe(`ch${i + 1}-sec`);
        expect(ch.slug).toBe(`ch${String(i + 1).padStart(2, '0')}`);
        expect(ch.file).toBe(`${locale}/${ch.slug}.md`);
        expect(ch.title.length).toBeGreaterThan(2);

        const absFile = join(outDir, ...ch.file.split('/'));
        expect(existsSync(absFile)).toBe(true);
        const markdown = readFileSync(absFile, 'utf8');
        expect(Buffer.byteLength(markdown, 'utf8')).toBe(ch.byteSize);
        expect(markdown.startsWith('## ')).toBe(true);

        // No raw HTML tags or garbled entities outside fenced code blocks.
        const outsideCode = stripFencedCodeBlocks(markdown);
        expect(outsideCode, `${locale}/${ch.slug}`).not.toMatch(/<\/?(?:section|div|nav|button|table|thead|tbody|tr|th|td|pre|figure|figcaption|img|a)\b/i);
        expect(outsideCode, `${locale}/${ch.slug}`).not.toMatch(/&(?:amp|lt|gt|quot|nbsp|rarr|larr|middot|mdash|ndash|hellip);/i);
        expect(outsideCode, `${locale}/${ch.slug}`).not.toMatch(/&#x?[0-9a-fA-F]+;/);
        expect(outsideCode, `${locale}/${ch.slug}`).not.toMatch(/(?<![A-Za-z0-9])OCU(?![A-Za-z0-9])/);
      }

      const ch9Md = readFileSync(join(outDir, locale, 'ch09.md'), 'utf8');
      const ch13Md = readFileSync(join(outDir, locale, 'ch13.md'), 'utf8');
      const ch13Title = entry!.chapters[12]!.title;
      expect(internalRepoTermsInTitle.test(ch13Title), `${locale} ch13 title leaked internal repo qualifier: ${ch13Title}`).toBe(false);
      for (const tool of expectedChatToolsByLocale[locale] ?? []) {
        expect(ch13Md, `${locale}/ch13 missing localized tool ${tool}`).toContain(tool);
      }
      expect(bannedChatPhrases.test(ch9Md), `${locale}/ch09 contains banned decryption/personal-WeChat phrase`).toBe(false);
      expect(bannedChatPhrases.test(ch13Md), `${locale}/ch13 contains banned decryption/personal-WeChat phrase`).toBe(false);
      expect(ch13Md, `${locale}/ch13`).toContain('submit_work_report');
      expect(ch13Md, `${locale}/ch13`).toContain('ask_question');
      expect(ch13Md, `${locale}/ch13`).toMatch(/Mac.*(?:SMS|短信|簡訊)/i);
      expect(entry!.chapters[12]!.headings.length, `${locale}/ch13 headings count`).toBe(5);
      expect(ch13Md, `${locale}/ch13 missing 13.5`).toContain('13.5');
      expect(ch13Md, `${locale}/ch13 missing git worktree`).toContain('git worktree');
      expect(ch13Md, `${locale}/ch13 missing /handoff`).toContain('/handoff');

      // Verify §6.4 Four-Tier Identity depth & accuracy across all 7 locales.
      const ch6Md = readFileSync(join(outDir, locale, 'ch06.md'), 'utf8');
      expect(ch6Md, `${locale}/ch06 missing 6.4`).toContain('6.4');
      expect(ch6Md, `${locale}/ch06 missing injection order`).toContain('`user` → `project` → `pair` → `session`');
      expect(ch6Md, `${locale}/ch06 missing precedence chain`).toMatch(/User\s*\)?\s*<[^<\n]+Project\s*\)?\s*<[^<\n]+Pair\s*\)?\s*<[^<\n]+Session\s*\)?\s*</i);
      expect(ch6Md, `${locale}/ch06 missing append: true`).toContain('append: true');
      expect(ch6Md, `${locale}/ch06 missing 100k limit`).toMatch(/100[, ]000/);
      expect(ch6Md, `${locale}/ch06 missing Prompt Cache`).toContain('Prompt Cache');
      for (const tool of [
        'session_identity_get',
        'session_identity_set',
        'session_identity_clear',
        'session_identity_refresh',
      ]) {
        expect(ch6Md, `${locale}/ch06 missing ${tool}`).toContain(tool);
      }
      expect(ch6Md, `${locale}/ch06 missing Memory comparison`).toMatch(/Memory|Memoria/i);
      expect(ch6Md, `${locale}/ch06 missing Agent Skills comparison`).toMatch(/Agent (?:Skills|技能)/i);
      expect(ch6Md, `${locale}/ch06 missing sourceFile accuracy`).toContain('sourceFile');
      expect(ch6Md, `${locale}/ch06 leaked enterprise-only identity terms`).not.toMatch(/企业级.*审批|部门级.*审批|企業級.*審批|部門級.*審批|department-level identity|enterprise-level identity/i);

      // Verify Ch.5 highlights native third-party official subscription reuse vs BYOK-only APIs.
      const ch5Md = readFileSync(join(outDir, locale, 'ch05.md'), 'utf8');
      expect(ch5Md, `${locale}/ch05 missing Base URL`).toContain('Base URL');
      expect(ch5Md, `${locale}/ch05 missing API Key`).toContain('API Key');
      expect(ch5Md, `${locale}/ch05 missing 5x-20x comparison`).toContain('5×–20×');
      expect(ch5Md, `${locale}/ch05 missing 18+`).toContain('18+');
      expect(ch5Md, `${locale}/ch05 missing Claude Code`).toContain('Claude Code');
      expect(ch5Md, `${locale}/ch05 missing Codex`).toContain('Codex');
      expect(ch5Md, `${locale}/ch05 missing GitHub Copilot`).toContain('GitHub Copilot');
    }

    // Verify §6.9 no longer claims task pairs auto-ingest into Work Reports.
    const zhCh6 = readFileSync(join(outDir, 'zh-CN', 'ch06.md'), 'utf8');
    expect(zhCh6).not.toContain('当任务对完成或进入需关注/阻塞状态时会自动生成汇报');
    const enCh6 = readFileSync(join(outDir, 'en', 'ch06.md'), 'utf8');
    expect(enCh6).not.toContain('task pairs automatically generate a report');

    // Verify Markdown tables and fenced code blocks are preserved cleanly.
    const zhCh1 = readFileSync(join(outDir, 'zh-CN', 'ch01.md'), 'utf8');
    expect(zhCh1).toContain('| --- |');
    const zhCh2 = readFileSync(join(outDir, 'zh-CN', 'ch02.md'), 'utf8');
    expect(zhCh2).toContain('```bash');
    expect(zhCh2).toContain('curl -fsSL https://im.codes/install.sh | bash');

    // Verify upstream Stage 1 + Chapter 13 features are present in extracted chapters.
    const zhAll = Array.from({ length: 13 }, (_, idx) =>
      readFileSync(join(outDir, 'zh-CN', `ch${String(idx + 1).padStart(2, '0')}.md`), 'utf8'),
    ).join('\n');
    for (const keyword of ['添加智能体', '@all', 'BYOK', 'preCheck', 'imcodes rcu', '工作汇报', '工作计划', '企业微信', '实战落地案例']) {
      expect(zhAll, `missing keyword: ${keyword}`).toContain(keyword);
    }
    const zhCh4 = readFileSync(join(outDir, 'zh-CN', 'ch04.md'), 'utf8');
    expect(zhCh4).toContain('WeChat');

    // Verify build-daemon-runtime copies the entire dist/ tree (including dist/guide/).
    const runtimeScript = readFileSync(join(process.cwd(), 'scripts', 'build-daemon-runtime.mjs'), 'utf8');
    expect(runtimeScript).toContain("cpSync(join(repoRoot, 'dist'), join(packageDir, 'dist')");
  });

  it('skips cleanly when sourceDir does not exist and fails on missing/empty locale files', () => {
    const missingSrc = join(makeTempDir('imcodes-guide-empty-'), 'nonexistent');
    const outDir = makeTempDir('imcodes-guide-out-missing-');
    expect(buildGuideDocs({ sourceDir: missingSrc, outDir }).skipped).toBe(true);

    const brokenSrc = makeTempDir('imcodes-guide-broken-');
    writeFileSync(join(brokenSrc, 'en.html'), '<html><title>Test</title><section id="ch1-sec"><h2>Ch 1</h2><p>Hi</p></section></html>');
    expect(() => buildGuideDocs({ sourceDir: brokenSrc, outDir, locales: ['en', 'zh-CN'] })).toThrow(/Missing guide HTML/i);

    writeFileSync(join(brokenSrc, 'zh-CN.html'), '   ');
    expect(() => buildGuideDocs({ sourceDir: brokenSrc, outDir, locales: ['en', 'zh-CN'] })).toThrow(/empty/i);

    mkdirSync(join(brokenSrc, 'mismatch'), { recursive: true });
    writeFileSync(join(brokenSrc, 'zh-CN.html'), '<html><title>Test</title><section id="ch2-sec"><h2>Ch 2</h2><p>Hi</p></section></html>');
    expect(() => buildGuideDocs({ sourceDir: brokenSrc, outDir, locales: ['en', 'zh-CN'] })).toThrow(/mismatch/i);
  });

  it('renders nested lists, inline code with backticks, tables with pipes, callouts, and strips UI chrome', () => {
    const html = `
      <html>
        <head><title>Sample Guide</title><meta name="description" content="Sample (v2.3)"></head>
        <body>
          <section class="chapter" id="ch1-sec">
            <h2 id="ch1">Chapter 1 &amp; Intro<a class="heading-anchor" href="#ch1">#</a></h2>
            <h3 id="s1-1">1.1 Basics<a class="heading-anchor" href="#s1-1">#</a></h3>
            <div class="callout tip"><p><strong>Tip</strong>: Use <code>foo\`bar</code>.</p></div>
            <ul><li>Outer<ul><li>Inner item</li></ul></li></ul>
            <table><thead><tr><th>Key</th><th>Note</th></tr></thead><tbody><tr><td><code>a|b</code></td><td><a href="https://im.codes">IM.codes</a></td></tr></tbody></table>
            <div class="code-block"><div class="code-head"><span>bash</span><button class="copy-btn">Copy</button></div><pre><code class="lang-bash">echo &lt;ok&gt; &amp; done</code></pre></div>
            <figure><img src="./x.webp" alt="Arch"><figcaption>Architecture Diagram</figcaption></figure>
            <nav class="chapter-pager"><a href="#ch2">Next</a></nav>
          </section>
        </body>
      </html>
    `;
    const extracted = extractChaptersFromGuideHtml(html, 'en');
    expect(extracted.version).toBe('v2.3');
    expect(extracted.chapters).toHaveLength(1);
    const md = extracted.chapters[0]!.markdown;
    expect(md).toContain('## Chapter 1 & Intro');
    expect(md).toContain('### 1.1 Basics');
    expect(md).toContain('> **Tip**: Use ``foo`bar``.');
    expect(md).toContain('- Outer\n  - Inner item');
    expect(md).toContain('| `a\\|b` | [IM.codes](https://im.codes) |');
    expect(md).toContain('```bash\necho <ok> & done\n```');
    expect(md).toContain('*Architecture Diagram*');
    expect(md).not.toContain('Copy');
    expect(md).not.toContain('Next');
    expect(md).not.toContain('<img');
  });
});
