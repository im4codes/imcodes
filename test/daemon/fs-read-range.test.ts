import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import { handleWebCommand } from '../../src/daemon/command-handler.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  FS_READ_RANGE_DEFAULT_BYTES,
  FS_READ_RANGE_MAX_BYTES,
  hasFsReadRangeParams,
  isExactDotEnvPath,
  parseFsReadRangeParams,
  readFileRangeUtf8,
} from '../../src/daemon/fs-read-range.js';

const execFileAsync = promisify(execFile);
import { lstatWithExactIds } from '../../src/daemon/file-transfer-handler.js';
import * as sessionStore from '../../src/store/session-store.js';

function sendFsRead(cmd: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const serverLink = {
      send: (msg: Record<string, unknown>) => {
        if (msg.type === 'fs.read_response' && msg.requestId === cmd.requestId) {
          resolve(msg);
        }
      },
    };
    handleWebCommand({ type: 'fs.read', ...cmd }, serverLink as never);
  });
}

describe('fs.read seek/range and tailBytes support', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(cleanup.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
  });

  async function makeTempDir(prefix = 'imcodes-fs-range-'): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    cleanup.push(dir);
    return dir;
  }

  describe('parseFsReadRangeParams', () => {
    it('detects presence of range params including explicit null', () => {
      expect(hasFsReadRangeParams({})).toBe(false);
      expect(hasFsReadRangeParams({ maxBytes: 1024 })).toBe(false);
      expect(hasFsReadRangeParams({ offset: 0 })).toBe(true);
      expect(hasFsReadRangeParams({ length: 100 })).toBe(true);
      expect(hasFsReadRangeParams({ tailBytes: 100 })).toBe(true);
      expect(hasFsReadRangeParams({ offset: null })).toBe(true);
    });

    it('uses default chunk length and clamps to 1 MiB and maxBytes', () => {
      expect(parseFsReadRangeParams({ offset: 0 })).toEqual({
        ok: true,
        range: {
          mode: 'seek',
          offset: 0,
          length: FS_READ_RANGE_DEFAULT_BYTES,
          hardCapBytes: FS_READ_RANGE_MAX_BYTES,
        },
      });
      expect(parseFsReadRangeParams({ offset: 10, length: FS_READ_RANGE_MAX_BYTES * 3 })).toEqual({
        ok: true,
        range: {
          mode: 'seek',
          offset: 10,
          length: FS_READ_RANGE_MAX_BYTES,
          hardCapBytes: FS_READ_RANGE_MAX_BYTES,
        },
      });
      expect(parseFsReadRangeParams({ tailBytes: FS_READ_RANGE_MAX_BYTES * 2, maxBytes: 1024 })).toEqual({
        ok: true,
        range: {
          mode: 'tail',
          tailBytes: 1024,
          hardCapBytes: 1024,
        },
      });
    });

    it('rejects invalid, negative, non-integer, and mutually exclusive range params', () => {
      const invalidCases: Array<Record<string, unknown>> = [
        { offset: -1 },
        { offset: 1.5 },
        { offset: Number.NaN },
        { offset: Number.POSITIVE_INFINITY },
        { offset: '0' },
        { offset: null },
        { length: 0 },
        { length: -10 },
        { length: 2.2 },
        { length: Number.NaN },
        { length: '10' },
        { tailBytes: 0 },
        { tailBytes: -5 },
        { tailBytes: 3.1 },
        { tailBytes: Number.NaN },
        { tailBytes: '256' },
        { offset: 0, tailBytes: 128 },
        { offset: 0, maxBytes: 0.5 },
      ];
      for (const cmd of invalidCases) {
        expect(parseFsReadRangeParams(cmd), JSON.stringify(cmd)).toEqual({
          ok: false,
          error: FS_READ_ERROR_CODES.INVALID_RANGE,
        });
      }
    });
  });

  describe('readFileRangeUtf8', () => {
    it('losslessly paginates mixed ASCII, 2-byte, 3-byte CJK, and 4-byte Emoji across arbitrary chunk sizes', async () => {
      const dir = await makeTempDir();
      const filePath = path.join(dir, 'mixed.log');
      const original = [
        'line1: ASCII start café 中文日志测试 😀🚀🧪🎉',
        'line2: 你好世界🌍🔥 end café 1234567890',
        'line3: 😀😀😀中文ééétail',
      ].join('\n');
      const totalBytes = Buffer.byteLength(original, 'utf8');
      await writeFile(filePath, original, 'utf8');
      const real = await realpath(filePath);

      for (const chunkLen of [1, 2, 3, 5, 7, 13, 64]) {
        const chunks: string[] = [];
        let offset = 0;
        let guard = 0;
        while (true) {
          guard += 1;
          expect(guard).toBeLessThan(totalBytes + 5);
          const parsed = parseFsReadRangeParams({ offset, length: chunkLen });
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) throw new Error('unexpected parse failure');
          const res = await readFileRangeUtf8(real, parsed.range);
          expect(res.status).toBe('ok');
          if (res.status !== 'ok') throw new Error('unexpected read failure');
          expect(res.content).not.toContain('\uFFFD');
          expect(res.nextOffset).toBe(res.offset + res.bytesRead);
          expect(res.size).toBe(totalBytes);
          chunks.push(res.content);
          if (res.eof) break;
          expect(res.nextOffset).toBeGreaterThan(offset);
          offset = res.nextOffset;
        }
        expect(chunks.join('')).toBe(original);
      }
    });

    it('aligns mid-character seek offsets and handles tiny lengths against maxBytes hard cap', async () => {
      const dir = await makeTempDir();
      const filePath = path.join(dir, 'emoji.txt');
      await writeFile(filePath, 'a😀b中c', 'utf8');
      const real = await realpath(filePath);
      const size = Buffer.byteLength('a😀b中c', 'utf8'); // 1 + 4 + 1 + 3 + 1 = 10

      // Seek into byte 1, 2, 3 inside 4-byte 😀 (bytes 1..4) -> skips to 'b' (offset 5).
      for (const midOffset of [2, 3, 4]) {
        const res = await readFileRangeUtf8(real, { mode: 'seek', offset: midOffset, length: 1, hardCapBytes: 1024 });
        expect(res).toMatchObject({
          status: 'ok',
          content: 'b',
          offset: 5,
          bytesRead: 1,
          nextOffset: 6,
          eof: false,
          truncated: true,
        });
      }

      // length=2 at offset=1 (😀) with ample hardCap expands to emit complete 4-byte emoji losslessly.
      const expanded = await readFileRangeUtf8(real, { mode: 'seek', offset: 1, length: 2, hardCapBytes: 1024 });
      expect(expanded).toMatchObject({
        status: 'ok',
        content: '😀',
        offset: 1,
        bytesRead: 4,
        nextOffset: 5,
        eof: false,
        truncated: true,
      });

      // maxBytes=2 hard cap cannot fit a 4-byte emoji -> returns invalid_range instead of corrupting or violating cap.
      const hardCapped = await readFileRangeUtf8(real, { mode: 'seek', offset: 1, length: 2, hardCapBytes: 2 });
      expect(hardCapped).toEqual({
        status: 'error',
        error: FS_READ_ERROR_CODES.INVALID_RANGE,
      });

      // Seek into 3-byte 中 (bytes 6..8) -> skips to 'c' (offset 9).
      const midCjk = await readFileRangeUtf8(real, { mode: 'seek', offset: 7, length: 2, hardCapBytes: 1024 });
      expect(midCjk).toMatchObject({
        status: 'ok',
        content: 'c',
        offset: 9,
        bytesRead: 1,
        nextOffset: size,
        eof: true,
        truncated: true,
      });
    });

    it('handles tiny tailBytes cutting inside the final multi-byte character cleanly at EOF', async () => {
      const dir = await makeTempDir();
      const emojiEnd = path.join(dir, 'emoji-end.txt');
      await writeFile(emojiEnd, 'a😀', 'utf8'); // 5 bytes
      const emojiReal = await realpath(emojiEnd);

      for (const tailBytes of [1, 2, 3]) {
        const res = await readFileRangeUtf8(emojiReal, { mode: 'tail', tailBytes, hardCapBytes: 1024 });
        expect(res).toMatchObject({
          status: 'ok',
          content: '',
          size: 5,
          offset: 5,
          bytesRead: 0,
          nextOffset: 5,
          eof: true,
          truncated: true,
        });
      }

      const fullEmoji = await readFileRangeUtf8(emojiReal, { mode: 'tail', tailBytes: 4, hardCapBytes: 1024 });
      expect(fullEmoji).toMatchObject({
        status: 'ok',
        content: '😀',
        size: 5,
        offset: 1,
        bytesRead: 4,
        nextOffset: 5,
        eof: true,
        truncated: true,
      });

      const emojiNewline = path.join(dir, 'emoji-nl.txt');
      await writeFile(emojiNewline, '😀\n', 'utf8'); // 5 bytes (4 + 1)
      const emojiNlReal = await realpath(emojiNewline);
      const tailNl = await readFileRangeUtf8(emojiNlReal, { mode: 'tail', tailBytes: 2, hardCapBytes: 1024 });
      expect(tailNl).toMatchObject({
        status: 'ok',
        content: '\n',
        size: 5,
        offset: 4,
        bytesRead: 1,
        nextOffset: 5,
        eof: true,
        truncated: true,
      });

      const cjkEnd = path.join(dir, 'cjk-end.txt');
      await writeFile(cjkEnd, 'a中', 'utf8'); // 4 bytes
      const cjkReal = await realpath(cjkEnd);
      for (const tailBytes of [1, 2]) {
        const res = await readFileRangeUtf8(cjkReal, { mode: 'tail', tailBytes, hardCapBytes: 1024 });
        expect(res).toMatchObject({
          status: 'ok',
          content: '',
          size: 4,
          offset: 4,
          bytesRead: 0,
          nextOffset: 4,
          eof: true,
          truncated: true,
        });
      }
    });

    it('handles empty files, offset >= size, directories, and symlink O_NOFOLLOW', async () => {
      const dir = await makeTempDir();
      const emptyFile = path.join(dir, 'empty.txt');
      await writeFile(emptyFile, '', 'utf8');
      const emptyReal = await realpath(emptyFile);

      expect(await readFileRangeUtf8(emptyReal, { mode: 'seek', offset: 0, length: 64, hardCapBytes: 1024 })).toMatchObject({
        status: 'ok',
        content: '',
        size: 0,
        offset: 0,
        bytesRead: 0,
        nextOffset: 0,
        eof: true,
        truncated: false,
      });
      expect(await readFileRangeUtf8(emptyReal, { mode: 'seek', offset: 50, length: 64, hardCapBytes: 1024 })).toMatchObject({
        status: 'ok',
        content: '',
        size: 0,
        offset: 0,
        bytesRead: 0,
        nextOffset: 0,
        eof: true,
        truncated: false,
      });
      expect(await readFileRangeUtf8(emptyReal, { mode: 'tail', tailBytes: 64, hardCapBytes: 1024 })).toMatchObject({
        status: 'ok',
        content: '',
        size: 0,
        offset: 0,
        bytesRead: 0,
        nextOffset: 0,
        eof: true,
        truncated: false,
      });

      const nonEmpty = path.join(dir, 'non-empty.txt');
      await writeFile(nonEmpty, 'hello', 'utf8');
      const nonEmptyReal = await realpath(nonEmpty);
      expect(await readFileRangeUtf8(nonEmptyReal, { mode: 'seek', offset: 100, length: 64, hardCapBytes: 1024 })).toMatchObject({
        status: 'ok',
        content: '',
        size: 5,
        offset: 5,
        bytesRead: 0,
        nextOffset: 5,
        eof: true,
        truncated: true,
      });

      expect(await readFileRangeUtf8(dir, { mode: 'seek', offset: 0, length: 64, hardCapBytes: 1024 })).toEqual({
        status: 'error',
        error: 'ENOENT',
      });

      if (process.platform !== 'win32') {
        const linkPath = path.join(dir, 'link.txt');
        await symlink(nonEmptyReal, linkPath);
        expect(await readFileRangeUtf8(linkPath, { mode: 'seek', offset: 0, length: 5, hardCapBytes: 1024 })).toEqual({
          status: 'error',
          error: FS_READ_ERROR_CODES.FORBIDDEN_PATH,
        });
      }
    });

    it('rejects a POSIX FIFO with no writer promptly without blocking', async () => {
      if (process.platform === 'win32') return;
      const dir = await makeTempDir('imcodes-fs-range-fifo-');
      const fifoPath = path.join(dir, 'pipe.fifo');
      await execFileAsync('mkfifo', [fifoPath]);

      const startedAt = Date.now();
      const result = await Promise.race([
        readFileRangeUtf8(fifoPath, { mode: 'seek', offset: 0, length: 64, hardCapBytes: 1024 }),
        new Promise<'TIMEOUT'>((resolve) => setTimeout(() => resolve('TIMEOUT'), 250)),
      ]);
      expect(result).toEqual({ status: 'error', error: 'ENOENT' });
      expect(Date.now() - startedAt).toBeLessThan(250);
    });

    it('enforces exact registeredUploadPreview identity (realPath, device, inode, size, mtimeMs)', async () => {
      const dir = await makeTempDir();
      const filePath = path.join(dir, 'upload.log');
      await writeFile(filePath, 'authorized upload content 中文😀', 'utf8');
      const real = await realpath(filePath);
      const { stat, device, inode } = await lstatWithExactIds(real);
      const validPreview = {
        uploadId: 'upl-1',
        realPath: real,
        device,
        inode,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };

      const okRes = await readFileRangeUtf8(real, { mode: 'seek', offset: 0, length: 64, hardCapBytes: 1024 }, validPreview);
      expect(okRes).toMatchObject({ status: 'ok', content: 'authorized upload content 中文😀' });

      const mismatches = [
        { ...validPreview, realPath: `${real}.other` },
        { ...validPreview, size: stat.size + 1 },
        { ...validPreview, mtimeMs: stat.mtimeMs + 1 },
        { ...validPreview, inode: typeof inode === 'number' ? inode + 1 : `${inode}1` },
        { ...validPreview, device: typeof device === 'number' ? device + 1 : `${device}1` },
      ];
      for (const bad of mismatches) {
        const res = await readFileRangeUtf8(real, { mode: 'seek', offset: 0, length: 64, hardCapBytes: 1024 }, bad);
        expect(res).toEqual({ status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH });
      }
    });
  });

  describe('handleFsRead integration', () => {
    it('supports tailBytes and seek on >3 MB files while keeping non-range maxBytes rejection', async () => {
      const root = await makeTempDir('imcodes-fs-range-cmd-');
      const logPath = path.join(root, 'daemon.log');
      const line = '2026-12-30 [info] 心跳正常 😀 payload=abcdefghijklmnopqrstuvwxyz0123456789\n';
      const lineBytes = Buffer.byteLength(line, 'utf8');
      const repeats = Math.ceil((3 * 1024 * 1024) / lineBytes);
      const fullContent = line.repeat(repeats);
      const totalSize = Buffer.byteLength(fullContent, 'utf8');
      await writeFile(logPath, fullContent, 'utf8');
      const sessionName = 'deck_fs_range_test';
      vi.spyOn(sessionStore, 'getSession').mockReturnValue({
        name: sessionName,
        projectDir: root,
      } as ReturnType<typeof sessionStore.getSession>);

      // Non-range request with maxBytes < size MUST still return file_too_large.
      const wholeResp = await sendFsRead({
        requestId: 'range-non-range',
        path: logPath,
        sessionName,
        maxBytes: 1024 * 1024,
      });
      expect(wholeResp).toMatchObject({
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE,
        size: totalSize,
      });

      // tailBytes succeeds on 3 MB+ file without file_too_large.
      const tailResp = await sendFsRead({
        requestId: 'range-tail',
        path: logPath,
        sessionName,
        tailBytes: 256 * 1024,
        maxBytes: 1024 * 1024,
      });
      expect(tailResp).toMatchObject({
        status: 'ok',
        size: totalSize,
        eof: true,
        truncated: true,
        nextOffset: totalSize,
      });
      expect(String(tailResp.content)).not.toContain('\uFFFD');
      expect(String(tailResp.content).endsWith(line)).toBe(true);
      expect(tailResp.bytesRead).toBe(totalSize - Number(tailResp.offset));
      expect(Buffer.byteLength(String(tailResp.content), 'utf8')).toBe(tailResp.bytesRead);

      // Seek exceeding 1 MiB is clamped to FS_READ_RANGE_MAX_BYTES.
      const clampedResp = await sendFsRead({
        requestId: 'range-clamp',
        path: logPath,
        sessionName,
        offset: 0,
        length: 2 * 1024 * 1024,
      });
      expect(clampedResp.status).toBe('ok');
      expect(Number(clampedResp.bytesRead)).toBeLessThanOrEqual(FS_READ_RANGE_MAX_BYTES);
      expect(clampedResp.offset).toBe(0);
      expect(clampedResp.eof).toBe(false);
      expect(clampedResp.truncated).toBe(true);

      // Invalid range returns invalid_range.
      const badResp = await sendFsRead({
        requestId: 'range-invalid',
        path: logPath,
        sessionName,
        offset: 0,
        tailBytes: 1024,
        chatFileReference: true,
      });
      expect(badResp).toMatchObject({
        status: 'error',
        error: FS_READ_ERROR_CODES.INVALID_RANGE,
      });
      expect(badResp.resolvedPath).toBeUndefined();

      // statOnly still takes statOnly branch when offset is present.
      const statResp = await sendFsRead({
        requestId: 'range-stat-only',
        path: logPath,
        sessionName,
        statOnly: true,
        offset: 0,
      });
      expect(statResp).toMatchObject({
        status: 'ok',
        size: totalSize,
      });
      expect(statResp.content).toBeUndefined();
    });

    it('preserves sensitive path, exact .env, symlink alias, and symlink-escape rejections in range mode', async () => {
      const root = await makeTempDir('imcodes-fs-range-sec-');
      const outside = await makeTempDir('imcodes-fs-range-outside-');
      const envFile = path.join(root, '.env');
      const envExampleFile = path.join(root, '.env.example');
      const envAlias = path.join(root, 'config-alias.txt');
      const publicFile = path.join(root, 'public.txt');
      const npmrcFile = path.join(root, '.npmrc');
      const secretFile = path.join(outside, 'secret.txt');
      const escapeLink = path.join(root, 'escape.log');
      await writeFile(envFile, 'SECRET=123456\n', 'utf8');
      await writeFile(envExampleFile, 'SECRET=placeholder\n', 'utf8');
      await writeFile(publicFile, 'public text\n', 'utf8');
      await writeFile(npmrcFile, '//registry.npmjs.org/:_authToken=secret\n', 'utf8');
      await writeFile(secretFile, 'outside secret\n', 'utf8');
      await mkdir(path.join(root, '.ssh'), { recursive: true });
      await writeFile(path.join(root, '.ssh', 'id_rsa'), 'PRIVATE KEY\n', 'utf8');
      if (process.platform !== 'win32') {
        await symlink(secretFile, escapeLink);
        await symlink(envFile, envAlias);
      }

      expect(isExactDotEnvPath(envFile)).toBe(true);
      expect(isExactDotEnvPath('.env')).toBe(true);
      expect(isExactDotEnvPath(envExampleFile)).toBe(false);
      expect(isExactDotEnvPath(path.join(root, '.env.local'))).toBe(false);

      const sessionName = 'deck_fs_range_sec_test';
      vi.spyOn(sessionStore, 'getSession').mockReturnValue({
        name: sessionName,
        projectDir: root,
      } as ReturnType<typeof sessionStore.getSession>);
      const participantActor = {
        actorUserId: 'usr-guest',
        actorDisplayName: 'Guest',
        origin: 'shared-tab',
        effectiveActorRole: 'participant',
        actionId: 'action-1',
        primaryShareId: 'share-1',
        authorizedAt: 1_700_000_000_000,
        queuedAt: 1_700_000_000_000,
        snapshot: {
          ownerUserId: 'usr-owner',
          effectiveRole: 'participant',
          historyCutoffAt: 1_699_999_999_000,
          authorizedAt: 1_700_000_000_000,
          primaryShareId: 'share-1',
          coveringShareIds: ['share-1'],
          expiresAt: null,
          nextCoverageRecheckAt: null,
          target: { kind: 'main', serverId: 'srv-1', sessionName },
        },
      };

      const envResp = await sendFsRead({
        requestId: 'sec-env',
        path: envFile,
        sessionName,
        sharedActor: participantActor,
        tailBytes: 64,
        chatFileReference: true,
      });
      expect(envResp).toMatchObject({
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });
      expect(envResp.content).toBeUndefined();
      expect(envResp.resolvedPath).toBeUndefined();

      const envExampleResp = await sendFsRead({
        requestId: 'sec-env-example',
        path: envExampleFile,
        sessionName,
        sharedActor: participantActor,
        tailBytes: 64,
      });
      expect(envExampleResp).toMatchObject({
        status: 'ok',
        content: 'SECRET=placeholder\n',
      });

      if (process.platform !== 'win32') {
        // Confined shared-tab rejects symlinks directly via resolveExistingFsMutationTarget.
        const envAliasResp = await sendFsRead({
          requestId: 'sec-env-alias',
          path: envAlias,
          sessionName,
          sharedActor: participantActor,
          offset: 0,
          length: 64,
        });
        expect(envAliasResp).toMatchObject({
          status: 'error',
          error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
        });
        expect(envAliasResp.content).toBeUndefined();

        // Unconfined shared-server resolves the symlink to canonical `.env` and rejects via isExactDotEnvPath(realPath).
        const serverParticipantActor = {
          ...participantActor,
          origin: 'shared-server',
          snapshot: {
            ...participantActor.snapshot,
            target: { kind: 'server', serverId: 'srv-1' },
          },
        };
        const envAliasUnconfinedResp = await sendFsRead({
          requestId: 'sec-env-alias-unconfined',
          path: envAlias,
          sharedActor: serverParticipantActor,
          offset: 0,
          length: 64,
        });
        expect(envAliasUnconfinedResp).toMatchObject({
          status: 'error',
          error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        });
        expect(envAliasUnconfinedResp.content).toBeUndefined();
        expect(envAliasUnconfinedResp.resolvedPath).toBeUndefined();
      }

      const npmrcResp = await sendFsRead({
        requestId: 'sec-npmrc',
        path: npmrcFile,
        sessionName,
        sharedActor: participantActor,
        tailBytes: 64,
      });
      expect(npmrcResp).toMatchObject({
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });

      const sshResp = await sendFsRead({
        requestId: 'sec-ssh',
        path: path.join(root, '.ssh', 'id_rsa'),
        sessionName,
        sharedActor: participantActor,
        offset: 0,
        length: 64,
      });
      expect(sshResp).toMatchObject({
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });

      if (process.platform !== 'win32') {
        const escapeResp = await sendFsRead({
          requestId: 'sec-escape',
          path: escapeLink,
          sessionName,
          sharedActor: participantActor,
          offset: 0,
          length: 64,
        });
        expect(escapeResp).toMatchObject({
          status: 'error',
          error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
        });
      }
    });

    it('matches normal preview path policy (isFilePreviewPathAllowed) for unconfined owner range reads', async () => {
      const fakeHome = await makeTempDir('imcodes-fs-range-home-');
      const project = await makeTempDir('imcodes-fs-range-proj-');
      const sshDir = path.join(fakeHome, '.ssh');
      const gnupgDir = path.join(fakeHome, '.gnupg');
      const pkiDir = path.join(fakeHome, '.pki');
      await mkdir(sshDir, { recursive: true });
      await mkdir(gnupgDir, { recursive: true });
      await mkdir(pkiDir, { recursive: true });
      const sshKey = path.join(sshDir, 'id_ed25519');
      const gnupgFile = path.join(gnupgDir, 'pubring.kbx');
      const pkiFile = path.join(pkiDir, 'cert.pem');
      const normalFile = path.join(project, 'app.log');
      await writeFile(sshKey, 'PRIVATE KEY\n', 'utf8');
      await writeFile(gnupgFile, 'GPG\n', 'utf8');
      await writeFile(pkiFile, 'PKI\n', 'utf8');
      await writeFile(normalFile, 'ok log line\n', 'utf8');

      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        for (const deniedPath of [sshKey, gnupgFile, pkiFile]) {
          const rangeResp = await sendFsRead({
            requestId: `policy-range-${path.basename(deniedPath)}`,
            path: deniedPath,
            offset: 0,
            length: 64,
            chatFileReference: true,
          });
          expect(rangeResp).toMatchObject({
            status: 'error',
            error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
          });
          expect(rangeResp.content).toBeUndefined();
          expect(rangeResp.resolvedPath).toBeUndefined();

          const normalResp = await sendFsRead({
            requestId: `policy-normal-${path.basename(deniedPath)}`,
            path: deniedPath,
            chatFileReference: true,
          });
          expect(normalResp).toMatchObject({
            status: 'error',
            error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
          });
        }

        const allowedResp = await sendFsRead({
          requestId: 'policy-range-allowed',
          path: normalFile,
          tailBytes: 64,
        });
        expect(allowedResp).toMatchObject({
          status: 'ok',
          content: 'ok log line\n',
        });
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    });
  });
});
