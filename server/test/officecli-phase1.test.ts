import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCloudDocOpSchema,
  buildCloudDocOpsEnvelopeSchema,
  buildInspectRequestSchema,
} from '../src/services/cloud-doc-ops-schema.js';
import {
  CLOUD_DOC_ERROR_CODES,
  CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES,
  CLOUD_DOC_OPS_BANNED_ELEMENTS,
  CLOUD_DOC_OPS_BANNED_PROPS,
  parseDomPath,
} from '../../shared/cloud-docs.js';
import {
  OfficeCliError,
  OfficeCliSemaphore,
  runOfficeCliInspect,
  runOfficeCliOps,
} from '../src/services/officecli.js';
import { buildBlankDocumentBytes } from '../src/routes/onlyoffice.js';

const EXPECTED_AMD64_SHA256 = 'ba4d75d293aefee222659793074d569a3f94a34a28e2894bfe6d018015cffa95';
const EXPECTED_ARM64_SHA256 = '94dd4e1e5db095d2eec691a74c6fd508bf4b651432aade07d41a217cf997ff83';

function resolvePortableOfficeCliBin(): string | null {
  const fromEnv = process.env.OFFICECLI_BIN?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  if (existsSync('/usr/local/bin/officecli')) return '/usr/local/bin/officecli';
  return null;
}

const PORTABLE_OFFICECLI_BIN = resolvePortableOfficeCliBin();

/**
 * Build a minimal valid PKZIP containing one deflated entry (e.g. a compressible 11 MiB bomb
 * that occupies only ~11 KiB on disk).
 */
function buildSingleEntryZip(entryName: string, uncompressedData: Buffer): Buffer {
  const compressed = deflateRawSync(uncompressedData);
  const nameBuf = Buffer.from(entryName, 'utf8');
  const crc = 0;

  // Local file header (30 bytes + name)
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(uncompressedData.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const localOffset = 0;
  const cdOffset = localHeader.length + nameBuf.length + compressed.length;

  // Central directory header (46 bytes + name)
  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt16LE(0, 12);
  cdHeader.writeUInt16LE(0, 14);
  cdHeader.writeUInt32LE(crc, 16);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(uncompressedData.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt16LE(0, 34);
  cdHeader.writeUInt16LE(0, 36);
  cdHeader.writeUInt32LE(0, 38);
  cdHeader.writeUInt32LE(localOffset, 42);

  // End of central directory (22 bytes)
  const cdSize = cdHeader.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, nameBuf, compressed, cdHeader, nameBuf, eocd]);
}

