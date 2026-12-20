import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EDGE_TARGETS,
  assertWindowsBinaryHasNoDynamicCrtImports,
  buildEncodedRustflagsForTriple,
  detectHostTargetKey,
  listPeImportDlls,
} from '../../scripts/build-edge-node.mjs';
import { canHostExecuteEdgeTarget } from '../../scripts/controlled-node-edge-targets.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function buildSyntheticPe({
  pe64 = true,
  imports = [],
  delayImports = [],
}: {
  pe64?: boolean;
  imports?: string[];
  delayImports?: string[];
}): Buffer {
  // Layout:
  // 0x000..0x080: DOS header (e_lfanew = 0x80)
  // 0x080..0x098: PE\0\0 + COFF Header (20 bytes)
  // 0x098..OptEnd: Optional Header (PE32=224 bytes, PE32+=240 bytes)
  // OptEnd..+40: 1 Section Header (.rdata at VA=0x1000, RawOffset=0x200)
  // 0x200..: .rdata contents (import descriptors + delay descriptors + DLL ASCII names)
  const eLfanew = 0x80;
  const optSize = pe64 ? 240 : 224;
  const optOff = eLfanew + 24;
  const numRvaOffset = pe64 ? 108 : 92;
  const dataDirOff = optOff + numRvaOffset + 4;
  const secOff = optOff + optSize;
  const secRaw = 0x200;
  const secVa = 0x1000;

  // Prepare .rdata payload at relative offset 0..
  let cursor = 0;
  const alloc = (size: number) => {
    const start = cursor;
    cursor += size;
    return start;
  };

  let importRva = 0;
  const importDescSize = imports.length > 0 ? (imports.length + 1) * 20 : 0;
  const importDescOff = importDescSize > 0 ? alloc(importDescSize) : 0;
  if (imports.length > 0) importRva = secVa + importDescOff;

  let delayRva = 0;
  const delayDescSize = delayImports.length > 0 ? (delayImports.length + 1) * 32 : 0;
  const delayDescOff = delayDescSize > 0 ? alloc(delayDescSize) : 0;
  if (delayImports.length > 0) delayRva = secVa + delayDescOff;

  const stringInfos: Array<{ off: number; rva: number; bytes: Buffer }> = [];
  const allocString = (name: string) => {
    const bytes = Buffer.from(`${name}\0`, 'utf8');
    const off = alloc(bytes.length);
    const rva = secVa + off;
    stringInfos.push({ off, rva, bytes });
    return rva;
  };

  const importNameRvas = imports.map((dll) => allocString(dll));
  const delayNameRvas = delayImports.map((dll) => allocString(dll));

  const rdataSize = Math.max(0x200, ((cursor + 0x1ff) >> 9) << 9);
  const totalSize = secRaw + rdataSize;
  const buf = Buffer.alloc(totalSize);

  // DOS header
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(eLfanew, 0x3c);

  // PE signature + COFF header
  buf.writeUInt32LE(0x00004550, eLfanew);
  buf.writeUInt16LE(pe64 ? 0x8664 : 0x014c, eLfanew + 4); // Machine
  buf.writeUInt16LE(1, eLfanew + 6); // NumberOfSections
  buf.writeUInt16LE(optSize, eLfanew + 20); // SizeOfOptionalHeader

  // Optional header
  buf.writeUInt16LE(pe64 ? 0x020b : 0x010b, optOff);
  buf.writeUInt32LE(16, optOff + numRvaOffset);
  if (importRva !== 0) {
    buf.writeUInt32LE(importRva, dataDirOff + 1 * 8);
    buf.writeUInt32LE(importDescSize, dataDirOff + 1 * 8 + 4);
  }
  if (delayRva !== 0) {
    buf.writeUInt32LE(delayRva, dataDirOff + 13 * 8);
    buf.writeUInt32LE(delayDescSize, dataDirOff + 13 * 8 + 4);
  }

  // Section header (.rdata)
  Buffer.from('.rdata\0\0').copy(buf, secOff);
  buf.writeUInt32LE(rdataSize, secOff + 8); // VirtualSize
  buf.writeUInt32LE(secVa, secOff + 12); // VirtualAddress
  buf.writeUInt32LE(rdataSize, secOff + 16); // SizeOfRawData
  buf.writeUInt32LE(secRaw, secOff + 20); // PointerToRawData

  // Write descriptors + strings
  for (let i = 0; i < importNameRvas.length; i += 1) {
    const desc = secRaw + importDescOff + i * 20;
    buf.writeUInt32LE(importNameRvas[i]!, desc + 12);
    buf.writeUInt32LE(secVa + 0x10, desc + 16); // non-zero FirstThunk
  }
  for (let i = 0; i < delayNameRvas.length; i += 1) {
    const desc = secRaw + delayDescOff + i * 32;
    buf.writeUInt32LE(1, desc); // grAttrs = dlattrRva
    buf.writeUInt32LE(delayNameRvas[i]!, desc + 4); // szName RVA
  }
  for (const s of stringInfos) {
    s.bytes.copy(buf, secRaw + s.off);
  }
  return buf;
}

