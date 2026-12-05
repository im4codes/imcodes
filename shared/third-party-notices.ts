/**
 * Structured registry of third-party open-source components integrated into IM.codes.
 *
 * This serves as a single source of truth for third-party notices, license compliance,
 * and drift verification against THIRD_PARTY_NOTICES.md.
 */

export interface ThirdPartyNotice {
  readonly id: string;
  readonly name: string;
  readonly license: string;
  readonly upstreamUrl: string;
  readonly licenseUrl: string;
  readonly usage: string;
  readonly sourceMirrorUrl?: string;
  readonly noticeUrl?: string;
  readonly modifiedFilesDisclosure?: string;
  readonly distributionCompliance?: string;
  readonly optional?: boolean;
}

export const THIRD_PARTY_NOTICES: ReadonlyArray<ThirdPartyNotice> = Object.freeze([
  {
    id: 'collabora-online',
    name: 'Collabora Online (CODE)',
    license: 'MPL-2.0',
    upstreamUrl: 'https://github.com/CollaboraOnline/online',
    sourceMirrorUrl: 'https://github.com/CollaboraOnline/online.mirror',
    licenseUrl: 'https://www.mozilla.org/en-US/MPL/2.0/',
    usage: 'Integrated for online collaborative document viewing and editing (Collabora Online / CODE container service).',
    modifiedFilesDisclosure: 'When custom branding or UI override files (such as deploy/collabora/branding-custom.css and deploy/collabora/branding-custom.js) are distributed with deployments, such modifications are made available under MPL-2.0 in the IM.codes repository per MPL-2.0 Section 3.',
  },
  {
    id: 'officecli',
    name: 'iOfficeAI/OfficeCLI',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/iOfficeAI/OfficeCLI',
    noticeUrl: 'https://raw.githubusercontent.com/iOfficeAI/OfficeCLI/main/NOTICE',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    usage: 'Server-side CLI tool for unified OOXML document conversion, editing, and programmatic batch processing.',
    distributionCompliance: 'When distributed or bundled as a server-side CLI tool, distributions must include a copy of the Apache-2.0 license and the upstream NOTICE file per Apache License 2.0 Section 4.',
  },
  {
    id: 'open-computer-use',
    name: 'Open Computer Use',
    license: 'MIT',
    upstreamUrl: 'https://github.com/iFurySt/open-codex-computer-use',
    licenseUrl: 'https://github.com/iFurySt/open-codex-computer-use/blob/main/LICENSE',
    usage: 'Integrated into the cross-platform desktop-app Computer Use path (open-computer-use package and bundled helper). Author: Leo (iFurySt).',
  },
  {
    id: 'onlyoffice-docs',
    name: 'ONLYOFFICE Docs (Optional On-Premises Integration)',
    license: 'AGPL-3.0 / Commercial',
    upstreamUrl: 'https://github.com/ONLYOFFICE/DocumentServer',
    licenseUrl: 'https://github.com/ONLYOFFICE/DocumentServer/blob/master/LICENSE',
    usage: 'Supported as an optional on-premises / self-hosted document server integration. ONLYOFFICE is not bundled into IM.codes distribution binaries.',
    optional: true,
  },
]);

export function findThirdPartyNotice(id: string): ThirdPartyNotice | undefined {
  return THIRD_PARTY_NOTICES.find((notice) => notice.id === id);
}
