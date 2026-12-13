/**
 * Windows LocalSystem controlled-node user-accessible upload staging resolver.
 *
 * When `imcodes-node` runs as `LocalSystem` (`S-1-5-18`) under `%ProgramData%\imcodes-node`,
 * `windows-security.ts` enforces a strict `S-1-5-18` + `S-1-5-32-544` DACL on the credential
 * state directory so `nodeToken` stays sealed. Interactive user shells (`shell_session1`) and
 * desktop applications run under an ordinary or UAC-filtered user token and therefore cannot
 * read default uploads placed inside `%ProgramData%\imcodes-node\uploads` or the SYSTEM profile.
 *
 * Per Brain's Option 1 architecture:
 *   - Default uploads (without `destinationDirectory`) stage inside the `SYSTEM`-controlled
 *     per-SID partition `%ProgramData%\imcodes-node-uploads\<userSid>` (strictly sibling to
 *     `%ProgramData%\imcodes-node`, never touching `credential.json`).
 *   - `%ProgramData%\imcodes-node-uploads` has a protected DACL for `SYSTEM` + `Administrators`
 *     FullControl only (no user write/rename/junction permissions on the parent).
 *   - `%ProgramData%\imcodes-node-uploads\<userSid>` has a protected DACL (applied without
 *     `icacls /reset`):
 *       - `S-1-5-18` (NT AUTHORITY\SYSTEM): `(OI)(CI)F`
 *       - `S-1-5-32-544` (BUILTIN\Administrators): `(OI)(CI)F`
 *       - `<userSid>`: `(OI)(CI)RX` (read + execute ONLY — non-admin user cannot write, delete,
 *         modify ACLs, or create junctions)
 *   - Service-private metadata, resume `.part`/`.resume.json`, `.commit-intent.json` sidecars,
 *     and explicit `destinationDirectory` staging remain strictly inside `defaultUploadDir()`.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, dirname, join, posix, relative, resolve, win32 } from 'node:path';
import {
  FS_RIGHTS,
  REQUIRED_FULL_CONTROL,
  REQUIRED_SIDS,
  evaluateAclReport,
  parseAclJson,
  readCredentialDirAcl,
  type AclCheckResult,
  type AclReport,
} from './windows-security.js';
import type { WindowsAclCommand } from './installer.js';

export const WINDOWS_UPLOADS_PARTITION_NAME = 'imcodes-node-uploads' as const;
export const WINDOWS_SYSTEM_SID = 'S-1-5-18' as const;
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544' as const;
export const WINDOWS_USER_READ_EXECUTE = (
  FS_RIGHTS.ReadData
  | FS_RIGHTS.ReadExtendedAttributes
  | FS_RIGHTS.ExecuteFile
  | FS_RIGHTS.ReadAttributes
  | FS_RIGHTS.ReadPermissions
  | FS_RIGHTS.Synchronize
);

const WINDOWS_USER_SID_RE = /^S-1-(?:5-21|12-1)(?:-\d+)+$/u;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:\\/u;

export interface WindowsUploadPrincipal {
  sid: string;
  profileDir?: string;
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
  applyParentAcl?: (dirPath: string) => void | Promise<void>;
  verifyParentAcl?: (dirPath: string) => AclCheckResult | Promise<AclCheckResult>;
  applyAcl?: (dirPath: string, userSid: string) => void | Promise<void>;
  verifyAcl?: (dirPath: string, userSid: string) => AclCheckResult | Promise<AclCheckResult>;
  verifyUserOwner?: (dirPath: string) => string | null | Promise<string | null>;
  verifyFinalPath?: (dirPath: string) => boolean | Promise<boolean>;
}

let cachedCurrentProcessSid: string | null | undefined;

export function isValidWindowsUserSid(sid: unknown): sid is string {
  return typeof sid === 'string' && WINDOWS_USER_SID_RE.test(sid);
}

/**
 * Isolated test/daemon runs pass an explicit `IMCODES_HOME` outside the machine-wide
 * `%ProgramData%` service roots. Those runs must stay inside `IMCODES_HOME\uploads`
 * and never touch real `%ProgramData%\imcodes-node-uploads` or user profiles on the host.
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

export function resolveWindowsUploadsPartitionRoot(env: NodeJS.ProcessEnv = process.env): string {
  const rawProgramData = env.ProgramData?.trim() || 'C:\\ProgramData';
  if (!WINDOWS_DRIVE_ABS_RE.test(rawProgramData) || rawProgramData.split(/[\\/]+/u).includes('..')) {
    throw new Error(`windows_upload_invalid_program_data:${rawProgramData}`);
  }
  const normalizedProgramData = win32.normalize(rawProgramData).replace(/[\\/]+$/u, '');
  return win32.join(normalizedProgramData, WINDOWS_UPLOADS_PARTITION_NAME);
}

export function resolveWindowsUserUploadPath(userSid: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isValidWindowsUserSid(userSid)) {
    throw new Error(`windows_upload_invalid_user_sid:${String(userSid)}`);
  }
  return win32.join(resolveWindowsUploadsPartitionRoot(env), userSid);
}

function runPowerShell(script: string, extraEnv?: Record<string, string>): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 15_000,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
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
function Test-ProfileExists([string]$sid) {
  if ([string]::IsNullOrWhiteSpace($sid)) { return $false }
  $key = "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
  if (-not (Test-Path -LiteralPath $key)) { return $false }
  $raw = (Get-ItemProperty -LiteralPath $key -Name ProfileImagePath -ErrorAction SilentlyContinue).ProfileImagePath
  if ([string]::IsNullOrWhiteSpace($raw)) { return $false }
  $expanded = [Environment]::ExpandEnvironmentVariables([string]$raw)
  return [IO.Directory]::Exists($expanded)
}
$sidPattern = '^S-1-(?:5-21|12-1)(?:-\d+)+$'
$sid = [ImcodesWinUploadSession]::FindInteractiveSid()
if ($sid -match $sidPattern) {
  [pscustomobject]@{ sid = $sid } | ConvertTo-Json -Compress
  exit 0
}
$profilesRoot = 'Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList'
$candidates = @()
foreach ($child in Get-ChildItem -LiteralPath $profilesRoot -ErrorAction SilentlyContinue) {
  $candSid = [string]$child.PSChildName
  if ($candSid -notmatch $sidPattern) { continue }
  if (Test-ProfileExists $candSid) { $candidates += [pscustomobject]@{ sid = $candSid } }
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
    const parsed = JSON.parse(out) as { sid?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    if (!isValidWindowsUserSid(parsed.sid)) return null;
    return { sid: parsed.sid };
  } catch {
    return null;
  }
}

const REPARSE_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'; $p = $env:IMCODES_WIN_TARGET_PATH; if (-not (Test-Path -LiteralPath $p)) { 'missing'; exit 0 }; $item = Get-Item -LiteralPath $p -Force; if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { 'reparse' } else { 'ok' }`;

async function hasReparsePointDefault(targetPath: string, statImpl: NonNullable<WindowsUploadRootDeps['statImpl']>): Promise<boolean> {
  const st = await statImpl(targetPath);
  if (st?.isSymbolicLink()) return true;
  if (process.platform !== 'win32') return false;
  const result = runPowerShell(REPARSE_PROBE_SCRIPT, { IMCODES_WIN_TARGET_PATH: targetPath }).trim();
  if (result === 'reparse') return true;
  if (result === 'ok' || result === 'missing') return false;
  throw new Error(`windows_upload_reparse_probe_invalid:${result}`);
}

const WIN_HANDLE_VERIFY_PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$handleSrc = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ImcodesWinUploadHandle {
  [StructLayout(LayoutKind.Sequential)]
  public struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public ulong CreationTime;
    public ulong LastAccessTime;
    public ulong LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateDirectoryW(string lpPathName, ref SECURITY_ATTRIBUTES lpSecurityAttributes);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetKernelObjectSecurity(IntPtr Handle, int SecurityInformation, byte[] SecurityDescriptor);
  const uint FILE_READ_ATTRIBUTES = 0x80;
  const uint READ_CONTROL = 0x20000;
  const uint WRITE_DAC = 0x40000;
  const uint WRITE_OWNER = 0x80000;
  const uint FILE_SHARE_READ = 1;
  const uint FILE_SHARE_WRITE = 2;
  const uint FILE_SHARE_DELETE = 4;
  const uint OPEN_EXISTING = 3;
  const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
  const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
  const int ERROR_ALREADY_EXISTS = 183;
  const int OWNER_SECURITY_INFORMATION = 0x1;
  const int DACL_SECURITY_INFORMATION = 0x4;
  const int PROTECTED_DACL_SECURITY_INFORMATION = unchecked((int)0x80000000);
  static bool HandleMatchesPath(IntPtr h, string expectedPath, bool expectDirectory) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(h, out info)) return false;
    bool isDir = (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if (isDir != expectDirectory) return false;
    if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return false;
    var sb = new StringBuilder(32768);
    uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
    if (n == 0 || n >= sb.Capacity) return false;
    string finalPath = sb.ToString();
    if (finalPath.StartsWith(@"\\?\")) finalPath = finalPath.Substring(4);
    string normExpected = expectedPath.TrimEnd('\\');
    string normFinal = finalPath.TrimEnd('\\');
    return string.Equals(normExpected, normFinal, StringComparison.OrdinalIgnoreCase);
  }
  public static bool VerifyDirectory(string expectedPath) {
    IntPtr h = CreateFileW(expectedPath, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
    if (h == new IntPtr(-1)) return false;
    try {
      return HandleMatchesPath(h, expectedPath, true);
    } finally {
      CloseHandle(h);
    }
  }
  public static bool CreateDirectoryWithSecurity(string dirPath, byte[] securityDescriptor) {
    GCHandle pinned = GCHandle.Alloc(securityDescriptor, GCHandleType.Pinned);
    try {
      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
      sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
      sa.lpSecurityDescriptor = pinned.AddrOfPinnedObject();
      sa.bInheritHandle = false;
      if (!CreateDirectoryW(dirPath, ref sa)) {
        if (Marshal.GetLastWin32Error() != ERROR_ALREADY_EXISTS) {
          throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
        return false;
      }
      return true;
    } finally {
      pinned.Free();
    }
  }
  public static void ApplySecurityToPinnedHandle(string expectedPath, byte[] securityDescriptor, bool expectDirectory) {
    uint desired = FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC | WRITE_OWNER;
    uint flags = FILE_FLAG_OPEN_REPARSE_POINT | (expectDirectory ? FILE_FLAG_BACKUP_SEMANTICS : 0u);
    IntPtr h = CreateFileW(expectedPath, desired, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, flags, IntPtr.Zero);
    if (h == new IntPtr(-1)) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      if (!HandleMatchesPath(h, expectedPath, expectDirectory)) {
        throw new InvalidOperationException("windows_upload_handle_verify_failed:" + expectedPath);
      }
      int secInfo = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
      if (!SetKernelObjectSecurity(h, secInfo, securityDescriptor)) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      }
      if (!HandleMatchesPath(h, expectedPath, expectDirectory)) {
        throw new InvalidOperationException("windows_upload_handle_verify_failed_post_acl:" + expectedPath);
      }
    } finally {
      CloseHandle(h);
    }
  }
}
'@
if (-not ('ImcodesWinUploadHandle' -as [type])) {
  Add-Type -TypeDefinition $handleSrc -ErrorAction Stop | Out-Null
}
`.trim();

function verifyFinalPathDefault(dirPath: string): boolean {
  if (process.platform !== 'win32') {
    return true;
  }
  const script = `${WIN_HANDLE_VERIFY_PRELUDE}\nif ([ImcodesWinUploadHandle]::VerifyDirectory($env:IMCODES_WIN_TARGET_PATH)) { 'ok' } else { 'mismatch' }`;
  return runPowerShell(script, { IMCODES_WIN_TARGET_PATH: dirPath }).trim() === 'ok';
}

/**
 * Walk every path segment starting at the Windows volume root (`C:\`) and reject any
 * symlink or NTFS reparse point / junction.
 */