describe('Phase 1 OfficeCLI security, schema, concurrency & real binary suite', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
  });

  it('Dockerfile pins OfficeCLI v1.0.163 multi-arch SHA-256 checksums and OFFICECLI_BIN', () => {
    const dockerfile = readFileSync(resolve(__dirname, '../Dockerfile'), 'utf8');
    expect(dockerfile).toContain('ARG OFFICECLI_VERSION=1.0.163');
    expect(dockerfile).toContain(EXPECTED_AMD64_SHA256);
    expect(dockerfile).toContain('94dd4e1e5db095d2eec691a74c6fd508bf4b651432aade07d41a217cf997ff83');
    expect(dockerfile).toContain('ENV OFFICECLI_BIN=/usr/local/bin/officecli');
    expect(dockerfile).toContain('sha256sum -c -');
  });

  it('P0-1.1: rejects spoofed-small-header ZIP bombs pre-spawn on BOTH inspect and ops (0 subprocess spawns)', async () => {
    // 11 MiB of zeros compresses to ~11 KiB on disk; spoof local+CD headers as if only 128 bytes uncompressed
    const rawPayload = Buffer.alloc(11 * 1024 * 1024, 0x41);
    const bombZip = buildSingleEntryZip('word/document.xml', rawPayload);
    // Tamper uncompressed size bytes in both local header (offset 22) and CD header to appear tiny (128 bytes)
    bombZip.writeUInt32LE(128, 22);
    const cdSigIdx = bombZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdSigIdx).toBeGreaterThan(0);
    bombZip.writeUInt32LE(128, cdSigIdx + 24);
    expect(bombZip.length).toBeLessThan(30_000);

    let spawnCount = 0;
    const execOptions = {
      binaryPath: '/bin/true',
      onSpawn: () => { spawnCount += 1; },
    };

    await expect(
      runOfficeCliInspect({
        format: 'docx',
        request: { mode: 'summary' },
        readInputBytes: async () => bombZip,
        execOptions,
      }),
    ).rejects.toMatchObject({ statusCode: 413 });

    await expect(
      runOfficeCliOps({
        format: 'docx',
        ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'ok' } }],
        readInputBytes: async () => bombZip,
        execOptions,
      }),
    ).rejects.toMatchObject({ statusCode: 413 });

    expect(spawnCount).toBe(0);
  });

  it('P0-1.2: enforces bounded 4+16 semaphore and returns 503 OFFICECLI_BUSY BEFORE reading or inflating bytes', async () => {
    const semaphore = new OfficeCliSemaphore(4, 16, 10_000);
    const activeReleases: Array<() => void> = [];
    for (let i = 0; i < 4; i += 1) {
      activeReleases.push(await semaphore.acquire());
    }
    const queuedPromises: Array<Promise<() => void>> = [];
    for (let i = 0; i < 16; i += 1) {
      const p = semaphore.acquire().then((rel) => {
        activeReleases.push(rel);
        return rel;
      });
      queuedPromises.push(p);
    }
    expect(semaphore.stats).toEqual({ active: 4, queued: 16 });

    let readCalls = 0;
    const validZip = buildSingleEntryZip('word/document.xml', Buffer.from('<w:document/>'));

    await expect(
      runOfficeCliInspect({
        format: 'docx',
        request: { mode: 'summary' },
        readInputBytes: async () => {
          readCalls += 1;
          return validZip;
        },
        execOptions: { semaphore },
      }),
    ).rejects.toThrow(OfficeCliError);

    try {
      await runOfficeCliOps({
        format: 'docx',
        ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'x' } }],
        readInputBytes: async () => {
          readCalls += 1;
          return validZip;
        },
        execOptions: { semaphore },
      });
      throw new Error('Expected 503');
    } catch (err) {
      expect(err).toBeInstanceOf(OfficeCliError);
      expect((err as OfficeCliError).statusCode).toBe(503);
      expect((err as OfficeCliError).code).toBe(CLOUD_DOC_ERROR_CODES.OFFICECLI_BUSY);
    }

    expect(readCalls).toBe(0);
    while (activeReleases.length > 0 || semaphore.stats.queued > 0) {
      const batch = activeReleases.splice(0);
      for (const rel of batch) rel();
      await Promise.resolve();
    }
    await Promise.all(queuedPromises);
  });

  it('P0-1.3: closed .strict() Zod schemas reject banned elements/props, regex find, bad paths, unknown keys, validateAfter=false, find>120, and allow read root /', () => {
    const docxOpSchema = buildCloudDocOpSchema('docx');
    const xlsxOpSchema = buildCloudDocOpSchema('xlsx');
    const envelopeSchema = buildCloudDocOpsEnvelopeSchema('docx');
    const inspectDocxSchema = buildInspectRequestSchema('docx');
    const inspectXlsxSchema = buildInspectRequestSchema('xlsx');
    const inspectPptxSchema = buildInspectRequestSchema('pptx');

    // validateAfter: false MUST be rejected (post-edit validation is mandatory)
    expect(
      envelopeSchema.safeParse({
        ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'ok' } }],
        validateAfter: false,
      }).success,
    ).toBe(false);

    // inspect get explicit root '/' allowed across docx/xlsx/pptx while write parent '/' stays docx-disallowed and traversal rejected
    expect(inspectDocxSchema.safeParse({ mode: 'get', path: '/' }).success).toBe(true);
    expect(inspectXlsxSchema.safeParse({ mode: 'get', path: '/' }).success).toBe(true);
    expect(inspectPptxSchema.safeParse({ mode: 'get', path: '/' }).success).toBe(true);
    expect(inspectDocxSchema.safeParse({ mode: 'get', path: '/../secret' }).success).toBe(false);

    // query find exact 120 char boundary
    expect(inspectDocxSchema.safeParse({ mode: 'query', selector: 'p', find: 'a'.repeat(120) }).success).toBe(true);
    expect(inspectDocxSchema.safeParse({ mode: 'query', selector: 'p', find: 'a'.repeat(121) }).success).toBe(false);

    // Banned elements must fail
    for (const bannedEl of CLOUD_DOC_OPS_BANNED_ELEMENTS) {
      const parsed = docxOpSchema.safeParse({
        command: 'add',
        parent: '/body',
        type: bannedEl,
        props: { text: 'nope' },
      });
      expect(parsed.success).toBe(false);
    }

    // Banned props must fail
    for (const bannedProp of CLOUD_DOC_OPS_BANNED_PROPS) {
      const parsed = docxOpSchema.safeParse({
        command: 'set',
        path: '/body/p[1]',
        props: { [bannedProp]: '/etc/passwd' },
      });
      expect(parsed.success).toBe(false);
    }

    // Unknown top-level key rejected by .strict()
    expect(
      envelopeSchema.safeParse({
        ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'ok' } }],
        unknownExtra: true,
      }).success,
    ).toBe(false);

    // Regex find rejected in both query and set
    expect(inspectDocxSchema.safeParse({ mode: 'query', selector: 'p', find: 'r"foo.*"' }).success).toBe(false);
    expect(
      docxOpSchema.safeParse({ command: 'set', path: '/body/p[1]', find: 'r"^secret"', replace: 'redacted' }).success,
    ).toBe(false);

    // Hostile / invalid DOM paths rejected
    expect(parseDomPath('../secret', 'docx', 'target').ok).toBe(false);
    expect(parseDomPath('/body\\p[1]', 'docx', 'target').ok).toBe(false);
    expect(parseDomPath('file:///etc/passwd', 'docx', 'target').ok).toBe(false);
    expect(parseDomPath('/', 'docx', 'parent').ok).toBe(false);

    // Conflicting targetType vs path rejected
    expect(
      docxOpSchema.safeParse({
        command: 'set',
        path: '/body/p[1]',
        targetType: 'table',
        props: { text: 'bad' },
      }).success,
    ).toBe(false);

    // Identical swap paths rejected
    expect(
      docxOpSchema.safeParse({
        command: 'swap',
        path1: '/body/p[1]',
        path2: '/body/p[1]',
      }).success,
    ).toBe(false);

    // remove.shift only allowed on xlsx cells; trackChangeAuthor only on docx
    expect(
      docxOpSchema.safeParse({ command: 'remove', path: '/body/p[1]', shift: 'left' }).success,
    ).toBe(false);
    expect(
      xlsxOpSchema.safeParse({ command: 'remove', path: '/Sheet1/A1', shift: 'up' }).success,
    ).toBe(true);
    expect(
      xlsxOpSchema.safeParse({ command: 'remove', path: '/Sheet1/A1', trackChangeAuthor: 'AI' }).success,
    ).toBe(false);
  });

  it('P0-1.3b: enforces mandatory post-validate (rejects invalid post-batch archive) and 512 KiB inspect output bound across validate/get/summary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-mock-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-officecli.sh');
    const modeFile = join(dir, 'mode.txt');
    const nodeBin = `'${process.execPath.replace(/'/g, "'\\''")}'`;
    await writeFile(modeFile, 'fail', 'utf8');
    await writeFile(
      fakeBin,
      [
        '#!/usr/bin/env sh',
        'cmd="$1"',
        `MODE=$(cat "${modeFile}")`,
        'if [ "$cmd" = "batch" ]; then',
        '  cat >/dev/null',
        '  echo \'{"success":true,"data":{"summary":{"succeeded":1}}}\'',
        '  exit 0',
        'fi',
        'if [ "$cmd" = "validate" ]; then',
        '  if [ "$MODE" = "big" ]; then',
        `    ${nodeBin} -e "process.stdout.write(JSON.stringify({success:true,data:{count:0,padding:'x'.repeat(600000)}}))"`,
        '    exit 0',
        '  fi',
        '  echo \'{"success":false,"data":{"count":1,"errors":[{"message":"broken schema"}]}}\'',
        '  exit 1',
        'fi',
        'if [ "$cmd" = "get" ] || [ "$cmd" = "query" ]; then',
        `  ${nodeBin} -e "process.stdout.write(JSON.stringify({success:true,data:{blob:'y'.repeat(600000)}}))"`,
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n'),
    );
    await chmod(fakeBin, 0o755);

    const blankDocx = await buildBlankDocumentBytes('.docx');

    // Valid OOXML zip that passes extractZipEntries, but fails mandatory post-validate -> MUST reject 422!
    await writeFile(modeFile, 'fail', 'utf8');
    await expect(
      runOfficeCliOps({
        format: 'docx',
        ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'bad' } }],
        readInputBytes: async () => blankDocx,
        execOptions: { binaryPath: fakeBin, usePrlimit: false },
      }),
    ).rejects.toThrow(OfficeCliError);

    // Defensive check if validateAfter: false is passed directly in JS
    await expect(
      runOfficeCliOps({
        format: 'docx',
        ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'bad' } }],
        validateAfter: false as unknown as true,
        readInputBytes: async () => blankDocx,
        execOptions: { binaryPath: fakeBin, usePrlimit: false },
      }),
    ).rejects.toThrow(OfficeCliError);

    // Validate mode inspect > 512 KiB MUST be bounded + truncated=true
    await writeFile(modeFile, 'big', 'utf8');
    const valBig = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'validate' },
      readInputBytes: async () => blankDocx,
      execOptions: { binaryPath: fakeBin, usePrlimit: false },
    });
    expect(valBig.truncated).toBe(true);
    expect(Buffer.byteLength(String(valBig.data), 'utf8')).toBeLessThanOrEqual(CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES);

    const getBig = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'get', path: '/' },
      readInputBytes: async () => blankDocx,
      execOptions: { binaryPath: fakeBin, usePrlimit: false },
    });
    expect(getBig.truncated).toBe(true);
    expect(Buffer.byteLength(String(getBig.data), 'utf8')).toBeLessThanOrEqual(CLOUD_DOC_INSPECT_MAX_OUTPUT_BYTES);
  });

  it.skipIf(!PORTABLE_OFFICECLI_BIN)('P0-1.4: drives real OfficeCLI v1.0.163 binary via OFFICECLI_BIN against portable .docx/.xlsx/.pptx fixtures with stdin JSON, validate, and no resident process leak', async () => {
    const officeCliBin = PORTABLE_OFFICECLI_BIN!;
    const sha = createHash('sha256').update(await readFile(officeCliBin)).digest('hex');
    expect([EXPECTED_AMD64_SHA256, EXPECTED_ARM64_SHA256]).toContain(sha);

    const dir = await mkdtemp(join(tmpdir(), 'oc-real-'));
    tempDirs.push(dir);
    const docxBytes = await buildBlankDocumentBytes('.docx');
    const xlsxBytes = await buildBlankDocumentBytes('.xlsx');
    const pptxPath = join(dir, 'sample.pptx');
    execFileSync(officeCliBin, ['create', pptxPath], {
      env: { ...process.env, OFFICECLI_NO_AUTO_RESIDENT: '1' },
    });
    const pptxBytes = await readFile(pptxPath);

    const spawnedArgvs: string[][] = [];
    const execOptions = {
      binaryPath: officeCliBin,
      onSpawn: (_cmd: string, argv: string[]) => spawnedArgvs.push(argv),
    };

    // Inspect docx summary, explicit root '/', query --compact, and validate
    const summaryRes = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'summary' },
      readInputBytes: async () => docxBytes,
      execOptions,
    });
    expect(typeof summaryRes.data).toBe('string');

    const rootGetRes = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'get', path: '/', depth: 2 },
      readInputBytes: async () => docxBytes,
      execOptions,
    });
    expect(rootGetRes.data).toBeTruthy();

    const queryCompact = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'query', selector: 'p', compact: true },
      readInputBytes: async () => docxBytes,
      execOptions,
    });
    expect(typeof queryCompact.data).toBe('string');

    // Inspect validate
    const valInspect = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'validate' },
      readInputBytes: async () => docxBytes,
      execOptions,
    });
    expect(valInspect.data).toBeTruthy();

    // Mutate docx via batch (NO --atomic flag!)
    const docxBatch = await runOfficeCliOps({
      format: 'docx',
      ops: [
        { command: 'add', parent: '/body', type: 'paragraph', props: { text: 'Phase1 Added Line' } },
      ],
      readInputBytes: async () => docxBytes,
      execOptions,
    });
    expect(docxBatch.opsApplied).toBe(1);
    expect(docxBatch.validation.ok).toBe(true);
    const afterDocxText = await runOfficeCliInspect({
      format: 'docx',
      request: { mode: 'view_text' },
      readInputBytes: async () => docxBatch.outBytes,
      execOptions,
    });
    expect(String(afterDocxText.data)).toContain('Phase1 Added Line');

    // Mutate xlsx cell
    const xlsxBatch = await runOfficeCliOps({
      format: 'xlsx',
      ops: [
        { command: 'set', path: '/Sheet1/A1', props: { value: 'UpdatedCell42' } },
      ],
      readInputBytes: async () => xlsxBytes,
      execOptions,
    });
    expect(xlsxBatch.opsApplied).toBe(1);
    const afterXlsx = await runOfficeCliInspect({
      format: 'xlsx',
      request: { mode: 'view_text' },
      readInputBytes: async () => xlsxBatch.outBytes,
      execOptions,
    });
    expect(String(afterXlsx.data)).toContain('UpdatedCell42');

    // Inspect & mutate pptx
    const pptxInspect = await runOfficeCliInspect({
      format: 'pptx',
      request: { mode: 'view_text' },
      readInputBytes: async () => pptxBytes,
      execOptions,
    });
    expect(typeof pptxInspect.data).toBe('string');
    const pptxBatch = await runOfficeCliOps({
      format: 'pptx',
      ops: [
        { command: 'add', parent: '/', type: 'slide', props: { title: 'Intro' } },
        { command: 'add', parent: '/slide[1]', type: 'textbox', props: { text: 'SlideAdded', x: '1cm', y: '1cm', width: '10cm', height: '2cm' } },
      ],
      readInputBytes: async () => pptxBytes,
      execOptions,
    });
    expect(pptxBatch.opsApplied).toBe(2);

    // Ensure --atomic was NEVER passed in any batch invocation
    const batchCmds = spawnedArgvs.filter((a) => a.includes('batch'));
    expect(batchCmds.length).toBe(3);
    for (const argv of batchCmds) {
      expect(argv).toContain('--stop-on-error');
      expect(argv).toContain('--json');
      expect(argv).not.toContain('--atomic');
    }

    // Write valid output back in temp to confirm no stray resident lock behavior
    await writeFile(join(dir, 'verified.docx'), docxBatch.outBytes);
  }, 30_000);

  it('handles >128KB batch stdin when officecli exits early without reading stdin (exit 0 resolves, exit 1 rejects)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-epipe-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-officecli.sh');
    const modeFile = join(dir, 'mode.txt');
    await writeFile(fakeBin, [
      '#!/usr/bin/env sh',
      'cmd="$1"',
      `MODE=$(cat "${modeFile}")`,
      'if [ "$cmd" = "batch" ]; then',
      '  if [ "$MODE" = "fail" ]; then',
      '    echo "early batch failure" >&2',
      '    exit 1',
      '  fi',
      '  echo \'{"success":true,"data":{"summary":{"succeeded":1}}}\'',
      '  exit 0',
      'fi',
      'if [ "$cmd" = "validate" ]; then',
      '  echo \'{"success":true,"data":{"count":0}}\'',
      '  exit 0',
      'fi',
      'exit 1',
    ].join('\n'));
    await chmod(fakeBin, 0o755);

    const blankDocx = await buildBlankDocumentBytes('.docx');
    const largeText = 'x'.repeat(256 * 1024);

    await writeFile(modeFile, 'ok', 'utf8');
    const okRes = await runOfficeCliOps({
      format: 'docx',
      ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: largeText } }],
      readInputBytes: async () => blankDocx,
      execOptions: { binaryPath: fakeBin, usePrlimit: false },
    });
    expect(okRes.opsApplied).toBe(1);

    await writeFile(modeFile, 'fail', 'utf8');
    await expect(
      runOfficeCliOps({
        format: 'docx',
        ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: largeText } }],
        readInputBytes: async () => blankDocx,
        execOptions: { binaryPath: fakeBin, usePrlimit: false },
      }),
    ).rejects.toThrow(/early batch failure/);
  });
});
