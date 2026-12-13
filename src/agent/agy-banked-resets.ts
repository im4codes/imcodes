/**
 * Antigravity (AGY) Banked Quota Resets ("重置卡").
 *
 * When opted out, listing inspects ONLY already-cached `/usage` data (zero CLI
 * probes, zero OS credential reads). When explicitly authorized (`optedIn === true`),
 * listing and claiming read the local AGY OAuth token (stored by `zalando/go-keyring`
 * under service `"gemini"`, account `"antigravity"`, plus AGY-specific appDataDir
 * fallback files) and call Cloud Code endpoints directly.
 *
 * Security invariants:
 * - Zero credential/CLI probes when opted out or after revocation.
 * - Single `/usage` refresh budget across token acquisition, project discovery, and
 *   401/403 retry.
 * - Fixed failure categories + numeric HTTP status only in logs (never raw
 *   exception messages, tokens, or local user paths).
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileOffMain } from '../util/exec-helper.js';
import logger from '../util/logger.js';
import {
  AGY_BANKED_RESETS_DAEMON_DEADLINE_MS,
  AGY_BANKED_RESETS_ERROR,
  countAvailableAgyBankedResets,
  normalizeAgyBankedResets,
  normalizeAgyClaimOutcome,
  type AgyBankedReset,
  type AgyBankedResetsList,
  type AgyClaimOutcome,
} from '../../shared/agy-banked-resets.js';
import { AGY_USAGE_TIMEOUT_MS, parseAgyBankedResetsFromPayload } from '../../shared/agy-usage.js';
import {
  classifyAgyErrorForLog,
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
export const AGY_CLOUD_CODE_USER_AGENT = 'antigravity/1.0';

function buildCloudCodeHeaders(bearer: string): Record<string, string> {
  return {
    Authorization: `Bearer ${bearer}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': AGY_CLOUD_CODE_USER_AGENT,
  };
}

/**
 * AGY-specific fallback files inside `appDataDir` (`.gemini/antigravity-cli`).
 * Matches `src/agent/agy-incognito-isolation.ts` (`antigravity-oauth-token`) and
 * refuses unverified generic files.
 */
const CREDENTIAL_FALLBACK_FILES = [
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity_cli_creds.json',
  'oauth_creds.json',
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
  probeUsage?: (forceRefresh: boolean, timeoutMs?: number) => Promise<AgyUsageQuota | null>;
  refreshQuota?: () => Promise<unknown>;
  peekCachedUsage?: () => AgyUsageQuota | null;
  appDataDir?: string;
  env?: NodeJS.ProcessEnv;
  deadlineMs?: number;
}

interface ProbeBudget {
  used: boolean;
  timedOut: boolean;
  quota: AgyUsageQuota | null;
}

let optedIn = false;
let optInEpoch = 0;
let optInAbortController: AbortController | null = null;
let cachedProjectId: string | null = null;
let inflightList: Promise<ListAgyBankedResetsResult> | null = null;

function isEpochActive(startEpoch: number): boolean {
  return optedIn && optInEpoch === startEpoch;
}

export function setAgyBankedResetsOptIn(enabled: boolean): void {
  const next = enabled === true;
  if (optedIn === next) return;
  optedIn = next;
  optInEpoch += 1;
  inflightList = null;
  optInAbortController?.abort();
  optInAbortController = next ? new AbortController() : null;
  if (!next) {
    cachedProjectId = null;
  }
}

export function isAgyBankedResetsOptedIn(): boolean {
  return optedIn;
}

/** Test seam to reset in-memory opt-in, epoch, abort controller, project cache, and in-flight state. */
export function __resetAgyBankedResetsState(): void {
  optedIn = false;
  optInEpoch += 1;
  optInAbortController?.abort();
  optInAbortController = null;
  cachedProjectId = null;
  inflightList = null;
}

