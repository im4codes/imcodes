import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const IOS_ROOT = join(ROOT, 'web', 'ios', 'App');
const ANDROID_RES = join(ROOT, 'web', 'android', 'app', 'src', 'main', 'res');

function readStrings(relPath: string): string {
  return readFileSync(join(IOS_ROOT, relPath), 'utf8');
}

function expectStringsValue(content: string, key: string, expected: string): void {
  const escapedKey = key.replace('.', '\\.');
  const escapedValue = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  expect(content).toMatch(new RegExp(`"${escapedKey}"\\s*=\\s*"${escapedValue}"\\s*;`));
}

function extractPbxObjectBlock(pbxproj: string, objectId: string): string {
  const escapedId = objectId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRegex = new RegExp(`^\\s*${escapedId}(?:\\s+/\\*[^*]*\\*/)?\\s*=\\s*\\{`, 'm');
  const match = headerRegex.exec(pbxproj);
  if (!match) {
    throw new Error(`Missing PBX object block for ${objectId}`);
  }
  const openBraceIndex = match.index + match[0].length - 1;
  let depth = 0;
  let inQuotes = false;
  for (let i = openBraceIndex; i < pbxproj.length; i++) {
    const ch = pbxproj[i];
    if (ch === '"' && pbxproj[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return pbxproj.slice(openBraceIndex + 1, i);
      }
    }
  }
  throw new Error(`Unclosed PBX object block for ${objectId}`);
}

