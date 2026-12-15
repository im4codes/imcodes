import config from './browser-cdp-config.json' with { type: 'json' };

export interface TrustedMacosBrowserSpec {
  readonly path: string;
  readonly bundleId: string;
  readonly teamId: string | null;
}

export interface BrowserUserAgentBrandVersion {
  readonly brand: string;
  readonly version: string;
}

export interface BrowserUserAgentMetadata {
  readonly brands: readonly BrowserUserAgentBrandVersion[];
  readonly fullVersionList: readonly BrowserUserAgentBrandVersion[];
  readonly platform: string;
  readonly platformVersion: string;
  readonly architecture: string;
  readonly model: string;
  readonly mobile: boolean;
  readonly bitness: string;
  readonly wow64: boolean;
}

export const TRUSTED_MACOS_BROWSERS: readonly TrustedMacosBrowserSpec[] = Object.freeze(
  config.trustedMacosBrowsers.map((entry) => Object.freeze({ ...entry })),
);

export function findTrustedMacosBrowserSpec(binaryPath: string): TrustedMacosBrowserSpec | null {
  if (!binaryPath || binaryPath.includes('\0') || !binaryPath.startsWith('/')) {
    return null;
  }
  const parts = binaryPath.split('/');
  if (parts.some((seg) => seg === '.' || seg === '..')) {
    return null;
  }
  return TRUSTED_MACOS_BROWSERS.find((spec) => spec.path === binaryPath) ?? null;
}

function extractTokenVersion(userAgent: string, prefix: string): string | null {
  const idx = userAgent.indexOf(prefix);
  if (idx < 0) return null;
  const rest = userAgent.slice(idx + prefix.length);
  const match = /^(\d+(?:\.\d+)*)/.exec(rest);
  return match ? match[1]! : null;
}

export function buildBrowserUserAgentMetadata(
  userAgent: string,
  arch: string = process.arch,
): BrowserUserAgentMetadata | undefined {
  const chromeFull = extractTokenVersion(userAgent, 'Chrome/');
  const edgeFull = extractTokenVersion(userAgent, 'Edg/');
  if (!chromeFull && !edgeFull) {
    return undefined;
  }
  const primaryFull = edgeFull ?? chromeFull ?? '131.0.0.0';
  const chromeFullResolved = chromeFull ?? primaryFull;
  const primaryMajor = primaryFull.split('.')[0] || '131';
  const chromeMajor = chromeFullResolved.split('.')[0] || primaryMajor;
  const primaryBrand = edgeFull ? 'Microsoft Edge' : 'Google Chrome';

  const brands: BrowserUserAgentBrandVersion[] = [
    { brand: 'Chromium', version: chromeMajor },
    { brand: primaryBrand, version: primaryMajor },
    { brand: 'Not_A Brand', version: '24' },
  ];
  const fullVersionList: BrowserUserAgentBrandVersion[] = [
    { brand: 'Chromium', version: chromeFullResolved },
    { brand: primaryBrand, version: primaryFull },
    { brand: 'Not_A Brand', version: '24.0.0.0' },
  ];

  const isAndroid = userAgent.includes('Android');
  const isWindows = userAgent.includes('Windows');
  const isMac = userAgent.includes('Macintosh') || userAgent.includes('Mac OS X');
  let platform = 'Linux';
  let platformVersion = '';
  if (isAndroid) {
    platform = 'Android';
    platformVersion = '14.0.0';
  } else if (isWindows) {
    platform = 'Windows';
    platformVersion = '10.0.0';
  } else if (isMac) {
    platform = 'macOS';
    platformVersion = '15.0.0';
  }

  let architecture = 'x86';
  if (isWindows) {
    architecture = /arm|aarch64/i.test(userAgent) ? 'arm' : 'x86';
  } else if (arch === 'arm64' || arch === 'arm' || isAndroid) {
    architecture = 'arm';
  }

  return {
    brands,
    fullVersionList,
    platform,
    platformVersion,
    architecture,
    model: '',
    mobile: isAndroid && userAgent.includes('Mobile'),
    bitness: '64',
    wow64: false,
  };
}