function isSafeHeaderToken(token: string): boolean {
  if (!token) return false;
  return !/[\s\x00-\x1f\x7f]/u.test(token);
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

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Decode a credential payload stored by `zalando/go-keyring` (optionally prefixed
 * with `go-keyring-base64:`) or AGY JSON token file into an access token + expiry flag.
 * Rejects tokens containing whitespace or control characters so invalid header bytes
 * cannot fail later inside `fetch` / `Headers`.
 */
export function parseAgyCredentialBlob(rawBlob: string): AgyParsedToken | null {
  if (typeof rawBlob !== 'string') return null;
  let decoded = rawBlob.trim();
  if (!decoded) return null;

  // macOS `security find-generic-password -w` prints raw hex when the generic password
  // includes non-printable or binary bytes; decode only when the UTF-8 payload is a
  // structured keyring/JSON blob so genuine even-length hex bearer tokens remain intact.
  if (/^[0-9a-fA-F]{16,}$/u.test(decoded) && decoded.length % 2 === 0) {
    const hexDecoded = Buffer.from(decoded, 'hex').toString('utf8').replace(/\0+$/gu, '').trim();
    if (hexDecoded.startsWith(GO_KEYRING_B64_PREFIX) || tryParseJsonObject(hexDecoded) !== null) {
      decoded = hexDecoded;
    }
  }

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
        if (typeof rawTok === 'string') {
          const cleanTok = rawTok.trim();
          if (isSafeHeaderToken(cleanTok)) {
            const expiryMs = parseExpiryMs(obj.expiry ?? obj.expires_at ?? obj.expiresAt ?? obj.expiry_date);
            const expired = expiryMs !== undefined && Date.now() >= expiryMs - 15_000;
            return { accessToken: cleanTok, expired };
          }
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  if (isSafeHeaderToken(decoded) && decoded.length >= 16) {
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

type BoundedResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: unknown }
  | { status: 'timeout' }
  | { status: 'aborted' };

async function runBounded<T>(
  op: () => Promise<T>,
  deadlineAt: number | undefined,
  startEpoch: number | undefined,
): Promise<BoundedResult<T>> {
  const epochOk = () => (startEpoch === undefined ? optedIn : isEpochActive(startEpoch));
  if (!epochOk()) return { status: 'aborted' };

  const rem = deadlineAt === undefined ? Infinity : deadlineAt - Date.now();
  if (rem <= 0) return { status: 'timeout' };

  let promise: Promise<T>;
  try {
    promise = op();
  } catch (error) {
    return epochOk() ? { status: 'error', error } : { status: 'aborted' };
  }

  if (rem === Infinity && startEpoch === undefined) {
    try {
      const value = await promise;
      return epochOk() ? { status: 'ok', value } : { status: 'aborted' };
    } catch (error) {
      return epochOk() ? { status: 'error', error } : { status: 'aborted' };
    }
  }

  const epochSignal = startEpoch !== undefined ? optInAbortController?.signal : undefined;
  return new Promise<BoundedResult<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (res: BoundedResult<T>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (epochSignal) epochSignal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => finish({ status: 'aborted' });
    if (epochSignal) {
      if (epochSignal.aborted || !epochOk()) {
        finish({ status: 'aborted' });
        return;
      }
      epochSignal.addEventListener('abort', onAbort, { once: true });
    }
    if (Number.isFinite(rem)) {
      timer = setTimeout(() => finish({ status: 'timeout' }), Math.max(0, rem));
      timer.unref?.();
    }
    promise.then(
      (value) => finish(epochOk() ? { status: 'ok', value } : { status: 'aborted' }),
      (error) => finish(epochOk() ? { status: 'error', error } : { status: 'aborted' }),
    );
  });
}

async function readOsKeyringBlob(
  platform: NodeJS.Platform,
  execFn: NonNullable<AgyBankedResetsDeps['execFile']>,
  expectedEpoch?: number,
  deadlineAt?: number,
  budget?: ProbeBudget,
): Promise<string | undefined> {
  const execBounded = async (file: string, args: string[], baseTimeoutMs: number, extra?: { windowsHide?: boolean }) => {
    const rem = deadlineAt === undefined ? baseTimeoutMs : Math.min(baseTimeoutMs, Math.max(0, deadlineAt - Date.now()));
    if (rem <= 0) {
      if (budget) budget.timedOut = true;
      return undefined;
    }
    const res = await runBounded(
      () => execFn(file, args, { timeout: rem, ...extra, maxBuffer: 256 * 1024 }),
      deadlineAt,
      expectedEpoch,
    );
    if (res.status === 'timeout') {
      if (budget) budget.timedOut = true;
      return undefined;
    }
    if (res.status === 'ok') return res.value.stdout.trim() || undefined;
    return undefined;
  };

  if (platform === 'darwin') {
    return execBounded('security', ['find-generic-password', '-s', KEYRING_SERVICE, '-a', KEYRING_ACCOUNT, '-w'], KEYRING_TIMEOUT_MS);
  }
  if (platform === 'linux') {
    return execBounded('secret-tool', ['lookup', 'service', KEYRING_SERVICE, 'account', KEYRING_ACCOUNT], KEYRING_TIMEOUT_MS);
  }
  if (platform === 'win32') {
    return execBounded('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', buildWindowsCredReadEncodedCommand()], WIN_KEYRING_TIMEOUT_MS, { windowsHide: true });
  }
  return undefined;
}

/**
 * Read the local AGY OAuth access token from OS Keychain / Secret Service /
 * Credential Manager or AGY-specific appDataDir fallback files. Strictly gated
 * behind `optedIn === true`: returns `undefined` with zero reads otherwise.
 */
export async function readAgyAccessToken(
  deps?: AgyBankedResetsDeps,
  expectedEpoch?: number,
  deadlineAt?: number,
  budget?: ProbeBudget,
): Promise<AgyParsedToken | undefined> {
  const epochOk = () => expectedEpoch === undefined ? optedIn : isEpochActive(expectedEpoch);
  if (!epochOk()) return undefined;
  if (deadlineAt !== undefined && remainingBudgetMs(deadlineAt) <= 0) {
    if (budget) budget.timedOut = true;
    return undefined;
  }

  const platform = deps?.platform ?? process.platform;
  const execFn = deps?.execFile ?? (async (file, args, opts) => {
    const res = await execFileOffMain(file, args, opts);
    return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  });
  const readTextFile = deps?.readTextFile ?? ((p: string) => readFile(p, 'utf8'));

  const keyringBlob = await readOsKeyringBlob(platform, execFn, expectedEpoch, deadlineAt, budget);
  if (budget?.timedOut || !epochOk()) return undefined;
  if (keyringBlob) {
    const parsed = parseAgyCredentialBlob(keyringBlob);
    if (parsed) return parsed;
  }

  const appDataDir = resolveAgyAppDataDir(deps);
  for (const filename of CREDENTIAL_FALLBACK_FILES) {
    if (!epochOk()) return undefined;
    const readRes = await runBounded(() => readTextFile(join(appDataDir, filename)), deadlineAt, expectedEpoch);
    if (readRes.status === 'timeout') {
      if (budget) budget.timedOut = true;
      return undefined;
    }
    if (readRes.status === 'aborted' || !epochOk()) return undefined;
    if (readRes.status === 'ok') {
      const parsed = parseAgyCredentialBlob(readRes.value);
      if (parsed) return parsed;
    }
  }

  return undefined;
}

async function readAgyProjectId(
  deps: AgyBankedResetsDeps | undefined,
  startEpoch: number,
  deadlineAt: number,
  budget: ProbeBudget,
): Promise<string | undefined> {
  if (!isEpochActive(startEpoch)) return undefined;
  if (remainingBudgetMs(deadlineAt) <= 0) {
    budget.timedOut = true;
    return undefined;
  }
  const env = deps?.env ?? process.env;
  const fromEnv = env.ANTIGRAVITY_PROJECT_ID?.trim() || env.GEMINI_DEFAULT_PROJECT?.trim();
  if (fromEnv) {
    if (!deps && isEpochActive(startEpoch)) cachedProjectId = fromEnv;
    return fromEnv;
  }
  if (!deps && cachedProjectId) return cachedProjectId;

  const readTextFile = deps?.readTextFile ?? ((p: string) => readFile(p, 'utf8'));
  const appDataDir = resolveAgyAppDataDir(deps);
  const readRes = await runBounded(
    () => readTextFile(join(appDataDir, 'cache', 'default_project_id.txt')),
    deadlineAt,
    startEpoch,
  );
  if (readRes.status === 'timeout') {
    budget.timedOut = true;
    return undefined;
  }
  if (readRes.status !== 'ok' || !isEpochActive(startEpoch)) return undefined;
  const raw = readRes.value.trim();
  if (raw) {
    if (!deps) cachedProjectId = raw;
    return raw;
  }
  return undefined;
}

function remainingBudgetMs(deadlineAt: number): number {
  return deadlineAt - Date.now();
}

function defaultProbeUsage(forceRefresh: boolean, timeoutMs?: number): Promise<AgyUsageQuota | null> {
  return fetchAgyUsageQuota({ forceRefresh, ...(timeoutMs ? { timeoutMs } : {}) });
}

async function runSingleProbe(
  deps: AgyBankedResetsDeps | undefined,
  budget: ProbeBudget,
  startEpoch: number,
  deadlineAt: number,
): Promise<AgyUsageQuota | null> {
  if (budget.used || !isEpochActive(startEpoch)) return null;
  const rem = remainingBudgetMs(deadlineAt);
  if (rem <= 0) {
    budget.timedOut = true;
    return null;
  }
  budget.used = true;
  const probeTimeout = Math.min(AGY_USAGE_TIMEOUT_MS, rem);
  const probeUsage = deps?.probeUsage ?? defaultProbeUsage;
  const res = await runBounded(() => probeUsage(true, probeTimeout), deadlineAt, startEpoch);
  if (res.status === 'timeout') {
    budget.timedOut = true;
    return null;
  }
  if (res.status === 'aborted' || !isEpochActive(startEpoch)) return null;
  if (res.status === 'ok' && res.value) {
    budget.quota = res.value;
  }
  return budget.quota;
}

async function acquireUsableToken(
  deps: AgyBankedResetsDeps | undefined,
  budget: ProbeBudget,
  startEpoch: number,
  deadlineAt: number,
): Promise<string | undefined> {
  if (!isEpochActive(startEpoch)) return undefined;
  const first = await readAgyAccessToken(deps, startEpoch, deadlineAt, budget);
  if (!isEpochActive(startEpoch) || budget.timedOut) return undefined;
  if (first && !first.expired) return first.accessToken;

  await runSingleProbe(deps, budget, startEpoch, deadlineAt);
  if (!isEpochActive(startEpoch) || budget.timedOut) return undefined;

  const afterProbe = await readAgyAccessToken(deps, startEpoch, deadlineAt, budget);
  if (!isEpochActive(startEpoch) || budget.timedOut) return undefined;
  if (afterProbe && !afterProbe.expired) return afterProbe.accessToken;
  return afterProbe?.accessToken ?? first?.accessToken;
}

async function acquireProjectId(
  deps: AgyBankedResetsDeps | undefined,
  budget: ProbeBudget,
  startEpoch: number,
  deadlineAt: number,
): Promise<string | undefined> {
  if (!isEpochActive(startEpoch)) return undefined;
  const first = await readAgyProjectId(deps, startEpoch, deadlineAt, budget);
  if (!isEpochActive(startEpoch) || budget.timedOut) return undefined;
  if (first) return first;

  if (!budget.used) {
    await runSingleProbe(deps, budget, startEpoch, deadlineAt);
    if (!isEpochActive(startEpoch) || budget.timedOut) return undefined;
    return readAgyProjectId(deps, startEpoch, deadlineAt, budget);
  }
  return undefined;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name ?? '';
  const code = (err as { code?: string }).code ?? '';
  const msg = (err as { message?: string }).message ?? '';
  return name === 'TimeoutError'
    || code === 'ETIMEDOUT'
    || code === 'ABORT_ERR'
    || /\btimed?\s*out\b/i.test(msg);
}

function buildCombinedSignal(epochSignal: AbortSignal | undefined, deadlineAt: number): {
  timedOut: boolean;
  signal: AbortSignal;
  cleanup: () => void;
} {
  const rem = remainingBudgetMs(deadlineAt);
  if (rem <= 0) {
    const expired = new AbortController();
    const err = new Error('Operation deadline exceeded');
    err.name = 'TimeoutError';
    expired.abort(err);
    return { timedOut: true, signal: expired.signal, cleanup: () => {} };
  }
  const timeoutSignal = AbortSignal.timeout(Math.min(HTTP_TIMEOUT_MS, rem));
  if (!epochSignal) {
    return { timedOut: false, signal: timeoutSignal, cleanup: () => {} };
  }
  if (typeof AbortSignal.any === 'function') {
    return { timedOut: false, signal: AbortSignal.any([timeoutSignal, epochSignal]), cleanup: () => {} };
  }
  const combined = new AbortController();
  const abortWith = (reason: unknown) => {
    if (!combined.signal.aborted) combined.abort(reason);
  };
  if (epochSignal.aborted) {
    abortWith(epochSignal.reason);
    return { timedOut: false, signal: combined.signal, cleanup: () => {} };
  }
  const onTimeout = () => abortWith(timeoutSignal.reason);
  const onEpoch = () => abortWith(epochSignal.reason);
  timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  epochSignal.addEventListener('abort', onEpoch, { once: true });
  return {
    timedOut: false,
    signal: combined.signal,
    cleanup: () => {
      timeoutSignal.removeEventListener('abort', onTimeout);
      epochSignal.removeEventListener('abort', onEpoch);
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readResponseJson(
  res: Response,
  allowEmptyObject: boolean,
  deadlineAt: number,
  startEpoch: number,
): Promise<{ status: 'ok'; body: Record<string, unknown> } | { status: 'invalid' | 'timeout' | 'aborted' }> {
  const rawRes = typeof res.text === 'function'
    ? await runBounded(() => res.text(), deadlineAt, startEpoch)
    : await runBounded(() => res.json(), deadlineAt, startEpoch);
  if (rawRes.status === 'timeout') return { status: 'timeout' };
  if (rawRes.status === 'aborted') return { status: 'aborted' };
  if (rawRes.status === 'error') {
    return isTimeoutError(rawRes.error) ? { status: 'timeout' } : { status: 'invalid' };
  }
  let raw: unknown;
  if (typeof res.text === 'function') {
    const text = String(rawRes.value ?? '');
    if (!text.trim()) {
      return allowEmptyObject ? { status: 'ok', body: {} } : { status: 'invalid' };
    }
    try {
      raw = JSON.parse(text);
    } catch {
      return { status: 'invalid' };
    }
  } else {
    raw = rawRes.value;
  }
  if (!isPlainRecord(raw)) return { status: 'invalid' };
  return { status: 'ok', body: raw };
}

function resolveUsageFallbackResets(
  deps: AgyBankedResetsDeps | undefined,
  budget: ProbeBudget,
): AgyBankedReset[] | undefined {
  if (budget.quota?.bankedResets !== undefined) {
    return budget.quota.bankedResets;
  }
  const peek = deps?.peekCachedUsage ?? (!deps ? peekAgyUsageQuotaCached : undefined);
  const cached = peek?.();
  return cached?.bankedResets;
}

async function listAgyBankedResetsImpl(deps?: AgyBankedResetsDeps): Promise<ListAgyBankedResetsResult> {
  const startEpoch = optInEpoch;

  if (!optedIn) {
    const peek = deps?.peekCachedUsage ?? peekAgyUsageQuotaCached;
    const quota = peek();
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

  const epochSignal = optInAbortController?.signal;
  const deadlineAt = Date.now() + (deps?.deadlineMs ?? AGY_BANKED_RESETS_DAEMON_DEADLINE_MS);
  const budget: ProbeBudget = { used: false, timedOut: false, quota: null };

  const token = await acquireUsableToken(deps, budget, startEpoch, deadlineAt);
  if (!isEpochActive(startEpoch)) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }
  if (budget.timedOut) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
  }
  if (!token) {
    const fallback = resolveUsageFallbackResets(deps, budget);
    if (fallback !== undefined) {
      return {
        ok: true,
        list: {
          resets: fallback,
          availableCount: countAvailableAgyBankedResets(fallback),
          optedIn: true,
          authRequired: false,
        },
      };
    }
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH };
  }

  const projectId = await acquireProjectId(deps, budget, startEpoch, deadlineAt);
  if (!isEpochActive(startEpoch)) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }
  if (budget.timedOut) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
  }
  if (!projectId) {
    const fallback = resolveUsageFallbackResets(deps, budget);
    if (fallback !== undefined) {
      return {
        ok: true,
        list: {
          resets: fallback,
          availableCount: countAvailableAgyBankedResets(fallback),
          optedIn: true,
          authRequired: false,
        },
      };
    }
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.PROJECT_MISSING };
  }

  if (!isSafeHeaderToken(token)) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH };
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const requestBody = JSON.stringify({ project: projectId });

  const doFetch = async (bearer: string): Promise<Response> => {
    const { timedOut, signal, cleanup } = buildCombinedSignal(epochSignal, deadlineAt);
    try {
      if (timedOut) {
        const err = new Error('Operation deadline exceeded');
        err.name = 'TimeoutError';
        throw err;
      }
      return await fetchFn(AGY_RETRIEVE_QUOTA_SUMMARY_URL, {
        method: 'POST',
        headers: buildCloudCodeHeaders(bearer),
        body: requestBody,
        signal,
      });
    } finally {
      cleanup();
    }
  };

  try {
    let res = await doFetch(token);
    if (!isEpochActive(startEpoch)) {
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
    }
    if ((res.status === 401 || res.status === 403) && !budget.used) {
      await runSingleProbe(deps, budget, startEpoch, deadlineAt);
      if (!isEpochActive(startEpoch)) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
      }
      if (budget.timedOut) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
      }
      const refreshed = await readAgyAccessToken(deps, startEpoch, deadlineAt, budget);
      if (!isEpochActive(startEpoch)) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
      }
      if (budget.timedOut) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
      }
      if (refreshed?.accessToken && isSafeHeaderToken(refreshed.accessToken)) {
        res = await doFetch(refreshed.accessToken);
        if (!isEpochActive(startEpoch)) {
          return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
        }
      }
    }

    if (!res.ok) {
      logger.warn({ status: res.status }, 'agy banked-resets: retrieveUserQuotaSummary failed');
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          error: res.status === 401
            ? AGY_BANKED_RESETS_ERROR.NO_AUTH
            : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
        };
      }
      const fallback = resolveUsageFallbackResets(deps, budget);
      if (fallback !== undefined) {
        return {
          ok: true,
          list: {
            resets: fallback,
            availableCount: countAvailableAgyBankedResets(fallback),
            optedIn: true,
            authRequired: false,
          },
        };
      }
      return {
        ok: false,
        error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
      };
    }

    const parsed = await readResponseJson(res, false, deadlineAt, startEpoch);
    if (parsed.status === 'aborted' || !isEpochActive(startEpoch)) {
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
    }
    if (parsed.status === 'timeout') {
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
    }
    if (parsed.status !== 'ok') {
      logger.warn({ category: 'invalid_json' }, 'agy banked-resets: retrieveUserQuotaSummary invalid body');
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED };
    }
    const rawField = parsed.body.banked_resets ?? parsed.body.bankedResets;
    if (rawField !== undefined && !Array.isArray(rawField)) {
      logger.warn({ category: 'invalid_schema' }, 'agy banked-resets: retrieveUserQuotaSummary invalid banked_resets');
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED };
    }
    const resets = parseAgyBankedResetsFromPayload(parsed.body) ?? normalizeAgyBankedResets(rawField);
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
    if (!isEpochActive(startEpoch)) {
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
    }
    logger.warn(classifyAgyErrorForLog(err), 'agy banked-resets: retrieveUserQuotaSummary error');
    const fallback = resolveUsageFallbackResets(deps, budget);
    if (fallback !== undefined && !isTimeoutError(err)) {
      return {
        ok: true,
        list: {
          resets: fallback,
          availableCount: countAvailableAgyBankedResets(fallback),
          optedIn: true,
          authRequired: false,
        },
      };
    }
    return {
      ok: false,
      error: isTimeoutError(err) ? AGY_BANKED_RESETS_ERROR.TIMEOUT : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
    };
  }
}

