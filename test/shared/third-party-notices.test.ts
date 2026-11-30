import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { THIRD_PARTY_NOTICES, findThirdPartyNotice, type ThirdPartyNotice } from '../../shared/third-party-notices.js';

interface ParsedSection {
  title: string;
  rawText: string;
  links: Array<{ label: string; url: string }>;
  bullets: Record<string, string>;
}

function parseMarkdownSections(markdown: string): Map<string, ParsedSection> {
  const sections = new Map<string, ParsedSection>();
  const lines = markdown.split('\n');
  let currentTitle: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentTitle) {
      const rawText = currentLines.join('\n');
      const links: Array<{ label: string; url: string }> = [];
      const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
      let match: RegExpExecArray | null;
      while ((match = linkRegex.exec(rawText)) !== null) {
        links.push({ label: match[1], url: match[2] });
      }

      const bullets: Record<string, string> = {};
      for (const line of currentLines) {
        const bulletMatch = line.match(/^\s*-\s+\*\*([^*]+):\*\*\s*(.*)$/);
        if (bulletMatch) {
          bullets[bulletMatch[1].trim()] = bulletMatch[2].trim();
        }
      }

      sections.set(currentTitle, {
        title: currentTitle,
        rawText,
        links,
        bullets,
      });
    }
  };

  for (const line of lines) {
    if (line.startsWith('### ')) {
      flush();
      currentTitle = line.slice(4).trim();
      currentLines = [];
    } else if (line.startsWith('## ') && currentTitle) {
      flush();
      currentTitle = null;
      currentLines = [];
    } else if (currentTitle) {
      currentLines.push(line);
    }
  }
  flush();
  return sections;
}

function extractLinkFromMarkdown(text: string | undefined): { label: string; url: string } {
  if (!text) {
    throw new Error(`Expected text containing markdown link, received undefined`);
  }
  const match = text.match(/\[([^\]]+)\]\(([^)]+)\)/);
  if (!match) {
    throw new Error(`Could not find markdown link [label](url) in: "${text}"`);
  }
  return { label: match[1], url: match[2] };
}

