/**
 * Tests for fs.write command handler in command-handler.ts.
 * Exercises handleFsWrite: sandbox validation, size limit, parent-not-found,
 * mtime conflict detection, successful write, and mtime returned.
 * Also verifies handleFsRead includes mtime in successful responses.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { homedir } from 'os';
import path from 'path';
import { constants as fsConstants } from 'node:fs';
import * as fsp from 'node:fs/promises';

// ── Minimal ServerLink mock ────────────────────────────────────────────────
const sent: unknown[] = [];
const mockServerLink = {
  send: vi.fn((msg: unknown) => { sent.push(msg); }),
  sendBinary: vi.fn(),
};

// ── Mock fs/promises ───────────────────────────────────────────────────────
vi.mock('node:fs/promises', () => ({
  lstat: vi.fn(),
  mkdir: vi.fn(),
  open: vi.fn(),
  readdir: vi.fn(),
  realpath: vi.fn(),
  readFile: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
}));

const mockLstat = vi.mocked(fsp.lstat);
const mockMkdir = vi.mocked(fsp.mkdir);
const mockOpen = vi.mocked(fsp.open);
const mockRealpath = vi.mocked(fsp.realpath);
const mockRename = vi.mocked(fsp.rename);
const mockRm = vi.mocked(fsp.rm);
const mockStat = vi.mocked(fsp.stat);
const mockReadFile = vi.mocked(fsp.readFile);
const mockWriteFile = vi.mocked(fsp.writeFile);

import { handleWebCommand, __resetFsGitCachesForTests } from '../../src/daemon/command-handler.js';
import * as sessionStore from '../../src/store/session-store.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FS_WRITE_MAX_BYTES } from '../../shared/fs-write-limits.js';
import { FS_TRANSPORT_MSG } from '../../shared/fs-transport-messages.js';
import { FS_WRITE_ERROR } from '../../src/shared/transport/fs.js';

/** Flush the microtask + macrotask queue so async handlers complete. */
const flushAsync = () => new Promise<void>((r) => setTimeout(r, 0));

