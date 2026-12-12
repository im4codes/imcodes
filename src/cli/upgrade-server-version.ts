import {
  normalizeDaemonUpgradeTargetVersion,
  SERVER_HEALTH_PATH,
  type ServerHealthResponse,
} from '../../shared/daemon-upgrade.js';
import { compareImcodesVersions, parseImcodesVersion } from '../../shared/imcodes-version.js';

const UPGRADE_VERSION_TIMEOUT_MS = 5_000;
const EXPLICIT_UPGRADE_HINT = 'Specify a version or channel explicitly with imcodes upgrade <version> or imcodes upgrade --channel latest|dev.';

function publishedPackageVersion(value: unknown): string | null {
  try {
    const version = normalizeDaemonUpgradeTargetVersion(value);
    const parts = parseImcodesVersion(version);
    if (!parts) return null;
    const numbers = [parts.major, parts.minor, parts.patch];
    const [core, prerelease] = version.split('-', 2);
    if (!numbers.every(Number.isSafeInteger) || core !== numbers.join('.') || core === '0.0.0') return null;
    if (prerelease?.split('.').some((part) =>
      /^\d+$/.test(part) && (!Number.isSafeInteger(Number(part)) || part !== String(Number(part))),
    )) return null;
    return version;
  } catch {
    return null;
  }
}

export async function resolveBoundServerUpgradeVersion(workerUrl: string, currentVersion: string): Promise<string> {
  let health: Partial<ServerHealthResponse> | null;
  try {
    const url = new URL(workerUrl);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
      throw new Error('invalid_server_url');
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${SERVER_HEALTH_PATH}`;
    url.search = '';
    url.hash = '';
    const response = await fetch(url, {
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(UPGRADE_VERSION_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('server_health_unavailable');
    health = await response.json() as Partial<ServerHealthResponse> | null;
  } catch {
    throw new Error(`Could not read the bound server's release version. Check that the server is reachable. ${EXPLICIT_UPGRADE_HINT}`);
  }

  const targetVersion = health?.ok === true ? publishedPackageVersion(health.appVersion) : null;
  if (!targetVersion) {
    throw new Error(`The bound server did not advertise a usable release version. ${EXPLICIT_UPGRADE_HINT}`);
  }
  const order = compareImcodesVersions(targetVersion, currentVersion);
  if (order !== null && order < 0) {
    throw new Error(`The bound server's version ${targetVersion} is older than the installed version ${currentVersion}. ${EXPLICIT_UPGRADE_HINT}`);
  }
  return targetVersion;
}