/**
 * List banked quota resets for the local AGY account.
 * When opted out, returns cached `/usage` resets (without launching CLI probes or
 * credential reads) with `optedIn: false, authRequired: true`.
 */
export async function listAgyBankedResets(deps?: AgyBankedResetsDeps): Promise<ListAgyBankedResetsResult> {
  if (deps) return listAgyBankedResetsImpl(deps);
  if (inflightList) return inflightList;
  const slot = listAgyBankedResetsImpl().finally(() => {
    if (inflightList === slot) {
      inflightList = null;
    }
  });
  inflightList = slot;
  return slot;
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
 * Strictly requires `optedIn === true` and resolved `projectId`; shares a single
 * `/usage` probe budget across initial token/project acquisition and 401/403 retry;
 * triggers `refreshAgyQuotaMetadata` only on verified `'reset'` while still authorized.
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

  const epochSignal = optInAbortController?.signal;
  const deadlineAt = Date.now() + (deps?.deadlineMs ?? AGY_BANKED_RESETS_DAEMON_DEADLINE_MS);
  const budget: ProbeBudget = { used: false, timedOut: false, quota: null };

  const token = await acquireUsableToken(deps, budget, startEpoch, deadlineAt);
  if (!isEpochActive(startEpoch)) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }
  if (budget.timedOut) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
  }
  if (!token || !isSafeHeaderToken(token)) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH };
  }

  const projectId = await acquireProjectId(deps, budget, startEpoch, deadlineAt);
  if (!isEpochActive(startEpoch)) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
  }
  if (budget.timedOut) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
  }
  if (!projectId) {
    return { ok: false, error: AGY_BANKED_RESETS_ERROR.PROJECT_MISSING };
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const refreshQuota = deps?.refreshQuota ?? (() => refreshAgyQuotaMetadata({ forceRefresh: true }));
  const payload = JSON.stringify({
    project: projectId,
    reset_id: creditId,
    request_id: idempotencyKey,
  });

  let claimHttpDispatched = false;
  const doClaim = async (bearer: string): Promise<Response> => {
    const { timedOut, signal, cleanup } = buildCombinedSignal(epochSignal, deadlineAt);
    try {
      if (timedOut) {
        const err = new Error('Operation deadline exceeded');
        err.name = 'TimeoutError';
        throw err;
      }
      claimHttpDispatched = true;
      return await fetchFn(AGY_CLAIM_BANKED_RESET_URL, {
        method: 'POST',
        headers: buildCloudCodeHeaders(bearer),
        body: payload,
        signal,
      });
    } finally {
      cleanup();
    }
  };

  try {
    let res = await doClaim(token);
    if (res.status === 401 || res.status === 403) {
      // Auth rejection guarantees the claim was NOT executed on the server.
      claimHttpDispatched = false;
      if (!isEpochActive(startEpoch)) {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
      }
      if (!budget.used) {
        await runSingleProbe(deps, budget, startEpoch, deadlineAt);
        if (!isEpochActive(startEpoch)) {
          return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
        }
        if (budget.timedOut) {
          return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
        }
        const refreshed = await readAgyAccessToken(deps, startEpoch, deadlineAt, budget);
        if (!isEpochActive(startEpoch)) {
          return { ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED };
        }
        if (budget.timedOut) {
          return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
        }
        if (refreshed?.accessToken && isSafeHeaderToken(refreshed.accessToken)) {
          res = await doClaim(refreshed.accessToken);
          if (res.status === 401 || res.status === 403) {
            claimHttpDispatched = false;
          }
        }
      }
    }

    if (!res.ok) {
      if (!isEpochActive(startEpoch)) {
        return {
          ok: false,
          error: claimHttpDispatched ? AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN : AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED,
        };
      }
      const errTextRes = await runBounded(() => res.text(), deadlineAt, startEpoch);
      if (errTextRes.status === 'aborted' || !isEpochActive(startEpoch)) {
        return {
          ok: false,
          error: claimHttpDispatched ? AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN : AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED,
        };
      }
      if (errTextRes.status === 'timeout') {
        return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
      }
      const errBody = errTextRes.status === 'ok' ? String(errTextRes.value ?? '') : '';
      const mappedOutcome = mapClaimErrorStatus(res.status, errBody);
      if (mappedOutcome) {
        return { ok: true, outcome: mappedOutcome };
      }
      logger.warn({ status: res.status }, 'agy banked-resets: claimBankedQuotaReset failed');
      return {
        ok: false,
        error: res.status === 401
          ? AGY_BANKED_RESETS_ERROR.NO_AUTH
          : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
      };
    }

    // Read claim response strictly: body read/parse failures or embedded error objects
    // must never be misclassified as a successful reset or trigger quota refresh.
    const parsed = await readResponseJson(res, true, deadlineAt, startEpoch);
    if (parsed.status === 'aborted' || (!isEpochActive(startEpoch) && parsed.status !== 'ok')) {
      return {
        ok: false,
        error: claimHttpDispatched ? AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN : AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED,
      };
    }
    if (parsed.status === 'timeout') {
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT };
    }
    if (parsed.status !== 'ok' || parsed.body.error !== undefined) {
      if (!isEpochActive(startEpoch)) {
        return {
          ok: false,
          error: claimHttpDispatched ? AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN : AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED,
        };
      }
      logger.warn({ category: 'invalid_json' }, 'agy banked-resets: claimBankedQuotaReset invalid response body');
      return { ok: false, error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED };
    }
    const rawOutcome = parsed.body.outcome ?? parsed.body.status;
    const outcome = rawOutcome !== undefined ? normalizeAgyClaimOutcome(rawOutcome) : 'reset';
    if (outcome === 'reset' && isEpochActive(startEpoch)) {
      void Promise.resolve(refreshQuota()).catch((err) => {
        logger.debug(classifyAgyErrorForLog(err), 'agy banked-resets: quota refresh after claim failed');
      });
    }
    return { ok: true, outcome };
  } catch (err) {
    if (!isEpochActive(startEpoch)) {
      return {
        ok: false,
        error: claimHttpDispatched ? AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN : AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED,
      };
    }
    logger.warn(classifyAgyErrorForLog(err), 'agy banked-resets: claimBankedQuotaReset error');
    return {
      ok: false,
      error: isTimeoutError(err) ? AGY_BANKED_RESETS_ERROR.TIMEOUT : AGY_BANKED_RESETS_ERROR.REQUEST_FAILED,
    };
  }
}
