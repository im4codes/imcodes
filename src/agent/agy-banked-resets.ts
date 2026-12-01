/**
 * Antigravity (AGY) Banked Quota Resets ("重置卡").
 *
 * Listing falls back to `agy --output-format json --print /usage` when opted out;
 * querying Cloud Code directly or claiming a reset reads the local AGY OAuth token
 * (stored by `zalando/go-keyring` under service `"gemini"`, account `"antigravity"`,
 * plus appDataDir file fallback) into memory ONLY when the user has explicitly
 * authorized Keychain/credential access (`optedIn === true`). Raw tokens never
 * appear in logs, error strings, or WS payloads.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileOffMain } from '../util/exec-helper.js';
import logger from '../util/logger.js';
import {
  AGY_BANKED_RESETS_ERROR,
  countAvailableAgyBankedResets,
  normalizeAgyBankedResets,
  normalizeAgyClaimOutcome,
  type AgyBankedReset,
  type AgyBankedResetsList,
  type AgyClaimOutcome,
} from '../../shared/agy-banked-resets.js';
import { parseAgyBankedResetsFromPayload } from '../../shared/agy-usage.js';
import {
  fetchAgyUsageQuota,
  peekAgyUsageQuotaCached,
  refreshAgyQuotaMetadata,
  type AgyUsageQuota,
} from './agy-usage-quota.js';

const KEYRING_SERVICE = 'gemini';
const KEYRING_ACCOUNT = 'antigravity';
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const KEYRING_TIMEOUT_MS = 3_000;
const WIN_KEYRING_TIMEOUT_MS = 4_000;
const HTTP_TIMEOUT_MS = 10_000;

export const AGY_RETRIEVE_QUOTA_SUMMARY_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
export const AGY_CLAIM_BANKED_RESET_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:claimBankedQuotaReset';

const CREDENTIAL_FALLBACK_FILES = [
  'oauth_creds.json',
  'antigravity_cli_creds.json',
  'credentials.json',
  'creds.json',
] as const;

export type ListAgyBankedResetsResult =
  | { ok: true; list: AgyBankedResetsList }
  | { ok: false; error: string };

export type ClaimAgyBankedResetResult =
  | { ok: true; outcome: AgyClaimOutcome }
  | { ok: false; error: string };

export interface AgyParsedToken {
  accessToken: string;
  expired: boolean;
}

export interface AgyBankedResetsDeps {
  platform?: NodeJS.Platform;
  execFile?: (
    file: string,
    args: string[],
    options: { timeout?: number; windowsHide?: boolean; maxBuffer?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  readTextFile?: (path: string) => Promise<string>;
  fetchFn?: typeof fetch;
  probeUsage?: (forceRefresh: boolean) => Promise<AgyUsageQuota | null>;
  refreshQuota?: () => Promise<unknown>;
  peekCachedUsage?: () => AgyUsageQuota | null;
  appDataDir?: string;
  env?: NodeJS.ProcessEnv;
}

let optedIn = false;
let optInEpoch = 0;
let cachedProjectId: string | null = null;
let inflightList: Promise<ListAgyBankedResetsResult> | null = null;

export function setAgyBankedResetsOptIn(enabled: boolean): void {
  const next = enabled === true;
  if (optedIn === next) return;
  optedIn = next;
  optInEpoch += 1;
  inflightList = null;
  if (!next) {
    cachedProjectId = null;
  }
}

export function isAgyBankedResetsOptedIn(): boolean {
  return optedIn;
}

/** Test seam to reset in-memory opt-in, epoch, project cache, and in-flight state. */
export function __resetAgyBankedResetsState(): void {
  optedIn = false;
  optInEpoch += 1;
  cachedProjectId = null;
  inflightList = null;
}

function sanitizeErrorText(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? 'unknown');
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/giu, 'Bearer [REDACTED]')
    .replace(/go-keyring-base64:[A-Za-z0-9+/=]+/giu, 'go-keyring-base64:[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._\-]+/gu, '[REDACTED_OAUTH]');
}