export async function assertNoReparsePointsFromRoot(
  targetPath: string,
  deps: WindowsUploadRootDeps = {},
  options: { requireAllExist?: boolean } = {},
): Promise<void> {
  const normalized = win32.normalize(targetPath).replace(/[\\/]+$/u, '');
  if (!WINDOWS_DRIVE_ABS_RE.test(normalized) || normalized.split(/[\\/]+/u).includes('..')) {
    throw new Error(`windows_upload_invalid_path:${targetPath}`);
  }
  const statImpl = deps.statImpl ?? (async (p: string) => lstat(p).catch(() => null));
  const hasReparsePoint = deps.hasReparsePoint ?? ((p: string) => hasReparsePointDefault(p, statImpl));
  const parsed = win32.parse(normalized);
  const tail = normalized.slice(parsed.root.length).split(/[\\/]+/u).filter(Boolean);
  const candidates = [parsed.root];
  let cur = parsed.root;
  for (const segment of tail) {
    cur = win32.join(cur, segment);
    candidates.push(cur);
  }
  for (const segmentPath of candidates) {
    const st = await statImpl(segmentPath);
    if (!st) {
      if (options.requireAllExist) {
        throw new Error(`windows_upload_path_missing:${segmentPath}`);
      }
      if (await hasReparsePoint(segmentPath)) {
        throw new Error(`windows_upload_reparse_point_refused:${segmentPath}`);
      }
      return;
    }
    if (st.isSymbolicLink() || await hasReparsePoint(segmentPath)) {
      throw new Error(`windows_upload_reparse_point_refused:${segmentPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`windows_upload_not_directory:${segmentPath}`);
    }
  }
}

/**
 * `icacls` command specification for `%ProgramData%\imcodes-node-uploads` (parent partition).
 * Never uses `/reset`; grants FullControl strictly to SYSTEM and Administrators with inheritance disabled.
 */
export function windowsUploadPartitionAclCommands(dir: string): WindowsAclCommand[] {
  return [[
    dir,
    '/inheritance:r',
    '/grant:r',
    `*${WINDOWS_SYSTEM_SID}:(OI)(CI)F`,
    '/grant:r',
    `*${WINDOWS_ADMINISTRATORS_SID}:(OI)(CI)F`,
    '/setowner',
    `*${WINDOWS_SYSTEM_SID}`,
  ]];
}

/**
 * `icacls` command specification for `%ProgramData%\imcodes-node-uploads\<userSid>`.
 * Never uses `/reset`; grants read + execute `(OI)(CI)RX` only to `<userSid>`, and FullControl
 * strictly to SYSTEM and Administrators with inheritance disabled.
 */
export function windowsUserUploadDirAclCommands(dir: string, userSid: string): WindowsAclCommand[] {
  if (!isValidWindowsUserSid(userSid)) {
    throw new Error(`windows_upload_invalid_user_sid:${String(userSid)}`);
  }
  return [[
    dir,
    '/inheritance:r',
    '/grant:r',
    `*${WINDOWS_SYSTEM_SID}:(OI)(CI)F`,
    '/grant:r',
    `*${WINDOWS_ADMINISTRATORS_SID}:(OI)(CI)F`,
    '/grant:r',
    `*${userSid}:(OI)(CI)RX`,
    '/setowner',
    `*${WINDOWS_SYSTEM_SID}`,
  ]];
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
  for (const wantSid of REQUIRED_SIDS) {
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
  const userEntries = report.principals.filter((p) => p.sid === userSid);
  const userAllowed = userEntries.filter((p) => p.isAllow).reduce((mask, p) => mask | p.rights, 0) >>> 0;
  const userDenied = userEntries.filter((p) => !p.isAllow).reduce((mask, p) => mask | p.rights, 0) >>> 0;
  if ((userDenied & WINDOWS_USER_READ_EXECUTE) !== 0) {
    return { ok: false, reason: `required_right_denied:${userSid}`, report };
  }
  if ((userAllowed & WINDOWS_USER_READ_EXECUTE) !== WINDOWS_USER_READ_EXECUTE) {
    return { ok: false, reason: `missing_read_execute:${userSid}`, report };
  }
  const extraUserBits = (userAllowed & ~WINDOWS_USER_READ_EXECUTE) >>> 0;
  if (extraUserBits !== 0) {
    return { ok: false, reason: `excessive_user_rights:${userSid}:0x${extraUserBits.toString(16)}`, report };
  }
  const allowedSet = new Set([...REQUIRED_SIDS, userSid]);
  for (const p of report.principals) {
    if (allowedSet.has(p.sid)) continue;
    if (p.isAllow && p.rights !== 0) {
      return { ok: false, reason: `unauthorized_allow:${p.sid}:0x${p.rights.toString(16)}`, report };
    }
  }
  return { ok: true, reason: 'ok', report };
}

/**
 * Build a protected DACL and apply it atomically either at directory creation time or
 * directly onto an open, path-verified kernel handle (without closing the handle or using `/reset`).
 */
function buildDirectorySecurityBlock(readExecuteUserSid?: string): string {
  const userRuleLine = readExecuteUserSid
    ? `$usr = New-Object System.Security.Principal.SecurityIdentifier('${readExecuteUserSid}')\n$sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usr, [System.Security.AccessControl.FileSystemRights]::ReadAndExecute, $inherit, $prop, $allow)))`
    : '';
  return `
$sec = New-Object System.Security.AccessControl.DirectorySecurity
$sec.SetAccessRuleProtection($true, $false)
$sys = New-Object System.Security.Principal.SecurityIdentifier('${WINDOWS_SYSTEM_SID}')
$adm = New-Object System.Security.Principal.SecurityIdentifier('${WINDOWS_ADMINISTRATORS_SID}')
$sec.SetOwner($sys)
$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$prop = [System.Security.AccessControl.PropagationFlags]::None
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sys, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, $allow)))
$sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adm, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, $allow)))
${userRuleLine}
`.trim();
}

function createProtectedDirAtomicallyViaDotNet(dirPath: string, readExecuteUserSid?: string): boolean {
  const script = `
