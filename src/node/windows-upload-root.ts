/**
 * Windows LocalSystem controlled-node user-accessible upload staging resolver.
 *
 * When `imcodes-node` runs as `LocalSystem` (`S-1-5-18`) under `%ProgramData%\imcodes-node`,
 * `windows-security.ts` enforces a strict `S-1-5-18` + `S-1-5-32-544` DACL on the credential
 * state directory so `nodeToken` stays sealed. Interactive user shells (`shell_session1`) and
 * desktop applications run under an ordinary or UAC-filtered user token and therefore cannot
 * read default uploads placed inside `%ProgramData%\imcodes-node\uploads` or the SYSTEM profile.
 *
 * This module resolves the active desktop / single user profile + SID on Windows, walks
 * `<profile>\AppData\Local\IM.codes\node\uploads` while rejecting reparse points/junctions at
 * every path segment, and enforces a protected DACL granting FullControl strictly to:
 *   - `S-1-5-18` (NT AUTHORITY\SYSTEM)
 *   - `S-1-5-32-544` (BUILTIN\Administrators)
 *   - `<userSid>` (resolved interactive/bound Windows user)
 */
import { execFileSync } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { win32 } from 'node:path';
import {
  FS_RIGHTS,
  REQUIRED_FULL_CONTROL,
  REQUIRED_SIDS,
  readCredentialDirAcl,
  type AclCheckResult,
  type AclReport,
} from './windows-security.js';
import type { WindowsAclCommand } from './installer.js';

export const WINDOWS_UPLOAD_SUBPATH = ['AppData', 'Local', 'IM.codes', 'node', 'uploads'] as const;
export const WINDOWS_SYSTEM_SID = 'S-1-5-18' as const;
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544' as const;

const WINDOWS_USER_SID_RE = /^S-1-(?:5-21|12-1)(?:-\d+)+$/u;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:\\/u;

export interface WindowsUploadPrincipal {
  sid: string;
  profileDir: string;
}

export interface WindowsUploadStat {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface WindowsUploadRootDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isSystemProcess?: () => boolean | Promise<boolean>;
  resolveTargetPrincipal?: () => WindowsUploadPrincipal | null | Promise<WindowsUploadPrincipal | null>;
  hasReparsePoint?: (targetPath: string) => boolean | Promise<boolean>;
  mkdirImpl?: (dirPath: string) => Promise<void>;
  statImpl?: (targetPath: string) => Promise<WindowsUploadStat | null>;
  applyAcl?: (dirPath: string, userSid: string) => void | Promise<void>;
  verifyAcl?: (dirPath: string, userSid: string) => AclCheckResult | Promise<AclCheckResult>;
}

let cachedCurrentProcessSid: string | null | undefined;

export function isValidWindowsUserSid(sid: unknown): sid is string {
  return typeof sid === 'string' && WINDOWS_USER_SID_RE.test(sid);
}

/**
 * Isolated test/daemon runs pass an explicit `IMCODES_HOME` outside the machine-wide
 * `%ProgramData%` service roots. Those runs must stay inside `IMCODES_HOME\uploads`
 * and never touch real user profiles on the host.
 */
export function isIsolatedWindowsHomeOverride(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.IMCODES_HOME?.trim();
  if (!raw) return false;
  const normalized = win32.resolve(raw).replace(/[\\/]+$/u, '').toLowerCase();
  const programData = (env.ProgramData?.trim() || 'C:\\ProgramData').replace(/[\\/]+$/u, '').toLowerCase();
  const serviceRoots = new Set([
    win32.join(programData, 'imcodes-node').toLowerCase(),
    win32.join(programData, 'imcodes', 'node').toLowerCase(),
    win32.join(programData, 'im.codes', 'node').toLowerCase(),
  ]);
  return !serviceRoots.has(normalized);
}

function runPowerShell(script: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 15_000,
  });
}

function queryCurrentWindowsSid(): string | null {
  if (cachedCurrentProcessSid !== undefined) return cachedCurrentProcessSid;
  try {
    const sid = runPowerShell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').trim();
    cachedCurrentProcessSid = /^S-\d(?:-\d+)+$/u.test(sid) ? sid : null;
  } catch {
    cachedCurrentProcessSid = null;
  }
  return cachedCurrentProcessSid;
}