describe('fs.write handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
    mockServerLink.send.mockImplementation((msg: unknown) => { sent.push(msg); });
    mockLstat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockMkdir.mockResolvedValue(undefined);
    mockRename.mockResolvedValue(undefined);
    mockRm.mockResolvedValue(undefined);
    __resetFsGitCachesForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns forbidden_path when path is in a denied directory like ~/.ssh', async () => {
    const forbiddenPath = path.join(homedir(), '.ssh', 'secret.txt');
    // File doesn't exist → goes to parent check
    mockStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    // Parent realpath resolves to denied directory
    mockRealpath.mockResolvedValue(path.join(homedir(), '.ssh') as unknown as string);

    handleWebCommand({ type: 'fs.write', path: forbiddenPath, content: 'hello', requestId: 'req-forbidden' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-forbidden',
      status: 'error',
      error: 'forbidden_path',
    });
  });

  it('returns forbidden_path when existing file realpath is in denied directory', async () => {
    const forbiddenPath = path.join(homedir(), '.ssh', 'authorized_keys');
    // File exists
    mockStat.mockResolvedValue({ mtimeMs: 1000 } as fsp.Stats);
    // Realpath resolves to denied directory
    mockRealpath.mockResolvedValue(path.join(homedir(), '.ssh', 'authorized_keys') as unknown as string);

    handleWebCommand({ type: 'fs.write', path: forbiddenPath, content: 'hello', requestId: 'req-forbidden-existing' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-forbidden-existing',
      status: 'error',
      error: 'forbidden_path',
    });
  });

  it('refuses to write an existing file outside the owning session project directory', async () => {
    const projectDir = path.join(homedir(), 'project');
    const outsidePath = path.join(homedir(), 'other', 'outside.txt');
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({ name: 'deck_project_brain', projectDir } as never);
    mockStat.mockResolvedValue({ mtimeMs: 1 } as fsp.Stats);
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({
      type: 'fs.write',
      path: outsidePath,
      content: 'must-not-write',
      requestId: 'write-session-outside',
      sessionName: 'deck_project_brain',
    }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'write-session-outside',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
  });

  it('refuses a scoped mkdir when the created path resolves outside the project root', async () => {
    const projectDir = path.join(homedir(), 'project');
    const requestedPath = path.join(projectDir, 'linked-dir');
    const escapedPath = path.join(homedir(), 'other');
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({ name: 'deck_project_brain', projectDir } as never);
    mockRealpath.mockImplementation(async (target) => {
      const value = String(target);
      return value === requestedPath ? escapedPath : value;
    });

    handleWebCommand({
      type: 'fs.mkdir',
      path: requestedPath,
      requestId: 'mkdir-session-symlink',
      sessionName: 'deck_project_brain',
    }, mockServerLink as any);
    await flushAsync();

    expect(mockMkdir).toHaveBeenCalledWith(requestedPath, { recursive: true });
    expect(sent[0]).toMatchObject({
      type: 'fs.mkdir_response',
      requestId: 'mkdir-session-symlink',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
  });

  it('writes content above 1MB when it is within the 5MB save limit', async () => {
    const allowedPath = path.join(homedir(), 'medium-file.txt');
    const mediumContent = 'x'.repeat(1_048_577);

    mockStat
      .mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      .mockResolvedValueOnce({ mtimeMs: 2000 } as fsp.Stats);
    mockRealpath
      .mockResolvedValueOnce(homedir() as unknown as string)
      .mockResolvedValueOnce(allowedPath as unknown as string);
    mockLstat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockWriteFile.mockResolvedValueOnce(undefined);

    handleWebCommand({ type: 'fs.write', path: allowedPath, content: mediumContent, requestId: 'req-medium' }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).toHaveBeenCalledWith(allowedPath, mediumContent, { encoding: 'utf-8', flag: 'wx' });
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-medium',
      status: 'ok',
    });
  });

  it('returns file_too_large when content exceeds 5MB', async () => {
    const allowedPath = path.join(homedir(), 'big-file.txt');
    const largeContent = 'x'.repeat(FS_WRITE_MAX_BYTES + 1);

    handleWebCommand({ type: 'fs.write', path: allowedPath, content: largeContent, requestId: 'req-toolarge' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-toolarge',
      status: 'error',
      error: 'file_too_large',
    });
  });

  it('uses Buffer.byteLength for size check (not string.length)', async () => {
    // A string of CJK characters: each is 3 bytes in UTF-8
    // This is under 5MB by character count but over 5MB by UTF-8 bytes.
    const allowedPath = path.join(homedir(), 'cjk-file.txt');
    const cjkContent = '中'.repeat(Math.floor(FS_WRITE_MAX_BYTES / 3) + 1);
    expect(cjkContent.length).toBeLessThanOrEqual(FS_WRITE_MAX_BYTES);
    expect(Buffer.byteLength(cjkContent, 'utf-8')).toBeGreaterThan(FS_WRITE_MAX_BYTES);

    handleWebCommand({ type: 'fs.write', path: allowedPath, content: cjkContent, requestId: 'req-cjk-toolarge' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-cjk-toolarge',
      status: 'error',
      error: 'file_too_large',
    });
  });

  it('returns parent_not_found when parent directory does not exist', async () => {
    const noParentPath = path.join(homedir(), 'nonexistent-dir', 'file.txt');
    // File doesn't exist
    mockStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    // Parent realpath throws (parent doesn't exist)
    mockRealpath.mockRejectedValue(Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' }));

    handleWebCommand({ type: 'fs.write', path: noParentPath, content: 'hello', requestId: 'req-noparent' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-noparent',
      status: 'error',
      error: 'parent_not_found',
    });
  });

  it('writes successfully and returns new mtime', async () => {
    const filePath = path.join(homedir(), 'test-write.txt');
    const content = 'hello world';
    const newMtime = 1700000000000;

    // File exists
    mockStat
      .mockResolvedValueOnce({ mtimeMs: 1000 } as fsp.Stats)  // initial stat for existence check
      .mockResolvedValueOnce({ mtimeMs: newMtime } as fsp.Stats); // post-write stat
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockWriteFile.mockResolvedValue(undefined);

    handleWebCommand({ type: 'fs.write', path: filePath, content, requestId: 'req-ok' }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).toHaveBeenCalledWith(filePath, content, 'utf-8');
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-ok',
      status: 'ok',
      mtime: newMtime,
    });
  });

  it('creates a file atomically when createOnly is true', async () => {
    const filePath = path.join(homedir(), 'new-create-only.txt');
    const parentPath = path.dirname(filePath);
    const content = '';
    const newMtime = 1700000000100;

    mockStat
      .mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      .mockResolvedValueOnce({ mtimeMs: newMtime } as fsp.Stats);
    mockRealpath
      .mockResolvedValueOnce(parentPath as unknown as string)
      .mockResolvedValueOnce(filePath as unknown as string);
    mockWriteFile.mockResolvedValue(undefined);

    handleWebCommand({ type: 'fs.write', path: filePath, content, requestId: 'req-create-only', createOnly: true }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).toHaveBeenCalledWith(filePath, content, { encoding: 'utf-8', flag: 'wx' });
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-create-only',
      status: 'ok',
      mtime: newMtime,
    });
  });

  it('does not overwrite an existing file when createOnly is true', async () => {
    const filePath = path.join(homedir(), 'existing-create-only.txt');

    mockStat.mockResolvedValue({ mtimeMs: 1000 } as fsp.Stats);
    mockRealpath.mockResolvedValue(filePath as unknown as string);

    handleWebCommand({ type: 'fs.write', path: filePath, content: '', requestId: 'req-existing-create-only', createOnly: true }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-existing-create-only',
      status: 'error',
      error: FS_WRITE_ERROR.FILE_EXISTS,
    });
  });

  it('reports file_exists if a createOnly write loses the creation race', async () => {
    const filePath = path.join(homedir(), 'race-create-only.txt');
    const parentPath = path.dirname(filePath);

    mockStat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockRealpath.mockResolvedValueOnce(parentPath as unknown as string);
    mockWriteFile.mockRejectedValueOnce(Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' }));

    handleWebCommand({ type: 'fs.write', path: filePath, content: '', requestId: 'req-create-race', createOnly: true }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-create-race',
      status: 'error',
      error: FS_WRITE_ERROR.FILE_EXISTS,
    });
  });

  it('sanitizes unexpected write errors instead of returning raw host paths', async () => {
    const filePath = path.join(homedir(), 'raw-error.txt');
    const rawError = new Error(`EACCES: permission denied, open '${path.join(homedir(), '.ssh', 'id_rsa')}'`);

    mockStat.mockResolvedValue({ mtimeMs: 1000 } as fsp.Stats);
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockWriteFile.mockRejectedValue(rawError);

    handleWebCommand({ type: 'fs.write', path: filePath, content: 'updated', requestId: 'req-raw-error' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-raw-error',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.INTERNAL_ERROR,
    });
    expect(JSON.stringify(sent[0])).not.toContain('.ssh');
    expect(JSON.stringify(sent[0])).not.toContain('EACCES');
  });

  it('returns invalid_request error (not silent hang) when path is missing', async () => {
    handleWebCommand({ type: 'fs.write', content: 'hello', requestId: 'req-no-path' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-no-path',
      status: 'error',
      error: 'invalid_request',
    });
  });

  it('returns invalid_request error when content is missing', async () => {
    handleWebCommand({ type: 'fs.write', path: '/tmp/test.txt', requestId: 'req-no-content' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-no-content',
      status: 'error',
      error: 'invalid_request',
    });
  });

  it('silently returns (no crash) when requestId is also missing', async () => {
    // No requestId means we can't send a response, but we shouldn't crash
    handleWebCommand({ type: 'fs.write', path: '/tmp/test.txt', content: 'hello' }, mockServerLink as any);
    await flushAsync();

    // No response sent (no requestId to respond to)
    expect(sent).toHaveLength(0);
  });

  it('symlink escape — realpath of file resolving into ~/.ssh is rejected', async () => {
    // A path that looks allowed but resolves to denied dir via symlink
    const symlinkPath = path.join(homedir(), 'link-to-secret.txt');
    mockStat.mockResolvedValue({ mtimeMs: 1000 } as fsp.Stats);
    // Symlink resolves into .ssh
    mockRealpath.mockResolvedValue(path.join(homedir(), '.ssh', 'id_rsa') as unknown as string);

    handleWebCommand({ type: 'fs.write', path: symlinkPath, content: 'evil', requestId: 'req-symlink' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-symlink',
      status: 'error',
      error: 'forbidden_path',
    });
  });

  it.each([false, true])('writes base64 as binary bytes (existing=%s)', async (existing) => {
    const filePath = path.join(homedir(), 'binary-write.bin');
    const bytes = Buffer.from([0, 255, 128, 65]);
    const mtime = 2000;
    if (existing) {
      mockStat.mockResolvedValueOnce({ mtimeMs: 1000 } as fsp.Stats);
      mockRealpath.mockResolvedValueOnce(filePath as unknown as string);
    } else {
      mockStat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockRealpath.mockResolvedValueOnce(path.dirname(filePath) as unknown as string);
    }
    mockStat.mockResolvedValueOnce({ mtimeMs: mtime } as fsp.Stats);
    if (!existing) mockRealpath.mockResolvedValueOnce(filePath as unknown as string);
    mockWriteFile.mockResolvedValue(undefined);

    handleWebCommand({ type: 'fs.write', path: filePath, content: bytes.toString('base64'), encoding: 'base64', requestId: 'req-binary' }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).toHaveBeenCalledTimes(1);
    if (existing) {
      expect(mockWriteFile).toHaveBeenCalledWith(filePath, bytes);
    } else {
      expect(mockWriteFile).toHaveBeenCalledWith(filePath, bytes, { flag: 'wx' });
    }
    expect(sent[0]).toMatchObject({ status: 'ok', mtime });
  });

  it('writes an existing symlink only through its allowed real target', async () => {
    const linkPath = path.join(homedir(), 'allowed-link.txt');
    const realPath = path.join(homedir(), 'allowed-target.txt');
    mockStat.mockResolvedValue({ mtimeMs: 1000 } as fsp.Stats);
    mockRealpath.mockResolvedValue(realPath as unknown as string);
    mockLstat.mockResolvedValue({ isSymbolicLink: () => true } as fsp.Stats);
    mockWriteFile.mockResolvedValue(undefined);

    handleWebCommand({ type: 'fs.write', path: linkPath, content: 'updated', requestId: 'req-allowed-link' }, mockServerLink as any);
    await flushAsync();

    expect(mockStat).toHaveBeenCalledWith(linkPath);
    expect(mockWriteFile).toHaveBeenCalledWith(realPath, 'updated', 'utf-8');
    expect(sent[0]).toMatchObject({ status: 'ok', resolvedPath: realPath });
  });

  it('rejects a dangling symlink even when stat reports its target missing', async () => {
    const linkPath = path.join(homedir(), 'dangling-link.txt');
    mockStat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockRealpath.mockResolvedValueOnce(path.dirname(linkPath) as unknown as string);
    mockLstat.mockResolvedValueOnce({ isSymbolicLink: () => true } as fsp.Stats);

    handleWebCommand({ type: 'fs.write', path: linkPath, content: 'blocked', requestId: 'req-dangling-link' }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH });
  });

  it('fails closed when a new target appears as a symlink after the initial existence check', async () => {
    const filePath = path.join(homedir(), 'new-link-to-secret.txt');
    const parentPath = path.dirname(filePath);

    mockStat.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockRealpath.mockResolvedValueOnce(parentPath as unknown as string);
    mockLstat.mockResolvedValueOnce({ isSymbolicLink: () => true } as fsp.Stats);

    handleWebCommand({ type: 'fs.write', path: filePath, content: 'evil', requestId: 'req-new-symlink' }, mockServerLink as any);
    await flushAsync();

    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-new-symlink',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
    expect(JSON.stringify(sent[0])).not.toContain('.ssh');
  });
});