${WIN_HANDLE_VERIFY_PRELUDE}
$p = $env:IMCODES_WIN_TARGET_PATH
${buildDirectorySecurityBlock(readExecuteUserSid)}
$sd = $sec.GetSecurityDescriptorBinaryForm()
$created = [ImcodesWinUploadHandle]::CreateDirectoryWithSecurity($p, $sd)
if (-not $created) {
  'already_exists'
  exit 0
}
[ImcodesWinUploadHandle]::ApplySecurityToPinnedHandle($p, $sd, $true)
'created'
`.trim();
  return runPowerShell(script, { IMCODES_WIN_TARGET_PATH: dirPath }).trim() === 'created';
}

function applyProtectedAclViaDotNet(dirPath: string, readExecuteUserSid?: string): void {
  const script = `
${WIN_HANDLE_VERIFY_PRELUDE}
$p = $env:IMCODES_WIN_TARGET_PATH
${buildDirectorySecurityBlock(readExecuteUserSid)}
$sd = $sec.GetSecurityDescriptorBinaryForm()
[ImcodesWinUploadHandle]::ApplySecurityToPinnedHandle($p, $sd, $true)
`.trim();
  runPowerShell(script, { IMCODES_WIN_TARGET_PATH: dirPath });
}

function applyProtectedFileAclViaDotNet(filePath: string, readExecuteUserSid: string): void {
  const script = `