const TARGET_PRINCIPAL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class ImcodesWinUploadSession {
  [StructLayout(LayoutKind.Sequential)] public struct WTS_SESSION_INFO { public int SessionID; public IntPtr pWinStationName; public int State; }
  [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSEnumerateSessions(IntPtr hServer, int reserved, int version, out IntPtr ppSessionInfo, out int count);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
  [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSQueryUserToken(int sessionId, out IntPtr token);
  [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  const int WTSActive = 0;
  const int WTSConnected = 1;
  public static string FindInteractiveSid() {
    IntPtr p; int count;
    if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out p, out count)) return "";
    try {
      int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
      int console = unchecked((int)WTSGetActiveConsoleSessionId());
      string activeFallback = "";
      string connectedFallback = "";
      for (int i = 0; i < count; i++) {
        WTS_SESSION_INFO s = (WTS_SESSION_INFO)Marshal.PtrToStructure(IntPtr.Add(p, i * size), typeof(WTS_SESSION_INFO));
        if (s.State != WTSActive && s.State != WTSConnected) continue;
        IntPtr tok;
        if (!WTSQueryUserToken(s.SessionID, out tok)) continue;
        try {
          using (var id = new WindowsIdentity(tok)) {
            string sid = id.User != null ? id.User.Value : "";
            if (string.IsNullOrEmpty(sid)) continue;
            if (s.SessionID == console && s.State == WTSActive) return sid;
            if (s.State == WTSActive && string.IsNullOrEmpty(activeFallback)) activeFallback = sid;
            else if (string.IsNullOrEmpty(connectedFallback)) connectedFallback = sid;
          }
        } finally {
          CloseHandle(tok);
        }
      }
      if (!string.IsNullOrEmpty(activeFallback)) return activeFallback;
      return connectedFallback;
    } finally {
      WTSFreeMemory(p);
    }
  }
}
'@
if (-not ('ImcodesWinUploadSession' -as [type])) {
  Add-Type -TypeDefinition $src -ErrorAction Stop | Out-Null
}
function Resolve-ProfilePath([string]$sid) {
  if ([string]::IsNullOrWhiteSpace($sid)) { return $null }
  $key = "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
  if (-not (Test-Path -LiteralPath $key)) { return $null }
  $raw = (Get-ItemProperty -LiteralPath $key -Name ProfileImagePath -ErrorAction SilentlyContinue).ProfileImagePath
  if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
  $expanded = [Environment]::ExpandEnvironmentVariables([string]$raw)
  if (-not [IO.Directory]::Exists($expanded)) { return $null }
  $attrs = [IO.File]::GetAttributes($expanded)
  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $null }
  return $expanded
}
$sidPattern = '^S-1-(?:5-21|12-1)(?:-\d+)+$'
$sid = [ImcodesWinUploadSession]::FindInteractiveSid()
if ($sid -match $sidPattern) {
  $prof = Resolve-ProfilePath $sid
  if ($prof) {
    [pscustomobject]@{ sid = $sid; profileDir = $prof } | ConvertTo-Json -Compress
    exit 0
  }
}
$profilesRoot = 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList'
$candidates = @()
foreach ($child in Get-ChildItem -LiteralPath $profilesRoot -ErrorAction SilentlyContinue) {
  $candSid = [string]$child.PSChildName
  if ($candSid -notmatch $sidPattern) { continue }
  $prof = Resolve-ProfilePath $candSid
  if ($prof) { $candidates += [pscustomobject]@{ sid = $candSid; profileDir = $prof } }
}
if ($candidates.Count -eq 1) {
  $candidates[0] | ConvertTo-Json -Compress
  exit 0
}
'null'
`.trim();

function queryTargetWindowsPrincipal(): WindowsUploadPrincipal | null {
  try {
    const out = runPowerShell(TARGET_PRINCIPAL_SCRIPT).trim();
    if (!out || out === 'null') return null;
    const parsed = JSON.parse(out) as { sid?: unknown; profileDir?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    if (!isValidWindowsUserSid(parsed.sid) || typeof parsed.profileDir !== 'string') return null;
    const profileDir = parsed.profileDir.trim();
    if (!WINDOWS_DRIVE_ABS_RE.test(profileDir) || profileDir.split(/[\\/]+/u).includes('..')) return null;
    return { sid: parsed.sid, profileDir };
  } catch {
    return null;
  }
}

async function hasReparsePointDefault(targetPath: string, statImpl: NonNullable<WindowsUploadRootDeps['statImpl']>): Promise<boolean> {
  const st = await statImpl(targetPath);
  if (st?.isSymbolicLink()) return true;
  if (process.platform !== 'win32') return false;
  const escaped = targetPath.replaceAll("'", "''");
  const script = `$ErrorActionPreference = 'Stop'; if (-not (Test-Path -LiteralPath '${escaped}')) { 'missing'; exit 0 }; $item = Get-Item -LiteralPath '${escaped}' -Force; if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { 'reparse' } else { 'ok' }`;
  const result = runPowerShell(script).trim();
  if (result === 'reparse') return true;
  if (result === 'ok' || result === 'missing') return false;
  throw new Error(`windows_upload_reparse_probe_invalid:${result}`);
}

/**
 * `icacls` command sequence locking the user-scoped upload staging directory strictly to
 * SYSTEM, Administrators, and the resolved interactive Windows user SID with inheritance removed.
 */
export function windowsUserUploadDirAclCommands(dir: string, userSid: string): WindowsAclCommand[] {
  if (!isValidWindowsUserSid(userSid)) {
    throw new Error(`windows_upload_invalid_user_sid:${String(userSid)}`);
  }
  return [
    [dir, '/reset'],
    [dir, '/grant:r', `*${WINDOWS_SYSTEM_SID}:(OI)(CI)F`],
    [dir, '/grant:r', `*${WINDOWS_ADMINISTRATORS_SID}:(OI)(CI)F`],
    [dir, '/grant:r', `*${userSid}:(OI)(CI)F`],
    [dir, '/inheritance:r'],
    [dir, '/setowner', `*${WINDOWS_SYSTEM_SID}`],
  ];
}

export function evaluateUploadDirAclReport(report: AclReport, userSid: string): AclCheckResult {
  if (!isValidWindowsUserSid(userSid)) {
    return { ok: false, reason: `invalid_user_sid:${String(userSid)}`, report };
  }
  if (!report.protectedDacl) return { ok: false, reason: 'dacl_inheritance_enabled', report };
  if (report.principals.some((p) => p.inherited)) {
    return { ok: false, reason: 'inherited_ace_present', report };
  }
  if (report.owner !== null && !REQUIRED_SIDS.includes(report.owner)) {
    return { ok: false, reason: `unauthorized_owner:${report.owner}`, report };
  }
  const requiredSids = [...REQUIRED_SIDS, userSid];
  for (const wantSid of requiredSids) {
    const entries = report.principals.filter((p) => p.sid === wantSid);
    const allowed = entries.filter((p) => p.isAllow).reduce((mask, p) => mask | p.rights, 0) >>> 0;
    const denied = entries.filter((p) => !p.isAllow).reduce((mask, p) => mask | p.rights, 0) >>> 0;
    if ((denied & REQUIRED_FULL_CONTROL) !== 0) {
      return { ok: false, reason: `required_right_denied:${wantSid}`, report };
    }
    if ((allowed & REQUIRED_FULL_CONTROL) !== REQUIRED_FULL_CONTROL) {
      return { ok: false, reason: `missing_full_control:${wantSid}`, report };
    }
  }
  const allowedSet = new Set(requiredSids);
  for (const p of report.principals) {
    if (allowedSet.has(p.sid)) continue;
    if (p.isAllow && p.rights !== 0) {
      return { ok: false, reason: `unauthorized_allow:${p.sid}:0x${p.rights.toString(16)}`, report };
    }
  }
  return { ok: true, reason: 'ok', report };
}

function applyUploadDirAclDefault(dirPath: string, userSid: string): void {
  const icaclsPath = win32.join(
    process.env.SystemRoot?.trim() || 'C:\\Windows',
    'System32',
    'icacls.exe',
  );
  for (const [target, ...args] of windowsUserUploadDirAclCommands(dirPath, userSid)) {
    execFileSync(icaclsPath, [target, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
  }
}

export async function ensureWindowsUserUploadDirSecured(
  profileDir: string,
  userSid: string,
  deps: WindowsUploadRootDeps = {},
): Promise<string> {
  if (!isValidWindowsUserSid(userSid)) {
    throw new Error(`windows_upload_invalid_user_sid:${String(userSid)}`);
  }
  const trimmedProfile = profileDir.trim();
  if (!WINDOWS_DRIVE_ABS_RE.test(trimmedProfile) || trimmedProfile.split(/[\\/]+/u).includes('..')) {
    throw new Error(`windows_upload_invalid_profile_dir:${trimmedProfile}`);
  }
  const normalizedProfile = win32.normalize(trimmedProfile).replace(/[\\/]+$/u, '');
  const statImpl = deps.statImpl ?? (async (p: string) => lstat(p).catch(() => null));
  const mkdirImpl = deps.mkdirImpl ?? (async (p: string) => { await mkdir(p); });
  const hasReparsePoint = deps.hasReparsePoint ?? ((p: string) => hasReparsePointDefault(p, statImpl));
  const applyAcl = deps.applyAcl ?? ((p: string, sid: string) => applyUploadDirAclDefault(p, sid));
  const verifyAcl = deps.verifyAcl ?? ((p: string, sid: string) => evaluateUploadDirAclReport(readCredentialDirAcl(p), sid));

  const profileStat = await statImpl(normalizedProfile);
  if (!profileStat) {
    throw new Error(`windows_upload_profile_missing:${normalizedProfile}`);
  }
  if (profileStat.isSymbolicLink() || await hasReparsePoint(normalizedProfile)) {
    throw new Error(`windows_upload_reparse_point_refused:${normalizedProfile}`);
  }
  if (!profileStat.isDirectory()) {
    throw new Error(`windows_upload_not_directory:${normalizedProfile}`);
  }

  let current = normalizedProfile;
  for (const segment of WINDOWS_UPLOAD_SUBPATH) {
    current = win32.join(current, segment);
    const existing = await statImpl(current);
    if (existing) {
      if (existing.isSymbolicLink() || await hasReparsePoint(current)) {
        throw new Error(`windows_upload_reparse_point_refused:${current}`);
      }
      if (!existing.isDirectory()) {
        throw new Error(`windows_upload_not_directory:${current}`);
      }
      continue;
    }
    await mkdirImpl(current);
    const created = await statImpl(current);
    if (!created || created.isSymbolicLink() || await hasReparsePoint(current) || !created.isDirectory()) {
      throw new Error(`windows_upload_reparse_point_refused:${current}`);
    }
  }

  await applyAcl(current, userSid);
  if (await hasReparsePoint(current)) {
    throw new Error(`windows_upload_reparse_point_refused:${current}`);
  }
  const aclCheck = await verifyAcl(current, userSid);
  if (!aclCheck.ok) {
    throw new Error(`windows_upload_acl_insecure:${aclCheck.reason}`);
  }
  return current;
}

/**
 * Resolve and prepare the user-accessible upload directory when running on Windows as
 * `LocalSystem` (`S-1-5-18`), outside isolated `IMCODES_HOME` overrides. Returns `null`
 * to retain default `path.join(resolveImcodesHome(), 'uploads')` when non-SYSTEM,
 * isolated by `IMCODES_HOME`, off Windows, or when no desktop/bound user resolves.
 * Refuses reparse points/junctions or insecure ACLs fail-closed by throwing.
 */
export async function ensureWindowsUserUploadRoot(deps: WindowsUploadRootDeps = {}): Promise<string | null> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return null;

  const env = deps.env ?? process.env;
  if (isIsolatedWindowsHomeOverride(env)) return null;

  const isSystem = deps.isSystemProcess
    ? await deps.isSystemProcess()
    : queryCurrentWindowsSid() === WINDOWS_SYSTEM_SID;
  if (!isSystem) return null;

  const principal = deps.resolveTargetPrincipal
    ? await deps.resolveTargetPrincipal()
    : queryTargetWindowsPrincipal();
  if (!principal) return null;

  return ensureWindowsUserUploadDirSecured(principal.profileDir, principal.sid, deps);
}