function resolveAgyAppDataDir(deps?: AgyBankedResetsDeps): string {
  if (deps?.appDataDir) return deps.appDataDir;
  const env = deps?.env ?? process.env;
  const explicit = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (explicit) return explicit;
  return join(homedir(), '.gemini', 'antigravity-cli');
}

function parseExpiryMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return undefined;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const n = Number(trimmed);
      if (n <= 0) return undefined;
      return n < 1e12 ? n * 1000 : n;
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

/**
 * Decode a credential payload stored by `zalando/go-keyring` (optionally prefixed
 * with `go-keyring-base64:`) or JSON token file into an access token + expiry flag.
 */
export function parseAgyCredentialBlob(rawBlob: string): AgyParsedToken | null {
  if (typeof rawBlob !== 'string') return null;
  let decoded = rawBlob.trim();
  if (!decoded) return null;

  if (decoded.startsWith(GO_KEYRING_B64_PREFIX)) {
    const b64 = decoded.slice(GO_KEYRING_B64_PREFIX.length).trim();
    if (!b64) return null;
    try {
      decoded = Buffer.from(b64, 'base64').toString('utf8').replace(/\0+$/gu, '').trim();
    } catch {
      return null;
    }
    if (!decoded) return null;
  }

  if (decoded.startsWith('{')) {
    try {
      const parsed = JSON.parse(decoded) as Record<string, unknown>;
      const candidates = [
        parsed,
        parsed.token as Record<string, unknown> | undefined,
        parsed.oauth as Record<string, unknown> | undefined,
        parsed.creds as Record<string, unknown> | undefined,
        parsed.credentials as Record<string, unknown> | undefined,
      ];
      for (const obj of candidates) {
        if (!obj || typeof obj !== 'object') continue;
        const rawTok = obj.access_token ?? obj.accessToken;
        if (typeof rawTok === 'string' && rawTok.trim()) {
          const expiryMs = parseExpiryMs(obj.expiry ?? obj.expires_at ?? obj.expiresAt ?? obj.expiry_date);
          const expired = expiryMs !== undefined && Date.now() >= expiryMs - 15_000;
          return { accessToken: rawTok.trim(), expired };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  if (!/\s/u.test(decoded) && decoded.length >= 16) {
    return { accessToken: decoded, expired: false };
  }
  return null;
}

function buildWindowsCredReadEncodedCommand(): string {
  const psScript = [
    "$targets = @('gemini:antigravity', 'go-keyring:gemini:antigravity', 'gemini/antigravity', 'gemini')",
    "$code = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class ImCredReader {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  private struct CREDENTIAL {',
    '    public UInt32 Flags;',
    '    public UInt32 Type;',
    '    public IntPtr TargetName;',
    '    public IntPtr Comment;',
    '    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
    '    public UInt32 CredentialBlobSize;',
    '    public IntPtr CredentialBlob;',
    '    public UInt32 Persist;',
    '    public UInt32 AttributeCount;',
    '    public IntPtr Attributes;',
    '    public IntPtr TargetAlias;',
    '    public IntPtr UserName;',
    '  }',
    '  [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  private static extern bool CredRead(string target, UInt32 type, UInt32 reservedFlag, out IntPtr credentialPtr);',
    '  [DllImport("Advapi32.dll", SetLastError = true)]',
    '  private static extern bool CredFree(IntPtr cred);',
    '  public static string ReadGeneric(string target) {',
    '    IntPtr ptr;',
    '    if (!CredRead(target, 1, 0, out ptr)) return null;',
    '    try {',
    '      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));',
    '      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return null;',
    '      byte[] bytes = new byte[cred.CredentialBlobSize];',
    '      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);',
    '      bool hasNull = Array.IndexOf(bytes, (byte)0) >= 0;',
    '      return hasNull ? System.Text.Encoding.Unicode.GetString(bytes).TrimEnd(\'\\0\') : System.Text.Encoding.UTF8.GetString(bytes);',
    '    } finally {',
    '      CredFree(ptr);',
    '    }',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $code -Language CSharp | Out-Null',
    'foreach ($t in $targets) {',
    '  $v = [ImCredReader]::ReadGeneric($t)',
    '  if (-not [string]::IsNullOrWhiteSpace($v)) { Write-Output $v; break }',
    '}',
  ].join('\n');
  return Buffer.from(psScript, 'utf16le').toString('base64');
}

async function readOsKeyringBlob(
  platform: NodeJS.Platform,
  execFn: NonNullable<AgyBankedResetsDeps['execFile']>,
): Promise<string | undefined> {
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFn(
        'security',
        ['find-generic-password', '-s', KEYRING_SERVICE, '-a', KEYRING_ACCOUNT, '-w'],
        { timeout: KEYRING_TIMEOUT_MS, maxBuffer: 256 * 1024 },
      );
      return stdout.trim() || undefined;
    }
    if (platform === 'linux') {
      const { stdout } = await execFn(
        'secret-tool',
        ['lookup', 'service', KEYRING_SERVICE, 'account', KEYRING_ACCOUNT],
        { timeout: KEYRING_TIMEOUT_MS, maxBuffer: 256 * 1024 },
      );
      return stdout.trim() || undefined;
    }
    if (platform === 'win32') {
      const { stdout } = await execFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', buildWindowsCredReadEncodedCommand()],
        { timeout: WIN_KEYRING_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
      );
      return stdout.trim() || undefined;
    }
  } catch {
    // Locked keyring / tool absent / timed out — handled via file fallback or error return.
  }
  return undefined;
}

/**
 * Read the local AGY OAuth access token from OS Keychain / Secret Service /
 * Credential Manager or appDataDir fallback files. Strictly gated behind
 * `optedIn === true`: returns `undefined` with zero reads otherwise.
 */
export async function readAgyAccessToken(deps?: AgyBankedResetsDeps): Promise<AgyParsedToken | undefined> {
  if (!optedIn) return undefined;

  const platform = deps?.platform ?? process.platform;
  const execFn = deps?.execFile ?? (async (file, args, opts) => {
    const res = await execFileOffMain(file, args, opts);
    return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  });
  const readTextFile = deps?.readTextFile ?? ((p: string) => readFile(p, 'utf8'));

  const keyringBlob = await readOsKeyringBlob(platform, execFn);
  if (!optedIn) return undefined;
  if (keyringBlob) {
    const parsed = parseAgyCredentialBlob(keyringBlob);
    if (parsed) return parsed;
  }

  const appDataDir = resolveAgyAppDataDir(deps);
  for (const filename of CREDENTIAL_FALLBACK_FILES) {
    if (!optedIn) return undefined;
    try {
      const raw = await readTextFile(join(appDataDir, filename));
      const parsed = parseAgyCredentialBlob(raw);
      if (parsed) return parsed;
    } catch {
      // Missing or unreadable fallback file — try next candidate.
    }
  }

  return undefined;
}

async function readAgyProjectId(deps?: AgyBankedResetsDeps): Promise<string | undefined> {
  if (!optedIn) return undefined;
  const env = deps?.env ?? process.env;
  const fromEnv = env.ANTIGRAVITY_PROJECT_ID?.trim() || env.GEMINI_DEFAULT_PROJECT?.trim();
  if (fromEnv) {
    cachedProjectId = fromEnv;
    return fromEnv;
  }
  if (!deps && cachedProjectId) return cachedProjectId;

  const readTextFile = deps?.readTextFile ?? ((p: string) => readFile(p, 'utf8'));
  const appDataDir = resolveAgyAppDataDir(deps);
  try {
    const raw = (await readTextFile(join(appDataDir, 'cache', 'default_project_id.txt'))).trim();
    if (raw) {
      if (!deps) cachedProjectId = raw;
      return raw;
    }
  } catch {
    // Project ID file optional/not cached yet.
  }
  return undefined;
}

function defaultProbeUsage(forceRefresh: boolean): Promise<AgyUsageQuota | null> {
  return fetchAgyUsageQuota({ forceRefresh });
}

async function ensureUsableToken(deps?: AgyBankedResetsDeps): Promise<string | undefined> {
  const first = await readAgyAccessToken(deps);
  if (first && !first.expired) return first.accessToken;
  if (!optedIn) return undefined;

  const probeUsage = deps?.probeUsage ?? defaultProbeUsage;
  await probeUsage(true).catch(() => null);
  if (!optedIn) return undefined;

  const afterProbe = await readAgyAccessToken(deps);
  if (afterProbe && !afterProbe.expired) return afterProbe.accessToken;
  // Accept non-empty token even if expiry metadata lagged slightly; 401 still retries.
  return afterProbe?.accessToken ?? first?.accessToken;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name ?? '';
  const msg = (err as { message?: string }).message ?? '';
  return name === 'TimeoutError' || name === 'AbortError' || /\btimed?\s*out\b/i.test(msg);
}

async function listAgyBankedResetsImpl(deps?: AgyBankedResetsDeps): Promise<ListAgyBankedResetsResult> {
  const startEpoch = optInEpoch;

  if (!optedIn) {
    const peek = deps?.peekCachedUsage ?? peekAgyUsageQuotaCached;
    let quota = peek();
    if (!quota?.bankedResets) {
      const probeUsage = deps?.probeUsage ?? defaultProbeUsage;
      quota = await probeUsage(false).catch(() => quota);
    }
    const resets: AgyBankedReset[] = quota?.bankedResets ?? [];
    return {
      ok: true,
      list: {
        resets,
        availableCount: countAvailableAgyBankedResets(resets),
        optedIn: false,
        authRequired: true,
      },
    };
  }

  const token = await ensureUsableToken(deps);
  if (!optedIn || optInEpoch !== startEpoch) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }
  if (!token) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH };
  }

  const projectId = await readAgyProjectId(deps);
  if (!optedIn || optInEpoch !== startEpoch) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const probeUsage = deps?.probeUsage ?? defaultProbeUsage;
  const requestBody = JSON.stringify({ ...(projectId ? { project: projectId } : {}) });

  const doFetch = (bearer: string) => fetchFn(AGY_RETRIEVE_QUOTA_SUMMARY_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: requestBody,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

  try {
    let res = await doFetch(token);
    if (res.status === 401 || res.status === 403) {
      await probeUsage(true).catch(() => null);
      if (!optedIn || optInEpoch !== startEpoch) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
      }
      const refreshed = await readAgyAccessToken(deps);
      if (refreshed?.accessToken) {
        res = await doFetch(refreshed.accessToken);
      }
    }

    if (!res.ok) {
      logger.warn({ status: res.status }, 'agy banked-resets: retrieveUserQuotaSummary failed');
      return {
        ok: false,
        error: res.status === 401 || res.status === 403
          ? AGY_BANKED_RESETS_ERROR.NO_AUTH
          : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
      };
    }

    const json = await res.json().catch(() => undefined);
    const resets = parseAgyBankedResetsFromPayload(json) ?? normalizeAgyBankedResets((json as Record<string, unknown> | undefined)?.banked_resets);
    return {
      ok: true,
      list: {
        resets,
        availableCount: countAvailableAgyBankedResets(resets),
        optedIn: true,
        authRequired: false,
      },
    };
  } catch (err) {
    logger.warn({ err: sanitizeErrorText(err) }, 'agy banked-resets: retrieveUserQuotaSummary error');
    return {
      ok: false,
      error: isTimeoutError(err) ? AGY_BANKED_RESETS_ERROR.TIMEOUT : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
    };
  }
}