${WIN_HANDLE_VERIFY_PRELUDE}
$p = $env:IMCODES_WIN_TARGET_PATH
$sec = New-Object System.Security.AccessControl.FileSecurity
$sec.SetAccessRuleProtection($true, $false)
$sys = New-Object System.Security.Principal.SecurityIdentifier('${WINDOWS_SYSTEM_SID}')
$adm = New-Object System.Security.Principal.SecurityIdentifier('${WINDOWS_ADMINISTRATORS_SID}')
$usr = New-Object System.Security.Principal.SecurityIdentifier('${readExecuteUserSid}')
$sec.SetOwner($sys)
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sys, [System.Security.AccessControl.FileSystemRights]::FullControl, $allow)))
$sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adm, [System.Security.AccessControl.FileSystemRights]::FullControl, $allow)))
$sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usr, [System.Security.AccessControl.FileSystemRights]::ReadAndExecute, $allow)))
$sd = $sec.GetSecurityDescriptorBinaryForm()
[ImcodesWinUploadHandle]::ApplySecurityToPinnedHandle($p, $sd, $false)
`.trim();
  runPowerShell(script, { IMCODES_WIN_TARGET_PATH: filePath });
}

export async function ensureWindowsUserUploadDirSecured(
  userSid: string,
  deps: WindowsUploadRootDeps = {},
): Promise<string> {
  if (!isValidWindowsUserSid(userSid)) {
    throw new Error(`windows_upload_invalid_user_sid:${String(userSid)}`);
  }
  const env = deps.env ?? process.env;
  const partitionDir = resolveWindowsUploadsPartitionRoot(env);
  const userUploadDir = resolveWindowsUserUploadPath(userSid, env);
  const statImpl = deps.statImpl ?? (async (p: string) => lstat(p).catch(() => null));
  const mkdirImpl = deps.mkdirImpl ?? (async (p: string) => { await mkdir(p); });
  const hasReparsePoint = deps.hasReparsePoint ?? ((p: string) => hasReparsePointDefault(p, statImpl));
  const applyParentAcl = deps.applyParentAcl ?? ((p: string) => applyProtectedAclViaDotNet(p));
  const verifyParentAcl = deps.verifyParentAcl ?? ((p: string) => evaluateAclReport(readCredentialDirAcl(p)));
  const applyAcl = deps.applyAcl ?? ((p: string, sid: string) => applyProtectedAclViaDotNet(p, sid));
  const verifyAcl = deps.verifyAcl ?? ((p: string, sid: string) => evaluateUploadDirAclReport(readCredentialDirAcl(p), sid));
  const verifyUserOwner = deps.verifyUserOwner ?? ((p: string) => (
    process.platform === 'win32' ? readCredentialDirAcl(p).owner : WINDOWS_SYSTEM_SID
  ));
  const verifyFinalPath = deps.verifyFinalPath ?? ((p: string) => verifyFinalPathDefault(p));

  const verifyUntakenExistingPartition = async (): Promise<void> => {
    const existing = await statImpl(partitionDir);
    if (!existing || existing.isSymbolicLink() || await hasReparsePoint(partitionDir) || !existing.isDirectory()) {
      throw new Error(`windows_upload_reparse_point_refused:${partitionDir}`);
    }
    if (!(await verifyFinalPath(partitionDir))) {
      throw new Error(`windows_upload_reparse_point_refused:${partitionDir}`);
    }
    const existingParentCheck = await verifyParentAcl(partitionDir);
    if (!existingParentCheck.ok) {
      throw new Error(`windows_upload_untrusted_existing_parent:${existingParentCheck.reason}`);
    }
  };

  const verifyAndSecureExistingUserDir = async (): Promise<void> => {
    const existing = await statImpl(userUploadDir);
    if (!existing || existing.isSymbolicLink() || await hasReparsePoint(userUploadDir) || !existing.isDirectory()) {
      throw new Error(`windows_upload_reparse_point_refused:${userUploadDir}`);
    }
    if (!(await verifyFinalPath(userUploadDir))) {
      throw new Error(`windows_upload_reparse_point_refused:${userUploadDir}`);
    }
    const existingOwner = await verifyUserOwner(userUploadDir);
    if (existingOwner !== null && !REQUIRED_SIDS.includes(existingOwner)) {
      throw new Error(`windows_upload_untrusted_existing_user_dir:${existingOwner}`);
    }
    await applyAcl(userUploadDir, userSid);
  };

  // Step 1: Walk ancestors from volume root down to ProgramData before inspecting/creating partitionDir.
  await assertNoReparsePointsFromRoot(win32.dirname(partitionDir), { ...deps, statImpl, hasReparsePoint }, { requireAllExist: true });

  // Step 2: Secure/verify partitionDir strictly BEFORE creating or touching any <userSid> subdirectory.
  // If creation loses a race (EEXIST / ERROR_ALREADY_EXISTS), NEVER overwrite security before verifying trust!
  const existingPartition = await statImpl(partitionDir);
  if (existingPartition) {
    await verifyUntakenExistingPartition();
  } else {
    let createdPartition = false;
    if (!deps.mkdirImpl && !deps.applyParentAcl && process.platform === 'win32') {
      createdPartition = createProtectedDirAtomicallyViaDotNet(partitionDir);
      if (!createdPartition) {
        await verifyUntakenExistingPartition();
      }
    } else {
      try {
        await mkdirImpl(partitionDir);
        createdPartition = true;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== 'EEXIST') throw err;
        await verifyUntakenExistingPartition();
      }
      if (createdPartition) {
        const created = await statImpl(partitionDir);
        if (!created || created.isSymbolicLink() || await hasReparsePoint(partitionDir) || !created.isDirectory()) {
          throw new Error(`windows_upload_reparse_point_refused:${partitionDir}`);
        }
        await applyParentAcl(partitionDir);
      }
    }
    if (createdPartition) {
      if (await hasReparsePoint(partitionDir) || !(await verifyFinalPath(partitionDir))) {
        throw new Error(`windows_upload_reparse_point_refused:${partitionDir}`);
      }
      const createdParentCheck = await verifyParentAcl(partitionDir);
      if (!createdParentCheck.ok) {
        throw new Error(`windows_upload_parent_acl_insecure:${createdParentCheck.reason}`);
      }
    }
  }

  // Step 3: Only after partitionDir is verified safe, create/verify <userSid> subdirectory.
  const existingUserDir = await statImpl(userUploadDir);
  if (existingUserDir) {
    await verifyAndSecureExistingUserDir();
  } else {
    let createdUserDir = false;
    if (!deps.mkdirImpl && !deps.applyAcl && process.platform === 'win32') {
      createdUserDir = createProtectedDirAtomicallyViaDotNet(userUploadDir, userSid);
      if (!createdUserDir) {
        await verifyAndSecureExistingUserDir();
      }
    } else {
      try {
        await mkdirImpl(userUploadDir);
        createdUserDir = true;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== 'EEXIST') throw err;
        await verifyAndSecureExistingUserDir();
      }
      if (createdUserDir) {
        const created = await statImpl(userUploadDir);
        if (!created || created.isSymbolicLink() || await hasReparsePoint(userUploadDir) || !created.isDirectory()) {
          throw new Error(`windows_upload_reparse_point_refused:${userUploadDir}`);
        }
        await applyAcl(userUploadDir, userSid);
      }
    }
  }

  if (await hasReparsePoint(userUploadDir) || !(await verifyFinalPath(userUploadDir))) {
    throw new Error(`windows_upload_reparse_point_refused:${userUploadDir}`);
  }
  const aclCheck = await verifyAcl(userUploadDir, userSid);
  if (!aclCheck.ok) {
    throw new Error(`windows_upload_acl_insecure:${aclCheck.reason}`);
  }
  return userUploadDir;
}

/**
 * Evaluate a published file's ACL inside `%ProgramData%\imcodes-node-uploads\<userSid>`.
 * Inherited ACEs from `<userSid>` are allowed when valid, while any write/delete/ACL/owner
 * right for `<userSid>` or any unauthorized SID fails closed.
 */
export function evaluatePublishedFileAclReport(report: AclReport, userSid: string): AclCheckResult {
  if (!isValidWindowsUserSid(userSid)) {
    return { ok: false, reason: `invalid_user_sid:${String(userSid)}`, report };
  }
  if (report.owner !== null && !REQUIRED_SIDS.includes(report.owner)) {
    return { ok: false, reason: `unauthorized_owner:${report.owner}`, report };
  }
  for (const wantSid of REQUIRED_SIDS) {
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
  const userEntries = report.principals.filter((p) => p.sid === userSid);
  const userAllowed = userEntries.filter((p) => p.isAllow).reduce((mask, p) => mask | p.rights, 0) >>> 0;
  const userDenied = userEntries.filter((p) => !p.isAllow).reduce((mask, p) => mask | p.rights, 0) >>> 0;
  if ((userDenied & WINDOWS_USER_READ_EXECUTE) !== 0) {
    return { ok: false, reason: `required_right_denied:${userSid}`, report };
  }
  if ((userAllowed & WINDOWS_USER_READ_EXECUTE) !== WINDOWS_USER_READ_EXECUTE) {
    return { ok: false, reason: `missing_read_execute:${userSid}`, report };
  }
  const extraUserBits = (userAllowed & ~WINDOWS_USER_READ_EXECUTE) >>> 0;
  if (extraUserBits !== 0) {
    return { ok: false, reason: `excessive_user_rights:${userSid}:0x${extraUserBits.toString(16)}`, report };
  }
  const allowedSet = new Set([...REQUIRED_SIDS, userSid]);
  for (const p of report.principals) {
    if (allowedSet.has(p.sid)) continue;
    if (p.isAllow && p.rights !== 0) {
      return { ok: false, reason: `unauthorized_allow:${p.sid}:0x${p.rights.toString(16)}`, report };
    }
  }
  return { ok: true, reason: 'ok', report };
}

export type PublishedFileAclHook = (filePath: string, userSid: string) => AclCheckResult | Promise<AclCheckResult>;

export interface WindowsPublishFileDeps {
  applyFileAcl?: (filePath: string, userSid: string) => void | Promise<void>;
  verifyFileAcl?: PublishedFileAclHook;
}

let activePublishedFileVerifierForTests: PublishedFileAclHook | null = null;

export function __setWindowsPublishedFileVerifierForTests(verifier: PublishedFileAclHook | null): void {
  activePublishedFileVerifierForTests = verifier;
}

export function extractUserSidFromUploadPath(targetPath: string): string | null {
  const normalized = targetPath.replaceAll('/', '\\');
  const parts = normalized.split('\\').filter(Boolean);
  const idx = parts.findIndex((seg) => seg.toLowerCase() === WINDOWS_UPLOADS_PARTITION_NAME);
  if (idx < 0 || idx + 1 >= parts.length) return null;
  const candidate = parts[idx + 1];
  return isValidWindowsUserSid(candidate) ? candidate : null;
}

const EFFECTIVE_FILE_ACL_QUERY_BODY = `
$a = Get-Acl -LiteralPath $p -ErrorAction Stop
function Get-Rights {
  param([System.Security.AccessControl.AuthorizationRuleCollection]$rules)
  $out = New-Object System.Collections.Generic.List[Object]
  foreach ($r in $rules) {
    $rights = 0
    $t = $r.AccessControlType.ToString()
    $isAllow = ($t -eq 'Allow')
    $inherit = $r.IsInherited
    $type = $r.GetType().Name
    if ($type -eq 'FileSystemAccessRule') { $rights = [int]$r.FileSystemRights }
    elseif ($type -eq 'GenericAccessRule') {
      $flags = [int]$r.FileSystemRights
      if (($flags -band 0x10000000) -ne 0) { $rights = $rights -bor 0x1f01ff }
      if (($flags -band 0x80000000) -ne 0) { $rights = $rights -bor 0x120089 }
      if (($flags -band 0x40000000) -ne 0) { $rights = $rights -bor 0x100116 }
      if (($flags -band 0x20000000) -ne 0) { $rights = $rights -bor 0x1200a0 }
    }
    else { throw "unsupported ACL rule type: $type" }
    $out.Add(@{
      sid = [Security.Principal.SecurityIdentifier]::new($r.IdentityReference.Value).Value
      isAllow = $isAllow
      inherited = $inherit
      rights = $rights
    })
  }
  , $out
}
[pscustomobject]@{
  path = $p
  owner = $a.GetOwner([Security.Principal.SecurityIdentifier]).Value
  protectedDacl = $a.AreAccessRulesProtected
  principals = Get-Rights -rules $a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
} | ConvertTo-Json -Depth 6 -Compress
`.trim();

/**
 * Build the effective (explicit + inherited) file ACL query script without `String.replace`
 * or raw path interpolation: passes via `$env:IMCODES_WIN_TARGET_PATH` when omitted, or
 * decodes pure ASCII UTF-8 Base64 when a literal path is embedded for offline/test inspection.
 */
export function buildEffectiveFileAclQueryScript(filePath?: string): string {
  const pathBinding = filePath === undefined
    ? '$p = $env:IMCODES_WIN_TARGET_PATH'
    : `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(filePath, 'utf8').toString('base64')}'))`;
  return `$ErrorActionPreference = 'Stop'\n${pathBinding}\n${EFFECTIVE_FILE_ACL_QUERY_BODY}`;
}