describe('fs.rename and fs.delete handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
    mockServerLink.send.mockImplementation((msg: unknown) => { sent.push(msg); });
    mockStat.mockResolvedValue({ mtimeMs: 1000 } as fsp.Stats);
    mockRename.mockResolvedValue(undefined);
    mockRm.mockResolvedValue(undefined);
    __resetFsGitCachesForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renames an allowed file when the destination does not exist', async () => {
    const oldPath = path.join(homedir(), 'project', 'old.txt');
    const newPath = path.join(homedir(), 'project', 'new.txt');
    mockLstat.mockImplementation(async (target) => {
      if (String(target) === oldPath) return { isSymbolicLink: () => false } as fsp.Stats;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({ type: FS_TRANSPORT_MSG.RENAME, path: oldPath, newPath, requestId: 'rename-ok' }, mockServerLink as any);
    await flushAsync();

    expect(mockRename).toHaveBeenCalledWith(oldPath, newPath);
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
      requestId: 'rename-ok',
      status: 'ok',
      path: oldPath,
      newPath,
    });
  });

  it('renames a file inside the owning session project directory', async () => {
    const projectDir = path.join(homedir(), 'project');
    const oldPath = path.join(projectDir, 'old.txt');
    const newPath = path.join(projectDir, 'new.txt');
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({ name: 'deck_proj_brain', projectDir } as never);
    mockLstat.mockImplementation(async (target) => {
      if (String(target) === oldPath) return { isSymbolicLink: () => false } as fsp.Stats;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({ type: FS_TRANSPORT_MSG.RENAME, path: oldPath, newPath, requestId: 'rename-session-ok', sessionName: 'deck_proj_brain' }, mockServerLink as any);
    await flushAsync();

    expect(mockRename).toHaveBeenCalledWith(oldPath, newPath);
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
      requestId: 'rename-session-ok',
      status: 'ok',
    });
  });

  it('refuses to rename a file outside the owning session project directory', async () => {
    const projectDir = path.join(homedir(), 'project');
    const oldPath = path.join(homedir(), 'other', 'old.txt');
    const newPath = path.join(projectDir, 'new.txt');
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({ name: 'deck_proj_brain', projectDir } as never);
    mockLstat.mockImplementation(async (target) => {
      if (String(target) === oldPath) return { isSymbolicLink: () => false } as fsp.Stats;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({ type: FS_TRANSPORT_MSG.RENAME, path: oldPath, newPath, requestId: 'rename-session-outside', sessionName: 'deck_proj_brain' }, mockServerLink as any);
    await flushAsync();

    expect(mockRename).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
      requestId: 'rename-session-outside',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
  });

  it('does not overwrite an existing destination while renaming', async () => {
    const oldPath = path.join(homedir(), 'project', 'old.txt');
    const newPath = path.join(homedir(), 'project', 'new.txt');
    mockLstat.mockResolvedValue({ isSymbolicLink: () => false } as fsp.Stats);
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({ type: FS_TRANSPORT_MSG.RENAME, path: oldPath, newPath, requestId: 'rename-exists' }, mockServerLink as any);
    await flushAsync();

    expect(mockRename).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.RENAME_RESPONSE,
      requestId: 'rename-exists',
      status: 'error',
      error: 'file_exists',
    });
  });

  it('deletes an allowed file or directory recursively after the browser has confirmed', async () => {
    const targetPath = path.join(homedir(), 'project', 'old.txt');
    mockLstat.mockResolvedValue({ isSymbolicLink: () => false } as fsp.Stats);
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({ type: FS_TRANSPORT_MSG.DELETE, path: targetPath, requestId: 'delete-ok' }, mockServerLink as any);
    await flushAsync();

    expect(mockRm).toHaveBeenCalledWith(targetPath, { recursive: true, force: false });
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.DELETE_RESPONSE,
      requestId: 'delete-ok',
      status: 'ok',
      path: targetPath,
    });
  });

  it('refuses to delete a file outside the owning session project directory', async () => {
    const projectDir = path.join(homedir(), 'project');
    const targetPath = path.join(homedir(), 'other', 'old.txt');
    vi.spyOn(sessionStore, 'getSession').mockReturnValue({ name: 'deck_proj_brain', projectDir } as never);
    mockLstat.mockResolvedValue({ isSymbolicLink: () => false } as fsp.Stats);
    mockRealpath.mockImplementation(async (target) => String(target));

    handleWebCommand({ type: FS_TRANSPORT_MSG.DELETE, path: targetPath, requestId: 'delete-session-outside', sessionName: 'deck_proj_brain' }, mockServerLink as any);
    await flushAsync();

    expect(mockRm).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.DELETE_RESPONSE,
      requestId: 'delete-session-outside',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
  });

  it('refuses to delete symbolic links', async () => {
    const targetPath = path.join(homedir(), 'project', 'link.txt');
    mockLstat.mockResolvedValue({ isSymbolicLink: () => true } as fsp.Stats);

    handleWebCommand({ type: FS_TRANSPORT_MSG.DELETE, path: targetPath, requestId: 'delete-link' }, mockServerLink as any);
    await flushAsync();

    expect(mockRm).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({
      type: FS_TRANSPORT_MSG.DELETE_RESPONSE,
      requestId: 'delete-link',
      status: 'error',
      error: 'forbidden_path',
    });
  });
});