/**
 * List banked quota resets for the local AGY account.
 * When opted out, returns any `banked_resets` parsed from `/usage` output
 * with `optedIn: false, authRequired: true` and zero OS credential reads.
 */
export async function listAgyBankedResets(deps?: AgyBankedResetsDeps): Promise<ListAgyBankedResetsResult> {
  if (deps) return listAgyBankedResetsImpl(deps);
  if (inflightList) return inflightList;
  inflightList = listAgyBankedResetsImpl().finally(() => {
    inflightList = null;
  });
  return inflightList;
}

function mapClaimErrorStatus(status: number, bodyText: string): AgyClaimOutcome | null {
  const upper = bodyText.toUpperCase();
  if (status === 409 || upper.includes('ALREADY_EXISTS') || upper.includes('ALREADY_REDEEMED') || upper.includes('ALREADYREDEEMED')) {
    return 'already_redeemed';
  }
  if (upper.includes('USAGE_BELOW_THRESHOLD') || upper.includes('INELIGIBLE')) {
    return 'ineligible';
  }
  if (upper.includes('NOTHING_TO_RESET') || upper.includes('NOTHINGTORESET')) {
    return 'nothing_to_reset';
  }
  if (upper.includes('NO_CREDITS') || upper.includes('NOCREDITS') || upper.includes('RESOURCE_EXHAUSTED')) {
    return 'no_credits';
  }
  return null;
}