/** Read effective (both explicit and inherited) DACL ACEs for uploaded files under `<userSid>`. */
export function readEffectiveFileAcl(filePath: string): AclReport {
  return parseAclJson(runPowerShell(buildEffectiveFileAclQueryScript(), { IMCODES_WIN_TARGET_PATH: filePath }));
}

export function isPathInsideUploadServiceRoot(targetPath: string, serviceDir: string): boolean {
  const rel = relative(resolve(serviceDir), resolve(targetPath));
  return Boolean(rel && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel));
}

export async function verifyWindowsPublishedFileAcl(
  filePath: string,
  userSid?: string,
  deps: WindowsPublishFileDeps = {},
): Promise<boolean> {
  const sid = userSid ?? extractUserSidFromUploadPath(filePath);
  if (activePublishedFileVerifierForTests) {
    if (!sid) return false;
    const res = await activePublishedFileVerifierForTests(filePath, sid);
    return res.ok;
  }
  if (deps.verifyFileAcl) {
    if (!sid) return false;
    const res = await deps.verifyFileAcl(filePath, sid);
    return res.ok;
  }
  if (process.platform !== 'win32') return true;
  if (!sid) return false;
  const res = evaluatePublishedFileAclReport(readEffectiveFileAcl(filePath), sid);
  return res.ok;
}