describe('fs.write mtime conflict detection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
    mockServerLink.send.mockImplementation((msg: unknown) => { sent.push(msg); });
    __resetFsGitCachesForTests();
  });

  it('passes when expectedMtime matches disk mtime', async () => {
    const filePath = path.join(homedir(), 'test-match.txt');
    const content = 'updated content';
    const mtime = 1700000000000;
    const newMtime = 1700000001000;

    mockStat
      .mockResolvedValueOnce({ mtimeMs: mtime } as fsp.Stats)
      .mockResolvedValueOnce({ mtimeMs: mtime } as fsp.Stats)  // conflict check
      .mockResolvedValueOnce({ mtimeMs: newMtime } as fsp.Stats); // post-write
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockWriteFile.mockResolvedValue(undefined);

    handleWebCommand({ type: 'fs.write', path: filePath, content, requestId: 'req-match', expectedMtime: mtime }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-match',
      status: 'ok',
      mtime: newMtime,
    });
  });

  it('returns conflict when expectedMtime does not match disk', async () => {
    const filePath = path.join(homedir(), 'test-conflict.txt');
    const content = 'my changes';
    const expectedMtime = 1700000000000;
    const diskMtime = 1700000005000; // different — file was modified
    const diskContent = 'disk content';

    mockStat
      .mockResolvedValueOnce({ mtimeMs: diskMtime } as fsp.Stats) // existence check
      .mockResolvedValueOnce({ mtimeMs: diskMtime } as fsp.Stats); // conflict check
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockReadFile.mockResolvedValue(diskContent as unknown as Buffer);

    handleWebCommand({ type: 'fs.write', path: filePath, content, requestId: 'req-conflict', expectedMtime }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-conflict',
      status: 'conflict',
      diskContent,
      diskMtime,
    });
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('caps diskContent at 1MB in conflict response', async () => {
    const filePath = path.join(homedir(), 'test-large-conflict.txt');
    const content = 'my changes';
    const expectedMtime = 1700000000000;
    const diskMtime = 1700000005000;
    // Large disk content: > 1MB bytes
    const largeDiskContent = 'a'.repeat(1_100_000);

    mockStat
      .mockResolvedValueOnce({ mtimeMs: diskMtime } as fsp.Stats)
      .mockResolvedValueOnce({ mtimeMs: diskMtime } as fsp.Stats);
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockReadFile.mockResolvedValue(largeDiskContent as unknown as Buffer);

    handleWebCommand({ type: 'fs.write', path: filePath, content, requestId: 'req-large-conflict', expectedMtime }, mockServerLink as any);
    await flushAsync();

    const resp = sent[0] as any;
    expect(resp.status).toBe('conflict');
    expect(resp.diskContent).toHaveLength(1_048_576);
  });
});

