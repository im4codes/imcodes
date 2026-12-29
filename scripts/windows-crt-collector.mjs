#!/usr/bin/env node
/**
 * Shared MSVC 2015–2022 VC++ CRT redistributable discovery, PE Machine
 * verification, and allowlist staging helpers for Windows PC App and standalone
 * `daemon-runtime` builds.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { WINDOWS_CRT_DLL_FILENAMES } from '../shared/windows-crt-dlls.ts';

export const REQUIRED_WIN_CRT_DLLS = [...WINDOWS_CRT_DLL_FILENAMES];

const DEBUG_WIN_CRT_DLL_RE = /^(?:vcruntime|msvcp|concrt|vccorlib)\d+(?:d(?=[_.])|_[a-z0-9_]*d(?=[_.])).*\.dll$/i;

export function isDisallowedWinRuntimeDll(name) {
  const lower = String(name || '').toLowerCase();
  if (lower === 'directml.debug.dll') return true;
  if (DEBUG_WIN_CRT_DLL_RE.test(lower)) return true;
  return false;
}

export function inspectRegularFile(filePath) {
  if (!existsSync(filePath)) {
    return { exists: false, isFile: false, size: 0 };
  }
  const st = statSync(filePath);
  const isFile = st.isFile();
  return { exists: true, isFile, size: isFile ? st.size : 0 };
}

function listNonDebugCrtSubdirs(archDir) {
  if (!archDir || !existsSync(archDir)) return [];
  try {
    return readdirSync(archDir)
      .filter((name) => /^microsoft\.vc\d*\.crt$/i.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((name) => join(archDir, name));
  } catch {
    return [];
  }
}

function listMsvcRedistVersionDirs(msvcRedistRoot) {
  if (!msvcRedistRoot || !existsSync(msvcRedistRoot)) return [];
  try {
    return readdirSync(msvcRedistRoot)
      .filter((name) => !/debug/i.test(name) && /^\d+(?:\.\d+)*$/.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((name) => join(msvcRedistRoot, name));
  } catch {
    return [];
  }
}

/**
 * Resolve candidate directories containing MSVC VC++ CRT redistributable DLLs
 * for `arch` (`x64` or `arm64`), preferring:
 *   1. `env.IMCODES_WIN_VCREDIST_DIR`
 *   2. `env.VCToolsRedistDir` (`<arch>/Microsoft.VC*.CRT`)
 *   3. `vswhere.exe` discovery (`VC/Redist/MSVC/<version>/<arch>/Microsoft.VC*.CRT`)
 *   4. Windows `SystemRoot\System32` fallback (for `x64` on `x64` Windows hosts only)
 */