function extractPbxListEntries(pbxproj: string, objectId: string, field: 'children' | 'files' | 'buildPhases' | 'knownRegions'): string[] {
  const block = extractPbxObjectBlock(pbxproj, objectId);
  const listMatch = block.match(new RegExp(`${field}\\s*=\\s*\\(([^)]*)\\)\\s*;`));
  if (!listMatch) {
    throw new Error(`Missing ${field} list in PBX object ${objectId}`);
  }
  return listMatch[1]
    .split(',')
    .map((entry) => entry.replace(/\/\*[\s\S]*?\*\//g, '').trim())
    .filter(Boolean);
}

function assertTargetInfoPlistRegistration(
  pbxproj: string,
  spec: {
    name: string;
    targetId: string;
    groupId: string;
    resourcesPhaseId: string;
    buildFileId: string;
    variantGroupId: string;
    localeFileIds: Record<'en' | 'zh-Hans' | 'zh-Hant', string>;
  },
): void {
  const targetPhases = extractPbxListEntries(pbxproj, spec.targetId, 'buildPhases');
  expect(targetPhases, `${spec.name} buildPhases`).toContain(spec.resourcesPhaseId);

  const buildFileBlock = extractPbxObjectBlock(pbxproj, spec.buildFileId);
  expect(buildFileBlock, `${spec.name} PBXBuildFile`).toContain(`fileRef = ${spec.variantGroupId}`);

  const phaseFiles = extractPbxListEntries(pbxproj, spec.resourcesPhaseId, 'files');
  expect(phaseFiles, `${spec.name} Resources files`).toContain(spec.buildFileId);

  const groupChildren = extractPbxListEntries(pbxproj, spec.groupId, 'children');
  expect(groupChildren, `${spec.name} group children`).toContain(spec.variantGroupId);

  const variantChildren = extractPbxListEntries(pbxproj, spec.variantGroupId, 'children');
  for (const [locale, fileId] of Object.entries(spec.localeFileIds)) {
    expect(variantChildren, `${spec.name} ${locale} child`).toContain(fileId);
    const fileRefBlock = extractPbxObjectBlock(pbxproj, fileId);
    expect(fileRefBlock, `${spec.name} ${locale} path`).toContain(`${locale}.lproj/InfoPlist.strings`);
  }
}

const APP_PBXP_SPEC = {
  name: 'App',
  targetId: '504EC3031FED79650016851F',
  groupId: '504EC3061FED79650016851F',
  resourcesPhaseId: '504EC3021FED79650016851F',
  buildFileId: 'AA1000011FED79650016851F',
  variantGroupId: 'AA1000021FED79650016851F',
  localeFileIds: {
    en: 'AA1000031FED79650016851F',
    'zh-Hans': 'AA1000041FED79650016851F',
    'zh-Hant': 'AA1000051FED79650016851F',
  },
} as const;

const WATCH_PBXP_SPEC = {
  name: 'IMCodesWatch',
  targetId: '9EED33CD56F3F6AC319607B7',
  groupId: '4F31F91F2AB8A2B7E5F9E5A0',
  resourcesPhaseId: 'B32F23BDD1FC2E4ECA3A6E3A',
  buildFileId: 'AB1000011FED79650016851F',
  variantGroupId: 'AB1000021FED79650016851F',
  localeFileIds: {
    en: 'AB1000031FED79650016851F',
    'zh-Hans': 'AB1000041FED79650016851F',
    'zh-Hant': 'AB1000051FED79650016851F',
  },
} as const;

describe('iOS and Android bilingual brand-preserving app display names', () => {
  const appAndWatchLocales = [
    { locale: 'en', name: 'IM.codes' },
    { locale: 'zh-Hans', name: 'IM.codes爱码' },
    { locale: 'zh-Hant', name: 'IM.codes愛碼' },
  ];

  it.each(appAndWatchLocales)(
    'configures iOS App and IMCodesWatch %s InfoPlist.strings with %s while preserving Info.plist fallback',
    ({ locale, name }) => {
      for (const targetDir of ['App', 'IMCodesWatch']) {
        const content = readStrings(`${targetDir}/${locale}.lproj/InfoPlist.strings`);
        expectStringsValue(content, 'CFBundleDisplayName', name);
        expectStringsValue(content, 'CFBundleName', name);
      }
    },
  );

  it('keeps IM.codes as CFBundleDisplayName fallback in App and IMCodesWatch Info.plist', () => {
    for (const targetDir of ['App', 'IMCodesWatch']) {
      const plist = readStrings(`${targetDir}/Info.plist`);
      expect(plist).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>IM\.codes<\/string>/);
    }
  });

  it('configures ShareExtension and ShareActionExtension localized display names across all 7 locales', () => {
    const shareExpected: Record<string, string> = {
      en: 'IM.codes',
      'zh-Hans': 'IM.codes爱码',
      'zh-Hant': 'IM.codes愛碼',
      ja: 'IM.codes',
      ko: 'IM.codes',
      es: 'IM.codes',
      ru: 'IM.codes',
    };
    const actionExpected: Record<string, string> = {
      en: 'Send to IM.codes',
      'zh-Hans': '发送到 IM.codes爱码',
      'zh-Hant': '傳送到 IM.codes愛碼',
      ja: 'IM.codes に送信',
      ko: 'IM.codes로 보내기',
      es: 'Enviar a IM.codes',
      ru: 'Отправить в IM.codes',
    };

    for (const [locale, expected] of Object.entries(shareExpected)) {
      const content = readStrings(`ShareExtension/${locale}.lproj/InfoPlist.strings`);
      expectStringsValue(content, 'CFBundleDisplayName', expected);
    }
    for (const [locale, expected] of Object.entries(actionExpected)) {
      const content = readStrings(`ShareActionExtension/${locale}.lproj/InfoPlist.strings`);
      expectStringsValue(content, 'CFBundleDisplayName', expected);
    }
  });

  it('registers App and IMCodesWatch InfoPlist.strings variant groups strictly within each target group and resources phase', () => {
    const pbxproj = readStrings('App.xcodeproj/project.pbxproj');

    const declaredIds = [...pbxproj.matchAll(/^\s*([A-F0-9]{24})\s+\/\*.*?\*\/\s*=\s*\{/gm)].map((m) => m[1]);
    expect(declaredIds.length).toBeGreaterThan(20);
    expect(new Set(declaredIds).size).toBe(declaredIds.length);

    const knownRegions = extractPbxListEntries(pbxproj, '504EC2FC1FED79650016851F', 'knownRegions');
    for (const region of ['en', 'Base', '"zh-Hans"', '"zh-Hant"']) {
      expect(knownRegions).toContain(region);
    }

    assertTargetInfoPlistRegistration(pbxproj, APP_PBXP_SPEC);
    assertTargetInfoPlistRegistration(pbxproj, WATCH_PBXP_SPEC);

    // Ensure App and IMCodesWatch resources/groups are not swapped or cross-registered
    expect(extractPbxListEntries(pbxproj, APP_PBXP_SPEC.resourcesPhaseId, 'files')).not.toContain(WATCH_PBXP_SPEC.buildFileId);
    expect(extractPbxListEntries(pbxproj, WATCH_PBXP_SPEC.resourcesPhaseId, 'files')).not.toContain(APP_PBXP_SPEC.buildFileId);
    expect(extractPbxListEntries(pbxproj, APP_PBXP_SPEC.groupId, 'children')).not.toContain(WATCH_PBXP_SPEC.variantGroupId);
    expect(extractPbxListEntries(pbxproj, WATCH_PBXP_SPEC.groupId, 'children')).not.toContain(APP_PBXP_SPEC.variantGroupId);

    // Existing extension references remain intact
    for (const preserved of ['ShareExtension.appex', 'ShareActionExtension.appex', 'BackgroundAssetsExtension.appex']) {
      expect(pbxproj).toContain(preserved);
    }
  });

  it('rejects cross-target resource or group misassignment in project.pbxproj', () => {
    const pbxproj = readStrings('App.xcodeproj/project.pbxproj');

    const appResourceLine = '\t\t\t\tAA1000011FED79650016851F /* InfoPlist.strings in Resources */,\n';
    expect(pbxproj).toContain(appResourceLine);
    const movedAppResourceToWatch = pbxproj
      .replace(appResourceLine, '')
      .replace(
        '\t\t\t\t0FB8C34DBCAEE93E6B7FFACD /* Assets.xcassets in Resources */,\n',
        `\t\t\t\t0FB8C34DBCAEE93E6B7FFACD /* Assets.xcassets in Resources */,\n${appResourceLine}`,
      );
    expect(() => assertTargetInfoPlistRegistration(movedAppResourceToWatch, APP_PBXP_SPEC)).toThrow();

    const appGroupLine = '\t\t\t\tAA1000021FED79650016851F /* InfoPlist.strings */,\n';
    expect(pbxproj).toContain(appGroupLine);
    const movedAppGroupToWatch = pbxproj
      .replace(appGroupLine, '')
      .replace(
        '\t\t\t\tF3FE2DC6CAB79EBA96FA243D /* Assets.xcassets */,\n',
        `\t\t\t\tF3FE2DC6CAB79EBA96FA243D /* Assets.xcassets */,\n${appGroupLine}`,
      );
    expect(() => assertTargetInfoPlistRegistration(movedAppGroupToWatch, APP_PBXP_SPEC)).toThrow();
  });

  it('configures Android default and Chinese locale strings.xml without overriding package_name or custom_url_scheme', () => {
    const defaultXml = readFileSync(join(ANDROID_RES, 'values', 'strings.xml'), 'utf8');
    expect(defaultXml).toContain('<string name="app_name">IM.codes</string>');
    expect(defaultXml).toContain('<string name="title_activity_main">IM.codes</string>');
    expect(defaultXml).toContain('<string name="bg_push_notification_title">IM.codes</string>');
    expect(defaultXml).toContain('<string name="package_name">com.im.codes</string>');
    expect(defaultXml).toContain('<string name="custom_url_scheme">com.im.codes</string>');

    const androidLocales = [
      { dir: 'values-zh-rCN', name: 'IM.codes爱码' },
      { dir: 'values-zh-rTW', name: 'IM.codes愛碼' },
      { dir: 'values-zh-rHK', name: 'IM.codes愛碼' },
    ];
    for (const { dir, name } of androidLocales) {
      const xml = readFileSync(join(ANDROID_RES, dir, 'strings.xml'), 'utf8');
      expect(xml).toContain(`<string name="app_name">${name}</string>`);
      expect(xml).toContain(`<string name="title_activity_main">${name}</string>`);
      expect(xml).toContain(`<string name="bg_push_notification_title">${name}</string>`);
      expect(xml).not.toContain('package_name');
      expect(xml).not.toContain('custom_url_scheme');
    }
  });
});