function normalizeText(text: string): string {
  return text.replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

function validateSectionContract(section: ParsedSection, notice: ThirdPartyNotice) {
  expect(section).toBeDefined();

  // Validate all links in section are valid HTTPS URLs with non-empty hostnames
  for (const link of section.links) {
    const parsed = new URL(link.url);
    expect(parsed.protocol).toBe('https:');
    expect(parsed.hostname.length).toBeGreaterThan(0);
  }

  // 1. Project / Upstream link MUST come directly from the "Project" bullet
  const projectLink = extractLinkFromMarkdown(section.bullets['Project']);
  expect(projectLink.url).toBe(notice.upstreamUrl);

  // 2. License link MUST come directly from the "License" bullet
  const licenseLink = extractLinkFromMarkdown(section.bullets['License']);
  expect(licenseLink.url).toBe(notice.licenseUrl);
  expect(section.bullets['License']).toContain(notice.license);

  // 3. Source Mirror link (if required) MUST come directly from the "Source Mirror" bullet
  if (notice.sourceMirrorUrl) {
    const mirrorLink = extractLinkFromMarkdown(section.bullets['Source Mirror']);
    expect(mirrorLink.url).toBe(notice.sourceMirrorUrl);
  }

  // 4. Notice Attribution link (if required) MUST come directly from the "Notice Attribution" bullet
  if (notice.noticeUrl) {
    const noticeLink = extractLinkFromMarkdown(section.bullets['Notice Attribution']);
    expect(noticeLink.url).toBe(notice.noticeUrl);
  }

  // 5. Modified source disclosure line (if required) MUST match the specific disclosure bullet
  if (notice.modifiedFilesDisclosure) {
    const disclosureKey = Object.keys(section.bullets).find((k) => k.startsWith('Modified Source Disclosure'));
    expect(disclosureKey, `Missing Modified Source Disclosure bullet for ${notice.name}`).toBeDefined();
    const disclosureText = section.bullets[disclosureKey!];
    expect(normalizeText(disclosureText)).toBe(normalizeText(notice.modifiedFilesDisclosure));
  }

  // 6. Distribution compliance line (if required) MUST match the specific compliance bullet
  if (notice.distributionCompliance) {
    const complianceKey = Object.keys(section.bullets).find((k) => k.startsWith('Distribution Compliance'));
    expect(complianceKey, `Missing Distribution Compliance bullet for ${notice.name}`).toBeDefined();
    const complianceText = section.bullets[complianceKey!];
    expect(normalizeText(complianceText)).toBe(normalizeText(notice.distributionCompliance));
  }
}

describe('third-party-notices', () => {
  const rootDir = join(__dirname, '../..');
  const markdownPath = join(rootDir, 'THIRD_PARTY_NOTICES.md');
  const markdownContent = readFileSync(markdownPath, 'utf8');
  const parsedSections = parseMarkdownSections(markdownContent);

  it('contains all required integrated components in structured data', () => {
    const ids = THIRD_PARTY_NOTICES.map((n) => n.id);
    expect(ids).toEqual([
      'collabora-online',
      'officecli',
      'open-computer-use',
      'onlyoffice-docs',
    ]);
  });

  it('ensures all URLs in structured data are safe, non-empty https links', () => {
    for (const notice of THIRD_PARTY_NOTICES) {
      const u1 = new URL(notice.upstreamUrl);
      expect(u1.protocol).toBe('https:');
      expect(u1.hostname.length).toBeGreaterThan(0);

      const u2 = new URL(notice.licenseUrl);
      expect(u2.protocol).toBe('https:');
      expect(u2.hostname.length).toBeGreaterThan(0);

      if (notice.sourceMirrorUrl) {
        const u3 = new URL(notice.sourceMirrorUrl);
        expect(u3.protocol).toBe('https:');
        expect(u3.hostname.length).toBeGreaterThan(0);
      }
      if (notice.noticeUrl) {
        const u4 = new URL(notice.noticeUrl);
        expect(u4.protocol).toBe('https:');
        expect(u4.hostname.length).toBeGreaterThan(0);
      }
    }
  });

  it('strictly binds each section in THIRD_PARTY_NOTICES.md to shared/third-party-notices.ts', () => {
    for (const notice of THIRD_PARTY_NOTICES) {
      const section = parsedSections.get(notice.name);
      expect(section, `Missing section for ${notice.name}`).toBeDefined();
      validateSectionContract(section!, notice);
    }
  });

  it('explicitly binds Collabora Online MPL-2.0, branding-custom.css disclosure, and official source mirror in its own section', () => {
    const notice = findThirdPartyNotice('collabora-online')!;
    const section = parsedSections.get(notice.name)!;
    expect(section).toBeDefined();

    const licenseLink = extractLinkFromMarkdown(section.bullets['License']);
    expect(licenseLink.url).toBe('https://www.mozilla.org/en-US/MPL/2.0/');
    expect(section.bullets['License']).toContain('MPL-2.0');

    const mirrorLink = extractLinkFromMarkdown(section.bullets['Source Mirror']);
    expect(mirrorLink.url).toBe('https://github.com/CollaboraOnline/online.mirror');

    const disclosureKey = Object.keys(section.bullets).find((k) => k.startsWith('Modified Source Disclosure'))!;
    expect(section.bullets[disclosureKey]).toContain('deploy/collabora/branding-custom.css');
    expect(section.bullets[disclosureKey]).toContain('MPL-2.0');
    expect(normalizeText(section.bullets[disclosureKey])).toBe(normalizeText(notice.modifiedFilesDisclosure!));
  });

  it('explicitly binds OfficeCLI Apache-2.0, upstream NOTICE attribution, and distribution compliance in its own section', () => {
    const notice = findThirdPartyNotice('officecli')!;
    const section = parsedSections.get(notice.name)!;
    expect(section).toBeDefined();

    const licenseLink = extractLinkFromMarkdown(section.bullets['License']);
    expect(licenseLink.url).toBe('https://www.apache.org/licenses/LICENSE-2.0');
    expect(section.bullets['License']).toContain('Apache');

    const noticeLink = extractLinkFromMarkdown(section.bullets['Notice Attribution']);
    expect(noticeLink.url).toBe('https://raw.githubusercontent.com/iOfficeAI/OfficeCLI/main/NOTICE');

    const complianceKey = Object.keys(section.bullets).find((k) => k.startsWith('Distribution Compliance'))!;
    expect(normalizeText(section.bullets[complianceKey])).toBe(normalizeText(notice.distributionCompliance!));
  });

  it('explicitly binds Open Computer Use MIT license and author Leo / iFurySt attribution in its own section', () => {
    const notice = findThirdPartyNotice('open-computer-use')!;
    const section = parsedSections.get(notice.name)!;
    expect(section).toBeDefined();

    const licenseLink = extractLinkFromMarkdown(section.bullets['License']);
    expect(licenseLink.url).toBe('https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE');
    expect(section.bullets['License']).toContain('MIT License');

    expect(section.bullets['Author']).toContain('iFurySt');
    const authorLink = extractLinkFromMarkdown(section.bullets['Author']);
    expect(authorLink.url).toBe('https://github.com/iFurySt');
  });

  it('explicitly binds ONLYOFFICE Docs AGPL-3.0 with master LICENSE (not 404 .txt) and optional container note in its own section', () => {
    const notice = findThirdPartyNotice('onlyoffice-docs')!;
    const section = parsedSections.get(notice.name)!;
    expect(section).toBeDefined();

    expect(notice.licenseUrl).toBe('https://github.com/ONLYOFFICE/DocumentServer/blob/master/LICENSE');
    const licenseLink = extractLinkFromMarkdown(section.bullets['License']);
    expect(licenseLink.url).toBe('https://github.com/ONLYOFFICE/DocumentServer/blob/master/LICENSE');
    expect(section.rawText).not.toContain('LICENSE.txt');
    expect(section.bullets['License']).toContain('AGPL');
    expect(section.bullets['Usage']).toContain('optional on-premises');
  });

  it('findThirdPartyNotice returns undefined for unknown component ID', () => {
    expect(findThirdPartyNotice('unknown-id')).toBeUndefined();
  });

  it('counterexample: section validator fails when License link is swapped with another URL in the section', () => {
    const officeNotice = findThirdPartyNotice('officecli')!;
    const swappedMarkdown = `
### iOfficeAI/OfficeCLI
- **Project:** [iOfficeAI/OfficeCLI](https://github.com/iOfficeAI/OfficeCLI)
- **License:** [Apache License 2.0](https://www.gnu.org/licenses/gpl-3.0.html)
- **Notice Attribution:** [NOTICE](https://www.apache.org/licenses/LICENSE-2.0)
- **Usage:** Server-side CLI tool.
- **Distribution Compliance (Apache-2.0 §4):** When distributed or bundled as a server-side CLI tool, distributions must include a copy of the Apache-2.0 license and the upstream NOTICE file per Apache License 2.0 Section 4.
`;
    const swappedSections = parseMarkdownSections(swappedMarkdown);
    const section = swappedSections.get(officeNotice.name)!;
    expect(() => validateSectionContract(section, officeNotice)).toThrow();
  });

  it('counterexample: section validator fails when section contains insecure HTTP URL', () => {
    const ocuNotice = findThirdPartyNotice('open-computer-use')!;
    const httpMarkdown = `
### Open Computer Use
- **Project:** [Open Computer Use](http://github.com/iFurySt/open-codex-computer-use)
- **Author:** Leo ([iFurySt](https://github.com/iFurySt))
- **License:** [MIT License (MIT)](https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE)
- **Usage:** Integrated into the cross-platform desktop-app Computer Use path.
`;
    const httpSections = parseMarkdownSections(httpMarkdown);
    const section = httpSections.get(ocuNotice.name)!;
    expect(() => validateSectionContract(section, ocuNotice)).toThrow();
  });

  it('counterexample: section validator fails when modified source disclosure text is altered', () => {
    const colNotice = findThirdPartyNotice('collabora-online')!;
    const badDisclosureMarkdown = `
### Collabora Online (CODE)
- **Project:** [Collabora Online](https://github.com/CollaboraOnline/online)
- **Source Mirror:** [Collabora Online Source Mirror](https://github.com/CollaboraOnline/online.mirror)
- **License:** [Mozilla Public License 2.0 (MPL-2.0)](https://www.mozilla.org/en-US/MPL/2.0/)
- **Usage:** Integrated for online collaborative document viewing and editing.
- **Modified Source Disclosure (MPL-2.0 §3):** No modified files are disclosed.
`;
    const badDisclosureSections = parseMarkdownSections(badDisclosureMarkdown);
    const section = badDisclosureSections.get(colNotice.name)!;
    expect(() => validateSectionContract(section, colNotice)).toThrow();
  });
});