describe('build-edge-node Windows static CRT + PE import guard', () => {
  it('configures static CRT for x86_64-pc-windows-msvc in .cargo/config.toml and buildEncodedRustflagsForTriple', () => {
    const cargoConfig = readFileSync(join(REPO_ROOT, '.cargo', 'config.toml'), 'utf8');
    expect(cargoConfig).toContain('[target.x86_64-pc-windows-msvc]');
    expect(cargoConfig).toContain('target-feature=+crt-static');
    expect(cargoConfig).toContain('[target.armv7-unknown-linux-musleabihf]');
    expect(cargoConfig).toContain('linker = "arm-linux-gnueabihf-gcc"');
    expect(EDGE_TARGETS['linux-armv7']).toEqual({
      fileName: 'imcodes-edge-linux-armv7',
      os: 'linux',
      arch: 'armv7',
      rustTriples: ['armv7-unknown-linux-musleabihf'],
      binName: 'imcodes-edge',
    });
    expect(detectHostTargetKey('win32', 'arm64')).toBe('win-x64');
    expect(detectHostTargetKey('win32', 'x64')).toBe('win-x64');
    expect(detectHostTargetKey('darwin', 'arm64')).toBe('macos');
    expect(detectHostTargetKey('darwin', 'x64')).toBe('macos');
    expect(detectHostTargetKey('linux', 'x64')).toBe('linux-x64');
    expect(detectHostTargetKey('linux', 'arm64')).toBe('linux-arm64');
    expect(detectHostTargetKey('linux', 'arm')).toBe('linux-armv7');
    expect(detectHostTargetKey('linux', 'armv7')).toBe('linux-armv7');
    expect(detectHostTargetKey('linux', 'riscv64')).toBeNull();
    expect(detectHostTargetKey('freebsd', 'x64')).toBeNull();

    expect(canHostExecuteEdgeTarget(EDGE_TARGETS['win-x64'], 'win32', 'arm64')).toBe(true);
    expect(canHostExecuteEdgeTarget(EDGE_TARGETS['linux-x64'], 'win32', 'arm64')).toBe(false);
    expect(canHostExecuteEdgeTarget(EDGE_TARGETS['linux-x64'], 'freebsd', 'x64')).toBe(false);
    expect(canHostExecuteEdgeTarget(EDGE_TARGETS['linux-armv7'], 'linux', 'x64')).toBe(false);
    expect(canHostExecuteEdgeTarget(EDGE_TARGETS['linux-armv7'], 'linux', 'arm')).toBe(true);
    expect(canHostExecuteEdgeTarget(EDGE_TARGETS.macos, 'darwin', 'arm64')).toBe(true);

    const winFlags = buildEncodedRustflagsForTriple('x86_64-pc-windows-msvc', {
      repoRoot: '/repo',
      cargoHome: '/cargo-home',
      existingEncodedRustflags: '-C\x1flink-arg=/DEBUG',
    }).split('\x1f');
    expect(winFlags).toContain('--remap-path-prefix=/repo=/src');
    expect(winFlags).toContain('--remap-path-prefix=/cargo-home=/cargo');
    expect(winFlags).toContain('link-arg=/DEBUG');
    expect(winFlags.join(' ')).toContain('-C target-feature=+crt-static');

    const defaultArmv7Flags = buildEncodedRustflagsForTriple('armv7-unknown-linux-musleabihf', {
      repoRoot: '/repo',
      cargoHome: '/cargo-home',
      existingEncodedRustflags: '',
      armv7TargetRustflags: '',
    }).split('\x1f');
    expect(defaultArmv7Flags.join(' ')).not.toContain('link-self-contained=no');

    const zigArmv7Flags = buildEncodedRustflagsForTriple('armv7-unknown-linux-musleabihf', {
      repoRoot: '/repo',
      cargoHome: '/cargo-home',
      existingEncodedRustflags: '',
      armv7TargetRustflags: '-C link-self-contained=no',
    }).split('\x1f');
    expect(zigArmv7Flags.join(' ')).toContain('-C link-self-contained=no');

    // Does not duplicate crt-static if user already supplied it
    const dedupWinFlags = buildEncodedRustflagsForTriple('x86_64-pc-windows-msvc', {
      repoRoot: '/repo',
      cargoHome: '/cargo-home',
      existingEncodedRustflags: '-C\x1ftarget-feature=+crt-static',
    }).split('\x1f');
    expect(dedupWinFlags.filter((f) => f === 'target-feature=+crt-static')).toHaveLength(1);

    // Non-MSVC targets must NOT receive +crt-static
    for (const triple of [
      'x86_64-unknown-linux-musl',
      'aarch64-unknown-linux-musl',
      'armv7-unknown-linux-musleabihf',
      'aarch64-apple-darwin',
      'x86_64-apple-darwin',
    ]) {
      const flags = buildEncodedRustflagsForTriple(triple, {
        repoRoot: '/repo',
        cargoHome: '/cargo-home',
        existingEncodedRustflags: '',
      });
      expect(flags).not.toContain('crt-static');
      expect(flags).toContain('--remap-path-prefix=/repo=/src');
    }
  });

  it('accepts Win32/UCRT imports and rejects dynamic MSVC runtime DLLs in PE32+ and PE32 headers', () => {
    const cleanPe64 = buildSyntheticPe({
      pe64: true,
      imports: ['KERNEL32.dll', 'ADVAPI32.dll', 'WS2_32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'ucrtbase.dll'],
    });
    expect(listPeImportDlls(cleanPe64)).toEqual([
      'KERNEL32.dll',
      'ADVAPI32.dll',
      'WS2_32.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll',
      'ucrtbase.dll',
    ]);
    expect(() => assertWindowsBinaryHasNoDynamicCrtImports(cleanPe64, 'imcodes-edge.exe')).not.toThrow();

    for (const forbidden of [
      'VCRUNTIME140.dll',
      'vcruntime140_1.dll',
      'vcruntime140_threads.dll',
      'MSVCP140.dll',
      'msvcp140_atomic_wait.dll',
      'msvcp140_codecvt_ids.dll',
      'concrt140.dll',
    ]) {
      const badPe = buildSyntheticPe({
        pe64: true,
        imports: ['KERNEL32.dll', forbidden],
      });
      expect(() => assertWindowsBinaryHasNoDynamicCrtImports(badPe, 'imcodes-edge.exe')).toThrow(
        new RegExp(forbidden.replace('.', '\\.'), 'i'),
      );
    }

    // Also catches delay-loaded VCRUNTIME140.dll and PE32 (32-bit) headers cleanly
    const delayBadPe32 = buildSyntheticPe({
      pe64: false,
      imports: ['KERNEL32.dll'],
      delayImports: ['VCRUNTIME140.dll'],
    });
    expect(() => assertWindowsBinaryHasNoDynamicCrtImports(delayBadPe32, 'imcodes-edge.exe')).toThrow(
      /VCRUNTIME140\.dll/i,
    );

    expect(() => listPeImportDlls(Buffer.from('not-a-pe'))).toThrow(/Invalid PE/);
  });
});