export function resolveWinVcRedistDirs({
  arch = 'x64',
  env = process.env,
  execFn = execFileSync,
  hostPlatform = process.platform,
  hostArch = process.arch,
} = {}) {
  const targetArch = arch === 'arm64' ? 'arm64' : 'x64';
  const candidates = [];
  const seen = new Set();
  const pushDir = (dir) => {
    if (!dir) return;
    const trimmed = String(dir).trim();
    if (!trimmed) return;
    const key = hostPlatform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  const overrideDir = env.IMCODES_WIN_VCREDIST_DIR?.trim();
  if (overrideDir) {
    pushDir(overrideDir);
    for (const crtDir of listNonDebugCrtSubdirs(join(overrideDir, targetArch))) {
      pushDir(crtDir);
    }
    for (const crtDir of listNonDebugCrtSubdirs(overrideDir)) {
      pushDir(crtDir);
    }
  }

  const vcToolsRedistDir = env.VCToolsRedistDir?.trim();
  if (vcToolsRedistDir) {
    for (const crtDir of listNonDebugCrtSubdirs(join(vcToolsRedistDir, targetArch))) {
      pushDir(crtDir);
    }
  }

  const programFilesX86 = env['ProgramFiles(x86)']?.trim() || env.ProgramFiles?.trim();
  if (programFilesX86) {
    const vswherePath = join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    if (existsSync(vswherePath)) {
      try {
        const raw = String(
          execFn(vswherePath, ['-all', '-products', '*', '-property', 'installationPath'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env,
          }) ?? '',
        );
        for (const line of raw.split(/\r?\n/)) {
          const installPath = line.trim();
          if (!installPath) continue;
          const msvcRedistRoot = join(installPath, 'VC', 'Redist', 'MSVC');
          for (const versionDir of listMsvcRedistVersionDirs(msvcRedistRoot)) {
            for (const crtDir of listNonDebugCrtSubdirs(join(versionDir, targetArch))) {
              pushDir(crtDir);
            }
          }
        }
      } catch {
        // Gracefully ignore missing/unreadable/failing vswhere.exe.
      }
    }
  }

  // Never mix host x64 System32 CRT DLLs into an arm64 package.
  if (hostPlatform === 'win32' && targetArch === 'x64' && hostArch === 'x64') {
    const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim();
    if (systemRoot) {
      pushDir(join(systemRoot, 'System32'));
    }
  }

  return candidates;
}

const PE_MACHINE_AMD64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;
const PE_MACHINE_ARM64EC = 0xa641;

/**
 * Read the PE COFF header Machine field (uint16 LE) without loading the full binary.
 * Returns `null` when the file is unreadable or not a valid PE image.
 */
export function readPeMachine(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const dosHeader = Buffer.alloc(0x40);
    if (readSync(fd, dosHeader, 0, dosHeader.length, 0) < dosHeader.length) {
      return null;
    }
    if (dosHeader[0] !== 0x4d || dosHeader[1] !== 0x5a) {
      return null;
    }
    const peOffset = dosHeader.readUInt32LE(0x3c);
    if (peOffset < 0x40) {
      return null;
    }
    const peHeader = Buffer.alloc(6);
    if (readSync(fd, peHeader, 0, peHeader.length, peOffset) < peHeader.length) {
      return null;
    }
    if (
      peHeader[0] !== 0x50
      || peHeader[1] !== 0x45
      || peHeader[2] !== 0x00
      || peHeader[3] !== 0x00
    ) {
      return null;
    }
    return peHeader.readUInt16LE(4);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }
}

export function collectRequiredWinCrtDlls(sourceDirs, destDir, existingLower = new Set(), options = {}) {
  const { arch = null, strictPeDirs = null } = options;
  const expectedMachines = arch === 'arm64'
    ? new Set([PE_MACHINE_ARM64, PE_MACHINE_ARM64EC])
    : arch === 'x64'
      ? new Set([PE_MACHINE_AMD64])
      : null;
  const strictSet = strictPeDirs ? new Set(strictPeDirs.filter(Boolean).map((d) => resolve(d))) : null;
  const canonicalByLower = new Map(REQUIRED_WIN_CRT_DLLS.map((name) => [name.toLowerCase(), name]));
  const seen = new Set(existingLower);
  const copied = [];
  for (const dir of sourceDirs) {
    if (!dir || !existsSync(dir)) continue;
    const requireVerifiedPe = strictSet?.has(resolve(dir)) ?? false;
    let entries;
    try {
      entries = readdirSync(dir).sort((a, b) => a.localeCompare(b, 'en'));
    } catch {
      continue;
    }
    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (isDisallowedWinRuntimeDll(lower)) continue;
      const canonical = canonicalByLower.get(lower);
      if (!canonical || seen.has(lower)) continue;
      const srcPath = join(dir, entry);
      const info = inspectRegularFile(srcPath);
      if (!info.isFile || info.size <= 0) continue;
      if (expectedMachines) {
        const machine = readPeMachine(srcPath);
        if (machine === null) {
          if (requireVerifiedPe) continue;
        } else if (!expectedMachines.has(machine)) {
          continue;
        }
      }
      seen.add(lower);
      const destDll = join(destDir, canonical);
      if (resolve(srcPath) !== resolve(destDll)) {
        cpSync(srcPath, destDll);
      }
      copied.push(destDll);
    }
  }
  return copied;
}