/**
 * Claim one AGY banked quota reset via Cloud Code `v1internal:claimBankedQuotaReset`.
 * Strictly requires `optedIn === true`; triggers `refreshAgyQuotaMetadata` on success.
 */
export async function claimAgyBankedReset(
  input: { creditId: string; idempotencyKey: string },
  deps?: AgyBankedResetsDeps,
): Promise<ClaimAgyBankedResetResult> {
  const startEpoch = optInEpoch;
  if (!optedIn) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }

  const creditId = typeof input?.creditId === 'string' ? input.creditId.trim() : '';
  const idempotencyKey = typeof input?.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!creditId || !idempotencyKey) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.INVALID_PARAMS };
  }

  const token = await ensureUsableToken(deps);
  if (!optedIn || optInEpoch !== startEpoch) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }
  if (!token) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH };
  }

  const projectId = await readAgyProjectId(deps);
  if (!optedIn || optInEpoch !== startEpoch) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const probeUsage = deps?.probeUsage ?? defaultProbeUsage;
  const refreshQuota = deps?.refreshQuota ?? (() => refreshAgyQuotaMetadata({ forceRefresh: true }));
  const payload = JSON.stringify({
    ...(projectId ? { project: projectId } : {}),
    reset_id: creditId,
    request_id: idempotencyKey,
  });

  const doClaim = (bearer: string) => fetchFn(AGY_CLAIM_BANKED_RESET_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: payload,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

  try {
    let res = await doClaim(token);
    if (res.status === 401 || res.status === 403) {
      await probeUsage(true).catch(() => null);
      if (!optedIn || optInEpoch !== startEpoch) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
      }
      const refreshed = await readAgyAccessToken(deps);
      if (refreshed?.accessToken) {
        res = await doClaim(refreshed.accessToken);
      }
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const mappedOutcome = mapClaimErrorStatus(res.status, errBody);
      if (mappedOutcome) {
        return { ok: true, outcome: mappedOutcome };
      }
      logger.warn({ status: res.status }, 'agy banked-resets: claimBankedQuotaReset failed');
      return {
        ok: false,
        error: res.status === 401 || res.status === 403
          ? AGY_BANKED_RESETS_ERROR.NO_AUTH
          : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
      };
    }

    const body = await res.json().catch(() => ({})) as Record<string, unknown>;
    const rawOutcome = body?.outcome ?? body?.status;
    const outcome = rawOutcome !== undefined ? normalizeAgyClaimOutcome(rawOutcome) : 'reset';
    if (outcome === 'reset') {
      void Promise.resolve(refreshQuota()).catch((err) => {
        logger.debug({ err: sanitizeErrorText(err) }, 'agy banked-resets: quota refresh after claim failed');
      });
    }
    return { ok: true, outcome };
  } catch (err) {
    logger.warn({ err: sanitizeErrorText(err) }, 'agy banked-resets: claimBankedQuotaReset error');
    return {
      ok: false,
      error: isTimeoutError(err) ? AGY_BANKED_RESETS_ERROR.TIMEOUT : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
    };
  }
}