describe('fs.read handler — mtime field', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
    mockServerLink.send.mockImplementation((msg: unknown) => { sent.push(msg); });
    __resetFsGitCachesForTests();
  });

  it('includes mtime in successful text read response', async () => {
    const filePath = path.join(homedir(), 'test-read.txt');
    const mtime = 1700000000000;

    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockStat.mockResolvedValue({ size: 100, mtimeMs: mtime } as fsp.Stats);
    mockReadFile.mockResolvedValue('hello world' as unknown as Buffer);

    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-read-mtime' }, mockServerLink as any);
    await flushAsync();

    expect(sent[0]).toMatchObject({
      type: 'fs.read_response',
      requestId: 'req-read-mtime',
      status: 'ok',
      mtime,
    });
  });

  it('reuses cached text content when file signature is unchanged', async () => {
    const filePath = path.join(homedir(), 'cached-read.txt');
    const mtime = 1700000000000;
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockStat.mockResolvedValue({ size: 100, mtimeMs: mtime } as fsp.Stats);
    mockReadFile.mockResolvedValue('hello cache' as unknown as Buffer);

    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-read-1' }, mockServerLink as any);
    await flushAsync();
    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-read-2' }, mockServerLink as any);
    await flushAsync();

    expect(mockReadFile).toHaveBeenCalledTimes(1);
    expect((sent[1] as any).content).toBe('hello cache');
  });

  it('single-flights concurrent reads for the same file', async () => {
    const filePath = path.join(homedir(), 'inflight-read.txt');
    const mtime = 1700000000000;
    let release: ((value: string) => void) | null = null;
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockStat.mockResolvedValue({ size: 100, mtimeMs: mtime } as fsp.Stats);
    mockReadFile.mockImplementation(() => new Promise((resolve) => { release = resolve as (value: string) => void; }) as any);

    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-inflight-1' }, mockServerLink as any);
    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-inflight-2' }, mockServerLink as any);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mockReadFile).toHaveBeenCalledTimes(1);

    release?.('shared content');
    await flushAsync();

    expect(sent).toHaveLength(2);
    expect((sent[0] as any).content).toBe('shared content');
    expect((sent[1] as any).content).toBe('shared content');
  });

  it('invalidates cached reads after fs.write succeeds', async () => {
    const filePath = path.join(homedir(), 'cache-invalidated.txt');
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockStat
      .mockResolvedValueOnce({ size: 100, mtimeMs: 1000 } as fsp.Stats)
      .mockResolvedValueOnce({ size: 100, mtimeMs: 1000 } as fsp.Stats)
      .mockResolvedValueOnce({ mtimeMs: 2000 } as fsp.Stats)
      .mockResolvedValueOnce({ size: 120, mtimeMs: 3000 } as fsp.Stats);
    mockReadFile
      .mockResolvedValueOnce('before write' as unknown as Buffer)
      .mockResolvedValueOnce('after write' as unknown as Buffer);
    mockWriteFile.mockResolvedValue(undefined);

    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-pre-write' }, mockServerLink as any);
    await flushAsync();
    handleWebCommand({ type: 'fs.write', path: filePath, content: 'updated', requestId: 'req-write-ok' }, mockServerLink as any);
    await flushAsync();
    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-post-write' }, mockServerLink as any);
    await flushAsync();

    expect(mockReadFile).toHaveBeenCalledTimes(2);
    expect((sent.find((msg: any) => msg.requestId === 'req-post-write') as any)?.content).toBe('after write');
  });

  it('blocks tab-share fs.write outside projectDir even when only sessionId is provided, while permitting writes inside projectDir', async () => {
    const projectDir = path.join(homedir(), 'tab-write-proj');
    const outsidePath = path.join(homedir(), 'outside-secret.txt');
    const insidePath = path.join(projectDir, 'notes.txt');
    const getSessionSpy = vi.spyOn(sessionStore, 'getSession').mockImplementation((name: string) => (
      name === 'deck_tab_write'
        ? { name: 'deck_tab_write', projectName: 'proj', role: 'brain', agentType: 'codex', state: 'idle', projectDir, restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1 }
        : undefined
    ));
    try {
      const tabActor = {
        actorUserId: 'part-1',
        origin: 'shared-tab',
        snapshot: { target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_tab_write' }, effectiveRole: 'participant' },
      };

      mockRealpath.mockImplementation(async (target) => String(target) as unknown as string);
      handleWebCommand({
        type: 'fs.write',
        sessionId: 'deck_tab_write',
        path: outsidePath,
        content: 'pwned',
        requestId: 'req-write-escape',
        sharedActor: tabActor,
      }, mockServerLink as any);
      await flushAsync();
      expect(sent[0]).toMatchObject({ requestId: 'req-write-escape', status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH });
      expect(mockWriteFile).not.toHaveBeenCalled();

      mockLstat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      mockWriteFile.mockResolvedValue(undefined);
      mockStat.mockResolvedValue({ mtimeMs: 4000 } as fsp.Stats);
      handleWebCommand({
        type: 'fs.write',
        sessionId: 'deck_tab_write',
        path: insidePath,
        content: 'allowed edit',
        requestId: 'req-write-inside',
        sharedActor: tabActor,
      }, mockServerLink as any);
      await flushAsync();
      expect(sent[1]).toMatchObject({ requestId: 'req-write-inside', status: 'ok', resolvedPath: insidePath });
      expect(mockWriteFile).toHaveBeenCalledTimes(1);
    } finally {
      getSessionSpy.mockRestore();
    }
  });

  it('supports statOnly and pre-read maxBytes limit in fs.read without reading file bytes', async () => {
    const filePath = path.join(homedir(), 'huge-doc.docx');
    const limit = 50 * 1024 * 1024;
    mockRealpath.mockResolvedValue(filePath as unknown as string);
    mockStat.mockResolvedValue({ size: limit + 1, mtimeMs: 1700000000000, isFile: () => true } as fsp.Stats);

    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-stat-only', statOnly: true }, mockServerLink as any);
    await flushAsync();
    expect(sent[0]).toMatchObject({
      type: 'fs.read_response',
      requestId: 'req-stat-only',
      status: 'ok',
      size: limit + 1,
      mtime: 1700000000000,
    });
    expect(mockReadFile).not.toHaveBeenCalled();

    handleWebCommand({ type: 'fs.read', path: filePath, requestId: 'req-over-maxbytes', encoding: 'base64', maxBytes: limit }, mockServerLink as any);
    await flushAsync();
    expect(sent[1]).toMatchObject({
      type: 'fs.read_response',
      requestId: 'req-over-maxbytes',
      status: 'error',
      error: 'file_too_large',
      size: limit + 1,
    });
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('enforces strict mtime equality (0.5ms drift conflicts), non-creating handle stat/write for requireExisting text writes, and fs.rename preconditions without affecting plain writes', async () => {
    const workDir = path.join(homedir(), 'work');
    const filePath = path.join(workDir, 'wopi-target.docx');
    const stagePath = path.join(workDir, '.oo-stage-1234-wopi-target.docx');
    mockRealpath.mockImplementation(async (target) => String(target) as unknown as string);
    const waitSent = async (idx: number) => {
      for (let i = 0; i < 25 && sent.length <= idx; i += 1) {
        await flushAsync();
      }
    };

    let targetStat: { mtimeMs: number; size: number; dev: number; ino: number } | null = null;
    mockStat.mockImplementation(async (target) => {
      const p = String(target);
      if (p === filePath) {
        if (!targetStat) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return {
          ...targetStat,
          isDirectory: () => false,
          isFile: () => true,
        } as unknown as fsp.Stats;
      }
      if (p === workDir) {
        return {
          mtimeMs: 1000,
          size: 0,
          dev: 1,
          ino: 10,
          isDirectory: () => true,
          isFile: () => false,
        } as unknown as fsp.Stats;
      }
      // stage file
      return {
        mtimeMs: 1000,
        size: 12,
        dev: 1,
        ino: 50,
        isDirectory: () => false,
        isFile: () => true,
      } as unknown as fsp.Stats;
    });
    mockLstat.mockImplementation(async (target) => {
      const p = String(target);
      if (p === filePath && !targetStat) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return {
        isSymbolicLink: () => false,
        isDirectory: () => p === workDir,
        isFile: () => p !== workDir,
      } as unknown as fsp.Stats;
    });
    mockReadFile.mockResolvedValue('disk-contents' as unknown as Buffer);

    // 1. fs.write with requireExisting=true fails with ENOENT when target is absent
    handleWebCommand({
      type: 'fs.write',
      path: filePath,
      content: 'updated',
      requireExisting: true,
      requestId: 'req-write-req-existing-enoent',
    }, mockServerLink as any);
    await waitSent(0);
    expect(sent[0]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-write-req-existing-enoent',
      status: 'error',
      error: 'ENOENT',
    });
    expect(mockWriteFile).not.toHaveBeenCalled();

    // 2. fs.write requireExisting=true when file is deleted after initial stat fails with ENOENT at non-creating open() without fsWriteFile
    targetStat = { mtimeMs: 1000, size: 10, dev: 1, ino: 101 };
    mockOpen.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    handleWebCommand({
      type: 'fs.write',
      path: filePath,
      content: 'updated',
      requireExisting: true,
      expectedMtime: 1000,
      requestId: 'req-write-open-enoent',
    }, mockServerLink as any);
    await waitSent(1);
    expect(sent[1]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-write-open-enoent',
      status: 'error',
      error: 'ENOENT',
    });
    expect(mockWriteFile).not.toHaveBeenCalled();

    // 3. fs.write requireExisting=true with expectedIno mismatch opens existing handle (never O_CREAT, never fsWriteFile), stats handle, and returns conflict
    const callOrder: string[] = [];
    const conflictHandle = {
      stat: vi.fn(async () => {
        callOrder.push('stat');
        return { mtimeMs: 1000, size: 10, dev: 1, ino: 202 };
      }),
      readFile: vi.fn(async () => 'disk-contents'),
      truncate: vi.fn(async () => { callOrder.push('truncate'); }),
      write: vi.fn(async (_buf: Buffer) => { callOrder.push('write'); return { bytesWritten: _buf.byteLength }; }),
      close: vi.fn(async () => { callOrder.push('close'); }),
    };
    mockOpen.mockResolvedValueOnce(conflictHandle as unknown as fsp.FileHandle);
    targetStat = { mtimeMs: 1000, size: 10, dev: 1, ino: 202 };
    handleWebCommand({
      type: 'fs.write',
      path: filePath,
      content: 'updated',
      requireExisting: true,
      expectedMtime: 1000,
      expectedSize: 10,
      expectedDev: 1,
      expectedIno: 101,
      requestId: 'req-write-ino-conflict',
    }, mockServerLink as any);
    await waitSent(2);
    expect(sent[2]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-write-ino-conflict',
      status: 'conflict',
      diskMtime: 1000,
    });
    expect(mockOpen).toHaveBeenCalled();
    const openFlagsArg = Number(mockOpen.mock.calls.at(-1)?.[1] ?? 0);
    expect(openFlagsArg & fsConstants.O_CREAT).toBe(0);
    expect(conflictHandle.truncate).not.toHaveBeenCalled();
    expect(conflictHandle.write).not.toHaveBeenCalled();
    expect(conflictHandle.close).toHaveBeenCalledTimes(1);
    expect(mockWriteFile).not.toHaveBeenCalled();

    // 4. fs.write requireExisting=true happy path opens existing handle, calls stat BEFORE truncate/write, never calls fsWriteFile
    const okOrder: string[] = [];
    let handleStatCount = 0;
    const okHandle = {
      stat: vi.fn(async () => {
        handleStatCount += 1;
        okOrder.push(`stat-${handleStatCount}`);
        return handleStatCount === 1
          ? { mtimeMs: 1000, size: 10, dev: 1, ino: 101 }
          : { mtimeMs: 2000, size: 7, dev: 1, ino: 101 };
      }),
      readFile: vi.fn(async () => 'disk-contents'),
      truncate: vi.fn(async () => { okOrder.push('truncate'); }),
      write: vi.fn(async (buf: Buffer) => { okOrder.push('write'); return { bytesWritten: buf.byteLength }; }),
      close: vi.fn(async () => { okOrder.push('close'); }),
    };
    mockOpen.mockResolvedValueOnce(okHandle as unknown as fsp.FileHandle);
    targetStat = { mtimeMs: 1000, size: 10, dev: 1, ino: 101 };
    handleWebCommand({
      type: 'fs.write',
      path: filePath,
      content: 'updated',
      requireExisting: true,
      expectedMtime: 1000,
      expectedSize: 10,
      expectedDev: 1,
      expectedIno: 101,
      requestId: 'req-write-req-existing-ok',
    }, mockServerLink as any);
    await waitSent(3);
    expect(sent[3]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-write-req-existing-ok',
      status: 'ok',
      mtime: 2000,
    });
    expect(okOrder).toEqual(['stat-1', 'truncate', 'write', 'stat-2', 'close']);
    expect(mockWriteFile).not.toHaveBeenCalled();

    // 5. Ordinary fs.write (FileEditor path): 0.5 ms mtime difference MUST conflict and leave disk content untouched
    targetStat = { mtimeMs: 1700000000000.5, size: 10, dev: 1, ino: 101 };
    handleWebCommand({
      type: 'fs.write',
      path: filePath,
      content: 'overwrite-attempt',
      expectedMtime: 1700000000000,
      requestId: 'req-write-half-ms-conflict',
    }, mockServerLink as any);
    await waitSent(4);
    expect(sent[4]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-write-half-ms-conflict',
      status: 'conflict',
      diskMtime: 1700000000000.5,
    });
    expect(mockWriteFile).not.toHaveBeenCalled();

    // 6. Ordinary fs.write without requireExisting still creates a missing file
    targetStat = null;
    mockWriteFile.mockImplementationOnce(async () => {
      targetStat = { mtimeMs: 5000, size: 7, dev: 1, ino: 303 };
    });
    handleWebCommand({
      type: 'fs.write',
      path: filePath,
      content: 'created',
      requestId: 'req-write-plain-create',
    }, mockServerLink as any);
    await waitSent(5);
    expect(sent[5]).toMatchObject({
      type: 'fs.write_response',
      requestId: 'req-write-plain-create',
      status: 'ok',
    });
    expect(mockWriteFile).toHaveBeenCalledTimes(1);

    // 7. fs.rename with requireExisting=true fails with ENOENT without overwriting or resurrecting deleted target
    targetStat = null;
    handleWebCommand({
      type: 'fs.rename',
      path: stagePath,
      newPath: filePath,
      overwrite: true,
      requireExisting: true,
      requestId: 'req-rename-enoent',
    }, mockServerLink as any);
    await waitSent(6);
    expect(sent[6]).toMatchObject({
      type: 'fs.rename_response',
      requestId: 'req-rename-enoent',
      status: 'error',
      error: 'ENOENT',
    });
    expect(mockRename).not.toHaveBeenCalled();

    // 8. fs.rename with expectedSize mismatch returns conflict without renaming
    targetStat = { mtimeMs: 1000, size: 99, dev: 1, ino: 101 };
    handleWebCommand({
      type: 'fs.rename',
      path: stagePath,
      newPath: filePath,
      overwrite: true,
      requireExisting: true,
      expectedMtime: 1000,
      expectedSize: 10,
      expectedDev: 1,
      expectedIno: 101,
      requestId: 'req-rename-conflict',
    }, mockServerLink as any);
    await waitSent(7);
    expect(sent[7]).toMatchObject({
      type: 'fs.rename_response',
      requestId: 'req-rename-conflict',
      status: 'conflict',
      diskMtime: 1000,
    });
    expect(mockRename).not.toHaveBeenCalled();
  });

  it('serializes concurrent P->Q moves against active WOPI binary/text conditional saves so P is neither moved mid-save nor recreated after move', async () => {
    const workDir = path.join(homedir(), 'work');
    const pathP = path.join(workDir, 'doc-p.docx');
    const pathQ = path.join(workDir, 'doc-q.docx');
    const stagePath = path.join(workDir, '.oo-stage-9999-doc-p.docx');
    const textPathP = path.join(workDir, 'note-p.md');
    const textPathQ = path.join(workDir, 'note-q.md');
    mockRealpath.mockImplementation(async (target) => String(target) as unknown as string);
    const waitSent = async (minLen: number) => {
      for (let i = 0; i < 40 && sent.length < minLen; i += 1) {
        await flushAsync();
      }
    };

    const existingFiles = new Set<string>([workDir, pathP, stagePath, textPathP]);
    const renameCalls: Array<{ from: string; to: string }> = [];
    let holdWopiFinalStat: { promise: Promise<void>; resolve: () => void; reached: Promise<void>; markReached: () => void } | null = null;
    let holdUserMoveRename: { promise: Promise<void>; resolve: () => void; reached: Promise<void>; markReached: () => void } | null = null;

    const makeGate = () => {
      let resolve!: () => void;
      let markReached!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      const reached = new Promise<void>((r) => { markReached = r; });
      return { promise, resolve, reached, markReached };
    };

    mockStat.mockImplementation(async (target) => {
      const p = String(target);
      if (p === pathP && holdWopiFinalStat) {
        holdWopiFinalStat.markReached();
        await holdWopiFinalStat.promise;
        holdWopiFinalStat = null;
      }
      if (!existingFiles.has(p)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return {
        mtimeMs: 1000,
        size: p === workDir ? 0 : 12,
        dev: 1,
        ino: 101,
        isDirectory: () => p === workDir,
        isFile: () => p !== workDir,
      } as unknown as fsp.Stats;
    });
    mockLstat.mockImplementation(async (target) => {
      const p = String(target);
      if (!existingFiles.has(p)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return {
        isSymbolicLink: () => false,
        isDirectory: () => p === workDir,
        isFile: () => p !== workDir,
      } as unknown as fsp.Stats;
    });
    mockRename.mockImplementation(async (from, to) => {
      const f = String(from);
      const t = String(to);
      if (f === pathP && t === pathQ && holdUserMoveRename) {
        holdUserMoveRename.markReached();
        await holdUserMoveRename.promise;
        holdUserMoveRename = null;
      }
      renameCalls.push({ from: f, to: t });
      existingFiles.delete(f);
      existingFiles.add(t);
    });

    // 1. Binary WOPI commit (stage -> P) paused at final stat(P); concurrent user move (P -> Q) MUST wait for P's lock
    //    rather than racing between stat(P) and fsRename(stage, P).
    holdWopiFinalStat = makeGate();
    handleWebCommand({
      type: 'fs.rename',
      path: stagePath,
      newPath: pathP,
      overwrite: true,
      requireExisting: true,
      expectedMtime: 1000,
      expectedSize: 12,
      expectedDev: 1,
      expectedIno: 101,
      requestId: 'req-wopi-commit-1',
    }, mockServerLink as any);
    await holdWopiFinalStat.reached;

    handleWebCommand({
      type: 'fs.rename',
      path: pathP,
      newPath: pathQ,
      requestId: 'req-user-move-1',
    }, mockServerLink as any);
    await flushAsync();
    await flushAsync();
    expect(renameCalls).toEqual([]); // User move P->Q blocked on P's lock while WOPI commit holds P

    holdWopiFinalStat.resolve();
    await waitSent(2);
    expect(renameCalls).toEqual([
      { from: stagePath, to: pathP },
      { from: pathP, to: pathQ },
    ]);
    expect(existingFiles.has(pathP)).toBe(false);
    expect(existingFiles.has(pathQ)).toBe(true);

    // 2. Reverse race: user move (P -> Q) starts first and moves P -> Q; queued WOPI binary save (stage -> P) AND text save (note-p -> note-q)
    //    MUST NOT recreate P or write to Q!
    existingFiles.add(pathP);
    existingFiles.delete(pathQ);
    existingFiles.add(stagePath);
    renameCalls.length = 0;
    sent.length = 0;

    holdUserMoveRename = makeGate();
    handleWebCommand({
      type: 'fs.rename',
      path: pathP,
      newPath: pathQ,
      requestId: 'req-user-move-first',
    }, mockServerLink as any);
    await holdUserMoveRename.reached;

    handleWebCommand({
      type: 'fs.rename',
      path: stagePath,
      newPath: pathP,
      overwrite: true,
      requireExisting: true,
      expectedMtime: 1000,
      requestId: 'req-wopi-late-after-move',
    }, mockServerLink as any);
    await flushAsync();
    expect(renameCalls).toEqual([]);

    holdUserMoveRename.resolve();
    await waitSent(2);
    expect(renameCalls).toEqual([{ from: pathP, to: pathQ }]); // Only user move ran
    expect(existingFiles.has(pathP)).toBe(false); // P was NEVER recreated
    expect(sent.find((m: any) => m.requestId === 'req-wopi-late-after-move')).toMatchObject({
      status: 'error',
      error: 'ENOENT',
    });

    // 3. Text conditional write holding open file handle paused at fh.stat() blocks concurrent note-p -> note-q move
    sent.length = 0;
    renameCalls.length = 0;
    const textGate = makeGate();
    let textHandleClosed = false;
    const heldTextHandle = {
      stat: vi.fn(async () => {
        textGate.markReached();
        await textGate.promise;
        return { mtimeMs: 1000, size: 5, dev: 1, ino: 301 };
      }),
      readFile: vi.fn(async () => 'hello'),
      truncate: vi.fn(async () => {}),
      write: vi.fn(async (b: Buffer) => ({ bytesWritten: b.byteLength })),
      close: vi.fn(async () => { textHandleClosed = true; }),
    };
    mockOpen.mockResolvedValueOnce(heldTextHandle as unknown as fsp.FileHandle);

    handleWebCommand({
      type: 'fs.write',
      path: textPathP,
      content: 'updated-text',
      requireExisting: true,
      expectedMtime: 1000,
      requestId: 'req-text-held',
    }, mockServerLink as any);
    await textGate.reached;

    handleWebCommand({
      type: 'fs.rename',
      path: textPathP,
      newPath: textPathQ,
      requestId: 'req-text-user-move',
    }, mockServerLink as any);
    await flushAsync();
    await flushAsync();
    expect(renameCalls).toEqual([]); // Rename waits while text handle is active on note-p
    expect(textHandleClosed).toBe(false);

    textGate.resolve();
    await waitSent(2);
    expect(textHandleClosed).toBe(true);
    expect(renameCalls).toEqual([{ from: textPathP, to: textPathQ }]);
  });

  it('serializes ancestor directory rename/delete with guarded file writes in both orderings without blocking sibling directories', async () => {
    const baseDir = path.join(homedir(), 'ancestor-race-workspace');
    const dirA = path.join(baseDir, 'dir');
    const dirAMoved = path.join(baseDir, 'dir-moved');
    const noteInDirA = path.join(dirA, 'note.md');
    const noteMoved = path.join(dirAMoved, 'note.md');
    const dirSibling = path.join(baseDir, 'dir2');
    const noteInSibling = path.join(dirSibling, 'other.md');

    const makeGate = () => {
      let release!: () => void;
      let hit!: () => void;
      const promise = new Promise<void>((r) => { release = r; });
      const reached = new Promise<void>((r) => { hit = r; });
      return { promise, reached, resolve: release, markReached: hit };
    };
    const waitSent = async (count: number) => {
      for (let i = 0; i < 60 && sent.length < count; i += 1) await flushAsync();
      expect(sent.length).toBeGreaterThanOrEqual(count);
    };

    const existingDirs = new Set<string>([baseDir, dirA, dirSibling]);
    const fileState = new Map<string, { content: string; mtimeMs: number; ino: number }>([
      [noteInDirA, { content: 'initial-a', mtimeMs: 2000, ino: 401 }],
      [noteInSibling, { content: 'sibling', mtimeMs: 2000, ino: 402 }],
    ]);
    const renameCalls: Array<{ from: string; to: string }> = [];
    const rmCalls: string[] = [];
    let holdRenameGate: ReturnType<typeof makeGate> | null = null;
    let holdTextStatGate: ReturnType<typeof makeGate> | null = null;
    let textHandleClosed = false;

    const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });

    mockLstat.mockImplementation(async (target) => {
      const p = String(target);
      if (existingDirs.has(p)) {
        return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false } as unknown as Awaited<ReturnType<typeof fsp.lstat>>;
      }
      if (fileState.has(p)) {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true } as unknown as Awaited<ReturnType<typeof fsp.lstat>>;
      }
      throw enoent(p);
    });
    mockRealpath.mockImplementation(async (target) => {
      const p = String(target);
      if (existingDirs.has(p) || fileState.has(p)) return p;
      throw enoent(p);
    });
    mockStat.mockImplementation(async (target) => {
      const p = String(target);
      if (existingDirs.has(p)) {
        return { mtimeMs: 2000, size: 0, dev: 1, ino: 400, mode: 0o755 } as unknown as Awaited<ReturnType<typeof fsp.stat>>;
      }
      const entry = fileState.get(p);
      if (!entry) throw enoent(p);
      return { mtimeMs: entry.mtimeMs, size: Buffer.byteLength(entry.content), dev: 1, ino: entry.ino, mode: 0o644 } as unknown as Awaited<ReturnType<typeof fsp.stat>>;
    });
    mockOpen.mockImplementation(async (target) => {
      const p = String(target);
      const entry = fileState.get(p);
      if (!entry) throw enoent(p);
      let stagedBuf = Buffer.from(entry.content, 'utf-8');
      return {
        stat: vi.fn(async () => {
          if (p === noteInDirA && holdTextStatGate) {
            holdTextStatGate.markReached();
            await holdTextStatGate.promise;
          }
          const latest = fileState.get(p) ?? entry;
          return { mtimeMs: latest.mtimeMs, size: Buffer.byteLength(latest.content), dev: 1, ino: latest.ino };
        }),
        readFile: vi.fn(async () => (fileState.get(p) ?? entry).content),
        truncate: vi.fn(async () => { stagedBuf = Buffer.alloc(0); }),
        write: vi.fn(async (buf: Buffer) => {
          stagedBuf = Buffer.from(buf);
          entry.content = stagedBuf.toString('utf-8');
          entry.mtimeMs += 100;
          return { bytesWritten: buf.byteLength };
        }),
        close: vi.fn(async () => {
          if (p === noteInDirA) textHandleClosed = true;
        }),
      } as unknown as fsp.FileHandle;
    });
    mockRename.mockImplementation(async (from, to) => {
      if (holdRenameGate) {
        holdRenameGate.markReached();
        await holdRenameGate.promise;
      }
      const src = String(from);
      const dst = String(to);
      renameCalls.push({ from: src, to: dst });
      if (existingDirs.delete(src)) {
        existingDirs.add(dst);
        const prefix = `${src}${path.sep}`;
        for (const [f, st] of [...fileState.entries()]) {
          if (f.startsWith(prefix)) {
            fileState.delete(f);
            fileState.set(path.join(dst, f.slice(prefix.length)), st);
          }
        }
      }
    });
    mockRm.mockImplementation(async (target) => {
      const p = String(target);
      rmCalls.push(p);
      existingDirs.delete(p);
      const prefix = `${p}${path.sep}`;
      for (const f of [...fileState.keys()]) {
        if (f === p || f.startsWith(prefix)) fileState.delete(f);
      }
    });

    // 1. File save paused holding open fd on /work/dir/note.md blocks ancestor directory rename (/work/dir -> /work/dir-moved),
    //    while a sibling directory write (/work/dir2/other.md) proceeds in parallel without waiting.
    holdTextStatGate = makeGate();
    handleWebCommand({
      type: 'fs.write',
      path: noteInDirA,
      content: 'saved-while-dir-held',
      requireExisting: true,
      expectedMtime: 2000,
      requestId: 'req-file-write-first',
    }, mockServerLink as any);
    await holdTextStatGate.reached;

    handleWebCommand({
      type: 'fs.rename',
      path: dirA,
      newPath: dirAMoved,
      requestId: 'req-dir-rename-queued',
    }, mockServerLink as any);
    await flushAsync();
    await flushAsync();
    expect(renameCalls).toEqual([]);
    expect(textHandleClosed).toBe(false);

    // Sibling path does NOT intersect /work/dir or /work/dir-moved, so it completes immediately while dirA write is held.
    handleWebCommand({
      type: 'fs.write',
      path: noteInSibling,
      content: 'sibling-updated',
      requireExisting: true,
      expectedMtime: 2000,
      requestId: 'req-sibling-parallel',
    }, mockServerLink as any);
    await waitSent(1);
    expect(sent.find((m: any) => m.requestId === 'req-sibling-parallel')).toMatchObject({ status: 'ok' });
    expect(renameCalls).toEqual([]);

    holdTextStatGate.resolve();
    holdTextStatGate = null;
    await waitSent(3);
    expect(textHandleClosed).toBe(true);
    expect(renameCalls).toEqual([{ from: dirA, to: dirAMoved }]);
    expect(sent.find((m: any) => m.requestId === 'req-file-write-first')).toMatchObject({ status: 'ok' });
    expect(sent.find((m: any) => m.requestId === 'req-dir-rename-queued')).toMatchObject({ status: 'ok' });
    expect(fileState.get(noteMoved)?.content).toBe('saved-while-dir-held');
    expect(fileState.has(noteInDirA)).toBe(false);

    // 2. Reverse race: ancestor directory rename (/work/dir-moved -> /work/dir2_target via dirA -> dirAMoved) runs first and pauses mid-rename;
    //    concurrent guarded save on /work/dir/note.md MUST wait and fail cleanly with ENOENT without recreating dir or modifying moved target!
    existingDirs.add(dirA);
    existingDirs.delete(dirAMoved);
    const movedEntry = fileState.get(noteMoved)!;
    fileState.delete(noteMoved);
    fileState.set(noteInDirA, { ...movedEntry, content: 'pre-move-content', mtimeMs: 3000 });
    renameCalls.length = 0;
    sent.length = 0;

    holdRenameGate = makeGate();
    handleWebCommand({
      type: 'fs.rename',
      path: dirA,
      newPath: dirAMoved,
      requestId: 'req-dir-move-first',
    }, mockServerLink as any);
    await holdRenameGate.reached;

    handleWebCommand({
      type: 'fs.write',
      path: noteInDirA,
      content: 'late-stale-write',
      requireExisting: true,
      expectedMtime: 3000,
      requestId: 'req-file-write-after-dir-move',
    }, mockServerLink as any);
    await flushAsync();
    await flushAsync();
    expect(renameCalls).toEqual([]);
    expect(sent).toEqual([]);

    holdRenameGate.resolve();
    holdRenameGate = null;
    await waitSent(2);
    expect(renameCalls).toEqual([{ from: dirA, to: dirAMoved }]);
    expect(sent.find((m: any) => m.requestId === 'req-dir-move-first')).toMatchObject({ status: 'ok' });
    expect(sent.find((m: any) => m.requestId === 'req-file-write-after-dir-move')).toMatchObject({ status: 'error', error: 'ENOENT' });
    expect(existingDirs.has(dirA)).toBe(false);
    expect(fileState.get(noteMoved)?.content).toBe('pre-move-content');

    // 3. Ancestor directory delete (/work/dir-moved) waits until open guarded write on /work/dir-moved/note.md finishes & closes fd.
    sent.length = 0;
    rmCalls.length = 0;
    textHandleClosed = false;
    let holdDeleteGate: ReturnType<typeof makeGate> | null = makeGate();
    let deleteStatCalls = 0;
    mockOpen.mockImplementationOnce(async () => ({
      stat: vi.fn(async () => {
        if (deleteStatCalls === 0 && holdDeleteGate) {
          deleteStatCalls += 1;
          holdDeleteGate.markReached();
          await holdDeleteGate.promise;
        }
        return { mtimeMs: 3000, size: 16, dev: 1, ino: 401 };
      }),
      readFile: vi.fn(async () => 'pre-move-content'),
      truncate: vi.fn(async () => {}),
      write: vi.fn(async (buf: Buffer) => ({ bytesWritten: buf.byteLength })),
      close: vi.fn(async () => { textHandleClosed = true; }),
    }) as unknown as fsp.FileHandle);

    handleWebCommand({
      type: 'fs.write',
      path: noteMoved,
      content: 'write-before-delete',
      requireExisting: true,
      expectedMtime: 3000,
      requestId: 'req-write-before-dir-delete',
    }, mockServerLink as any);
    await holdDeleteGate.reached;

    handleWebCommand({
      type: 'fs.delete',
      path: dirAMoved,
      requestId: 'req-dir-delete-after-write',
    }, mockServerLink as any);
    await flushAsync();
    await flushAsync();
    expect(rmCalls).toEqual([]);
    expect(textHandleClosed).toBe(false);

    holdDeleteGate.resolve();
    holdDeleteGate = null;
    await waitSent(2);
    expect(textHandleClosed).toBe(true);
    expect(rmCalls).toEqual([dirAMoved]);
    expect(sent.find((m: any) => m.requestId === 'req-write-before-dir-delete')).toMatchObject({ status: 'ok' });
    expect(sent.find((m: any) => m.requestId === 'req-dir-delete-after-write')).toMatchObject({ status: 'ok' });
  });
});