/**
 * Publish a staged upload file from a service-private root into a destination permission root.
 *
 * Cross-root `rename` on same-volume NTFS preserves the source security descriptor
 * (SYSTEM + Administrators only), leaving the interactive user unable to read the file.
 * Instead, always create a fresh short-named sibling file exclusively inside the destination
 * directory, enforce/verify `<userSid>:RX` on the new file, atomically rename within the
 * destination directory, verify again, and only then unlink the private staged copy.
 */
export async function publishWindowsCrossRootFile(
  srcPath: string,
  destPath: string,
  deps: WindowsPublishFileDeps = {},
): Promise<void> {
  const destDir = dirname(resolve(destPath));
  await mkdir(destDir, { recursive: true });
  const siblingTemp = join(destDir, `.imcodes-${randomBytes(12).toString('hex')}.tmp`);
  let publishedDest = false;
  try {
    await copyFile(srcPath, siblingTemp, fsConstants.COPYFILE_EXCL);
    const handle = await open(siblingTemp, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const sid = extractUserSidFromUploadPath(destPath);
    if (sid) {
      if (deps.applyFileAcl) {
        await deps.applyFileAcl(siblingTemp, sid);
      } else if (process.platform === 'win32') {
        applyProtectedFileAclViaDotNet(siblingTemp, sid);
      }
      const okTemp = await verifyWindowsPublishedFileAcl(siblingTemp, sid, deps);
      if (!okTemp) {
        throw new Error(`windows_upload_file_acl_insecure:${siblingTemp}`);
      }
    }
    await rename(siblingTemp, destPath);
    publishedDest = true;
    const finalStat = await lstat(destPath);
    if (finalStat.isSymbolicLink() || !finalStat.isFile()) {
      throw new Error(`windows_upload_reparse_point_refused:${destPath}`);
    }
    if (sid) {
      const okFinal = await verifyWindowsPublishedFileAcl(destPath, sid, deps);
      if (!okFinal) {
        throw new Error(`windows_upload_file_acl_insecure:${destPath}`);
      }
    }
    await unlink(srcPath).catch(() => {});
  } catch (err) {
    await unlink(siblingTemp).catch(() => {});
    if (publishedDest) {
      await unlink(destPath).catch(() => {});
    }
    throw err;
  }
}

/**
 * Re-validate an existing Windows upload root (from persistence or worker registration)
 * before trusting it for delete, recovery, download, or TTL cleanup.
 */
export async function verifyWindowsUploadRootPath(
  rootPath: string,
  deps: WindowsUploadRootDeps = {},
): Promise<boolean> {
  try {
    const normalized = win32.normalize(rootPath).replace(/[\\/]+$/u, '');
    const userSid = win32.basename(normalized);
    if (!isValidWindowsUserSid(userSid)) return false;
    const expected = resolveWindowsUserUploadPath(userSid, deps.env ?? process.env);
    if (normalized.toLowerCase() !== expected.toLowerCase()) return false;

    const statImpl = deps.statImpl ?? (async (p: string) => lstat(p).catch(() => null));
    const hasReparsePoint = deps.hasReparsePoint ?? ((p: string) => hasReparsePointDefault(p, statImpl));
    const verifyParentAcl = deps.verifyParentAcl ?? ((p: string) => evaluateAclReport(readCredentialDirAcl(p)));
    const verifyAcl = deps.verifyAcl ?? ((p: string, sid: string) => evaluateUploadDirAclReport(readCredentialDirAcl(p), sid));
    const verifyFinalPath = deps.verifyFinalPath ?? ((p: string) => verifyFinalPathDefault(p));

    await assertNoReparsePointsFromRoot(expected, { ...deps, statImpl, hasReparsePoint }, { requireAllExist: true });
    if (!(await verifyFinalPath(win32.dirname(expected)))) return false;
    if (!(await verifyFinalPath(expected))) return false;
    const parentCheck = await verifyParentAcl(win32.dirname(expected));
    if (!parentCheck.ok) return false;
    const aclCheck = await verifyAcl(expected, userSid);
    return aclCheck.ok;
  } catch {
    return false;
  }
}

/**
 * Verify a POSIX or Windows path inside a test or runtime directory has no symlink segments
 * after its canonical base directory (e.g. canonicalized `tmpdir()`).
 */
export async function verifyDirChainNoSymlinks(targetPath: string, baseBoundary?: string): Promise<boolean> {
  try {
    if (process.platform === 'win32' && WINDOWS_DRIVE_ABS_RE.test(targetPath)) {
      await assertNoReparsePointsFromRoot(targetPath, {}, { requireAllExist: true });
      return true;
    }
    const resolvedTarget = posix.resolve(targetPath);
    const resolvedBoundary = posix.resolve(baseBoundary ?? tmpdir());
    const startAtBoundary = resolvedTarget.startsWith(`${resolvedBoundary}/`);
    let cur = startAtBoundary ? resolvedBoundary : '/';
    const tail = (startAtBoundary ? resolvedTarget.slice(resolvedBoundary.length + 1) : resolvedTarget.slice(1))
      .split('/')
      .filter(Boolean);
    for (const seg of tail) {
      cur = posix.join(cur, seg);
      const segStat = await lstat(cur).catch(() => null);
      if (!segStat || segStat.isSymbolicLink() || !segStat.isDirectory()) return false;
    }
    const finalStat = await lstat(resolvedTarget).catch(() => null);
    return Boolean(finalStat && !finalStat.isSymbolicLink() && finalStat.isDirectory());
  } catch {
    return false;
  }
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

  return ensureWindowsUserUploadDirSecured(principal.sid, deps);
}
