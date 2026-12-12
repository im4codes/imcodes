import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { FILE_TRANSFER_LIMITS, FILE_TRANSFER_MSG } from '../../shared/transport/file-transfer.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';

const mockHome = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => mockHome.dir || actual.homedir() };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => mockHome.dir || actual.homedir() };
});

import {
  handleWebCommand,
  __resetFsGitCachesForTests,
} from '../../src/daemon/command-handler.js';
import {
  createProjectFileHandle,
  handleFileDownload,
  handleFileDownloadStream,
  handleFileUpload,
  handleFileUploadFetch,
} from '../../src/daemon/file-transfer-handler.js';
import {
  __resetSessionFileReadGrantsForTests,
  recordAssistantFileReadGrants,
} from '../../src/daemon/session-file-read-grants.js';
import * as sessionStore from '../../src/store/session-store.js';

function makeParticipantActor(origin: 'shared-tab' | 'shared-server'): SharedActorEnvelope {
  return {
    actorUserId: 'usr-guest',
    actorDisplayName: 'Guest',
    origin,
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
      target: origin === 'shared-server'
        ? { kind: 'server', serverId: 'srv-1' }
        : { kind: 'main', serverId: 'srv-1', sessionName: 'deck_priv_test' },
    },
  };
}

describe('daemon file API participant privacy guard', () => {
  let rootDir: string;
  let fakeHome: string;
  let projectDir: string;
  let sent: Array<Record<string, unknown>>;
  let serverLink: { send: ReturnType<typeof vi.fn>; sendBinary: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    rootDir = await realpath(await mkdtemp(path.join(tmpdir(), 'imcodes-cmd-privacy-')));
    fakeHome = path.join(rootDir, 'home');
    projectDir = path.join(rootDir, 'project');
    mockHome.dir = fakeHome;
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
    vi.stubEnv('IMCODES_HOME', path.join(fakeHome, '.imcodes'));

    await mkdir(path.join(fakeHome, '.ssh'), { recursive: true });
    await mkdir(path.join(fakeHome, '.imcodes'), { recursive: true });
    await mkdir(path.join(fakeHome, '.aws'), { recursive: true });
    await mkdir(path.join(projectDir, 'src'), { recursive: true });
    await mkdir(path.join(projectDir, 'test'), { recursive: true });

    await writeFile(path.join(fakeHome, '.ssh', 'id_ed25519'), 'SECRET-SSH-KEY\n');
    await writeFile(path.join(fakeHome, '.imcodes', 'server.json'), '{"token":"secret"}\n');
    await writeFile(path.join(fakeHome, '.imcodes', 'sessions.json'), '[]\n');
    await writeFile(path.join(fakeHome, '.aws', 'credentials'), '[default]\naws_secret_access_key=abc\n');

    await writeFile(path.join(projectDir, 'src', 'ssh-helper.ts'), 'export const ssh = true;\n');
    await writeFile(path.join(projectDir, 'test', 'keys.test.ts'), 'export const ok = true;\n');
    await writeFile(path.join(projectDir, '.env.example'), 'PORT=3000\n');
    await writeFile(path.join(projectDir, '.netrc'), 'machine example password secret\n');
    await writeFile(path.join(projectDir, 'cert.pem'), '-----BEGIN PRIVATE KEY-----\n');

    await symlink(path.join(fakeHome, '.ssh', 'id_ed25519'), path.join(projectDir, 'leak-key'));
    await symlink(path.join(fakeHome, '.imcodes', 'server.json'), path.join(projectDir, 'leak-imcodes'));
    await symlink(path.join(fakeHome, '.aws'), path.join(projectDir, 'leak-aws-dir'));

    vi.spyOn(sessionStore, 'getSession').mockReturnValue({
      name: 'deck_priv_test',
      projectName: 'priv_test',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir,
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    __resetFsGitCachesForTests();

    sent = [];
    serverLink = {
      send: vi.fn((msg: unknown) => { sent.push(msg as Record<string, unknown>); }),
      sendBinary: vi.fn(),
    };
  });

  async function waitForSent(expected: {
    requestIds?: readonly string[];
    uploadIds?: readonly string[];
    downloadIds?: readonly string[];
  }): Promise<void> {
    const requestIds = expected.requestIds ?? [];
    const uploadIds = expected.uploadIds ?? [];
    const downloadIds = expected.downloadIds ?? [];
    await vi.waitFor(() => {
      for (const id of requestIds) {
        expect(sent.some((m) => m.requestId === id)).toBe(true);
      }
      for (const id of uploadIds) {
        expect(sent.some((m) => m.uploadId === id)).toBe(true);
      }
      for (const id of downloadIds) {
        expect(sent.some((m) => m.downloadId === id)).toBe(true);
      }
    }, { timeout: 5000, interval: 10 });
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mockHome.dir = '';
    await rm(rootDir, { recursive: true, force: true });
  });

  it.each(['shared-tab', 'shared-server'] as const)(
    'blocks %s participants from fs.read on sensitive paths, traversal, and workspace symlinks',
    async (origin) => {
      const sharedActor = makeParticipantActor(origin);
      const deniedTargets = [
        path.join(fakeHome, '.ssh', 'id_ed25519'),
        path.join(fakeHome, '.imcodes', 'server.json'),
        '../../home/.ssh/id_ed25519',
        '~/.ssh/id_ed25519',
        path.join(projectDir, 'leak-key'),
        path.join(projectDir, 'leak-imcodes'),
        path.join(projectDir, '.netrc'),
        path.join(projectDir, 'cert.pem'),
      ];

      for (let i = 0; i < deniedTargets.length; i += 1) {
        const requestId = `read-${origin}-${i}`;
        handleWebCommand({
          type: 'fs.read',
          requestId,
          sessionName: 'deck_priv_test',
          path: deniedTargets[i],
          sharedActor,
        }, serverLink as never);
      }

      handleWebCommand({
        type: 'fs.read',
        requestId: `read-${origin}-allowed`,
        sessionName: 'deck_priv_test',
        path: path.join(projectDir, 'src', 'ssh-helper.ts'),
        sharedActor,
      }, serverLink as never);

      await vi.waitFor(() => {
        expect(sent.find((m) => m.requestId === `read-${origin}-allowed`)).toBeDefined();
        for (let i = 0; i < deniedTargets.length; i += 1) {
          expect(sent.find((m) => m.requestId === `read-${origin}-${i}`)).toBeDefined();
        }
      });

      for (let i = 0; i < deniedTargets.length; i += 1) {
        const res = sent.find((m) => m.requestId === `read-${origin}-${i}`);
        expect(res, `expected ${deniedTargets[i]} to be blocked`).toMatchObject({
          type: 'fs.read_response',
          status: 'error',
          error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        });
      }

      const allowedRes = sent.find((m) => m.requestId === `read-${origin}-allowed`);
      expect(allowedRes).toMatchObject({
        type: 'fs.read_response',
        status: 'ok',
        content: 'export const ssh = true;\n',
      });
    },
  );

  it.each(['shared-tab', 'shared-server'] as const)(
    'filters sensitive files and symlinks from fs.ls and file.search for %s participants while leaving owners unaffected',
    async (origin) => {
      const sharedActor = makeParticipantActor(origin);

      // Direct sensitive directory listing blocked
      handleWebCommand({
        type: 'fs.ls',
        requestId: `ls-denied-${origin}`,
        sessionName: 'deck_priv_test',
        path: path.join(projectDir, 'leak-aws-dir'),
        includeFiles: true,
        sharedActor,
      }, serverLink as never);

      // Direct listing of projectDir filters out sensitive entries and symlinks
      handleWebCommand({
        type: 'fs.ls',
        requestId: `ls-proj-${origin}`,
        sessionName: 'deck_priv_test',
        path: projectDir,
        includeFiles: true,
        sharedActor,
      }, serverLink as never);

      // file.search of projectDir filters out .netrc and cert.pem
      handleWebCommand({
        type: 'file.search',
        requestId: `search-proj-${origin}`,
        sessionName: 'deck_priv_test',
        projectDir,
        query: '',
        sharedActor,
      }, serverLink as never);

      // Owner listing & search on same directory sees normal cached entries unaffected
      handleWebCommand({
        type: 'fs.ls',
        requestId: `ls-owner-${origin}`,
        path: projectDir,
        includeFiles: true,
      }, serverLink as never);

      handleWebCommand({
        type: 'file.search',
        requestId: `search-owner-${origin}`,
        projectDir,
        query: '',
      }, serverLink as never);

      await vi.waitFor(() => {
        for (const id of [`ls-denied-${origin}`, `ls-proj-${origin}`, `search-proj-${origin}`, `ls-owner-${origin}`, `search-owner-${origin}`]) {
          expect(sent.find((m) => m.requestId === id)).toBeDefined();
        }
      });

      const deniedLs = sent.find((m) => m.requestId === `ls-denied-${origin}`);
      expect(deniedLs).toMatchObject({
        type: 'fs.ls_response',
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });

      const participantLs = sent.find((m) => m.requestId === `ls-proj-${origin}`);
      expect(participantLs?.status).toBe('ok');
      const lsNames = (participantLs?.entries as Array<{ name: string }>).map((e) => e.name);
      expect(lsNames).toContain('src');
      expect(lsNames).toContain('.env.example');
      expect(lsNames).not.toContain('.netrc');
      expect(lsNames).not.toContain('cert.pem');
      expect(lsNames).not.toContain('leak-key');
      expect(lsNames).not.toContain('leak-imcodes');
      expect(lsNames).not.toContain('leak-aws-dir');

      const participantSearch = sent.find((m) => m.requestId === `search-proj-${origin}`);
      const searchResults = participantSearch?.results as string[];
      expect(searchResults).toContain('src/ssh-helper.ts');
      expect(searchResults).toContain('test/keys.test.ts');
      expect(searchResults).toContain('.env.example');
      expect(searchResults).not.toContain('.netrc');
      expect(searchResults).not.toContain('cert.pem');

      const ownerLs = sent.find((m) => m.requestId === `ls-owner-${origin}`);
      const ownerLsNames = (ownerLs?.entries as Array<{ name: string }>).map((e) => e.name);
      expect(ownerLsNames).toContain('.netrc');
      expect(ownerLsNames).toContain('cert.pem');

      const ownerSearch = sent.find((m) => m.requestId === `search-owner-${origin}`);
      expect(ownerSearch?.results).toContain('.netrc');
      expect(ownerSearch?.results).toContain('cert.pem');
    },
  );

  it('blocks participant mutations and file transfers targeting sensitive paths while allowing owner access', async () => {
    const sharedActor = makeParticipantActor('shared-server');

    handleWebCommand({
      type: 'fs.write',
      requestId: 'write-priv',
      sessionName: 'deck_priv_test',
      path: path.join(projectDir, '.npmrc'),
      content: '//evil/:_authToken=123',
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.mkdir',
      requestId: 'mkdir-priv',
      sessionName: 'deck_priv_test',
      path: path.join(fakeHome, '.ssh', 'evil'),
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'rename-priv',
      sessionName: 'deck_priv_test',
      path: path.join(projectDir, '.env.example'),
      newPath: path.join(projectDir, '.npmrc'),
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'delete-priv',
      sessionName: 'deck_priv_test',
      path: path.join(projectDir, 'cert.pem'),
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'file.upload',
      uploadId: 'upload-priv',
      sessionName: 'deck_priv_test',
      filename: 'a'.repeat(32) + '.txt',
      originalName: 'authorized_keys',
      mime: 'text/plain',
      content: Buffer.from('ssh-ed25519 AAAA', 'utf8').toString('base64'),
      destinationDirectory: path.join(fakeHome, '.ssh'),
      sharedActor,
    }, serverLink as never);

    const certPemPath = path.join(projectDir, 'cert.pem');
    const certPemBytes = Buffer.byteLength(await readFile(certPemPath, 'utf8'));
    const localSensitiveHandle = createProjectFileHandle(
      certPemPath as never,
      'cert.pem',
      'application/x-pem-file',
      certPemBytes,
    );
    await handleFileDownload({
      type: 'file.download',
      downloadId: 'dl-priv',
      attachmentId: localSensitiveHandle.id,
      sharedActor,
    }, serverLink as never);

    // Owner read on cert.pem succeeds
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-owner-cert',
      sessionName: 'deck_priv_test',
      path: path.join(projectDir, 'cert.pem'),
    }, serverLink as never);

    await waitForSent({
      requestIds: ['write-priv', 'mkdir-priv', 'rename-priv', 'delete-priv', 'read-owner-cert'],
      uploadIds: ['upload-priv'],
      downloadIds: ['dl-priv'],
    });

    expect(sent.find((m) => m.requestId === 'write-priv')).toMatchObject({
      type: 'fs.write_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'mkdir-priv')).toMatchObject({
      type: 'fs.mkdir_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'rename-priv')).toMatchObject({
      type: 'fs.rename_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'delete-priv')).toMatchObject({
      type: 'fs.delete_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.uploadId === 'upload-priv')).toMatchObject({
      type: 'file.upload_error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.downloadId === 'dl-priv')).toMatchObject({
      type: 'file.download_error',
      message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    const ownerCertContent = await readFile(path.join(projectDir, 'cert.pem'), 'utf8');
    expect(sent.find((m) => m.requestId === 'read-owner-cert')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
      content: ownerCertContent,
    });
  });

  it('blocks participant fs.delete and fs.rename on directories containing nested sensitive files or symlinks without mutating disk (F3)', async () => {
    const sharedActor = makeParticipantActor('shared-tab');

    const symlinkDir = path.join(projectDir, 'safe-dir-symlink');
    await mkdir(path.join(symlinkDir, 'nested'), { recursive: true });
    await writeFile(path.join(symlinkDir, 'keep.txt'), 'keep me\n');
    await symlink(path.join(fakeHome, '.ssh', 'id_ed25519'), path.join(symlinkDir, 'nested', 'link-key'));

    const npmrcDir = path.join(projectDir, 'safe-dir-npmrc');
    await mkdir(path.join(npmrcDir, 'sub'), { recursive: true });
    await writeFile(path.join(npmrcDir, 'sub', '.npmrc'), '//npm/:_authToken=secret\n');

    const cleanFile = path.join(projectDir, 'clean-file.txt');
    await writeFile(cleanFile, 'safe to delete\n');

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'del-symlink-dir',
      sessionName: 'deck_priv_test',
      path: symlinkDir,
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'ren-npmrc-dir',
      sessionName: 'deck_priv_test',
      path: npmrcDir,
      newPath: path.join(projectDir, 'renamed-dir'),
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'del-npmrc-dir-participant',
      sessionName: 'deck_priv_test',
      path: npmrcDir,
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'del-clean-file',
      sessionName: 'deck_priv_test',
      path: cleanFile,
      sharedActor,
    }, serverLink as never);

    await waitForSent({
      requestIds: ['del-symlink-dir', 'ren-npmrc-dir', 'del-npmrc-dir-participant', 'del-clean-file'],
    });

    expect(sent.find((m) => m.requestId === 'del-symlink-dir')).toMatchObject({
      type: 'fs.delete_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'ren-npmrc-dir')).toMatchObject({
      type: 'fs.rename_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'del-npmrc-dir-participant')).toMatchObject({
      type: 'fs.delete_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'del-clean-file')).toMatchObject({
      type: 'fs.delete_response',
      status: 'ok',
    });

    // Disk contents of blocked directories and targets remain intact
    await expect(readFile(path.join(symlinkDir, 'keep.txt'), 'utf8')).resolves.toBe('keep me\n');
    await expect(lstat(path.join(symlinkDir, 'nested', 'link-key'))).resolves.toBeDefined();
    await expect(readFile(path.join(npmrcDir, 'sub', '.npmrc'), 'utf8')).resolves.toContain('_authToken=secret');
    await expect(readFile(path.join(fakeHome, '.ssh', 'id_ed25519'), 'utf8')).resolves.toBe('SECRET-SSH-KEY\n');

    // Owner delete on npmrcDir still succeeds
    handleWebCommand({
      type: 'fs.delete',
      requestId: 'del-npmrc-dir-owner',
      sessionName: 'deck_priv_test',
      path: npmrcDir,
    }, serverLink as never);
    await waitForSent({ requestIds: ['del-npmrc-dir-owner'] });
    expect(sent.find((m) => m.requestId === 'del-npmrc-dir-owner')).toMatchObject({
      type: 'fs.delete_response',
      status: 'ok',
    });
  });

  async function uploadPreviewFixture(bytes: Buffer, sessionName = 'deck_priv_test') {
    const uploadId = randomBytes(16).toString('hex');
    await handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId,
      filename: uploadId,
      originalName: 'preview.png',
      mime: 'image/png',
      size: bytes.length,
      content: bytes.toString('base64'),
      sessionName,
    }, serverLink as never);
    const done = sent.find(m => m.uploadId === uploadId);
    expect(done?.type).toBe(FILE_TRANSFER_MSG.UPLOAD_DONE);
    return (done?.attachment as { daemonPath: string }).daemonPath;
  }

  async function readPreview(filePath: string, sharedActor: SharedActorEnvelope, extra = {}) {
    const requestId = randomBytes(16).toString('hex');
    handleWebCommand({
      type: 'fs.read', requestId, path: filePath, chatFileReference: true,
      sessionName: 'deck_priv_test', sharedActor, ...extra,
    }, serverLink as never);
    await vi.waitFor(() => expect(sent.find(m => m.requestId === requestId)).toBeDefined());
    return sent.find(m => m.requestId === requestId)!;
  }

  it.each([
    ['shared-tab', 'participant'], ['shared-tab', 'viewer'],
    ['shared-server', 'participant'], ['shared-server', 'viewer'],
  ] as const)('previews same-session registered images for %s %s through both download transports', async (origin, role) => {
    const actor = makeParticipantActor(origin);
    actor.effectiveActorRole = role;
    actor.snapshot.effectiveRole = role;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const bytes of [png, Buffer.concat([png, Buffer.alloc(FILE_TRANSFER_LIMITS.DOWNLOAD_INLINE_MAX_BYTES)])]) {
      const file = await uploadPreviewFixture(bytes);
      const result = await readPreview(file, actor);
      expect(result).toMatchObject({
        status: 'ok', previewMode: 'stream', mimeType: 'image/png', size: bytes.length, downloadId: expect.any(String),
      });
      // Legacy and modern inline/streaming requests consume the same minted handle.
      await handleFileDownload({
        type: FILE_TRANSFER_MSG.DOWNLOAD, downloadId: 'legacy', attachmentId: result.downloadId, sharedActor: actor,
      }, serverLink as never);
      expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_DONE, mime: 'image/png', content: bytes.toString('base64') });
      fetchSpy.mockClear();
      let streamed = Buffer.alloc(0);
      fetchSpy.mockImplementation(async (_input, init) => {
        const chunks: Buffer[] = [];
        for await (const chunk of init?.body as unknown as AsyncIterable<Buffer>) chunks.push(chunk);
        streamed = Buffer.concat(chunks);
        expect(new Headers(init?.headers).get('content-type')).toBe('image/png');
        return new Response(null, { status: 200 });
      });
      await handleFileDownloadStream({
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM, downloadId: 'modern', attachmentId: result.downloadId,
        sharedActor: actor, uploadUrl: 'https://relay.example.test/preview',
      }, serverLink as never);
      if (bytes.length <= FILE_TRANSFER_LIMITS.DOWNLOAD_INLINE_MAX_BYTES) {
        expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_DONE, content: bytes.toString('base64') });
        expect(fetchSpy).not.toHaveBeenCalled();
      } else {
        expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY, mime: 'image/png', size: bytes.length });
        expect(streamed.equals(bytes)).toBe(true);
      }
    }
  });

  it.each([
    ['shared-tab', 'participant'], ['shared-tab', 'viewer'],
    ['shared-server', 'participant'], ['shared-server', 'viewer'],
  ] as const)('keeps private paths and changed files outside %s %s preview authority', async (origin, role) => {
    const actor = makeParticipantActor(origin);
    actor.effectiveActorRole = role;
    actor.snapshot.effectiveRole = role;
    if (origin === 'shared-tab') {
      const foreign = await uploadPreviewFixture(Buffer.from('fixture image'), 'deck_priv_other');
      expect(await readPreview(foreign, actor)).toMatchObject({ status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH });
    }
    const unrelated = path.join(fakeHome, '.imcodes', 'uploads', 'unregistered.png');
    await mkdir(path.dirname(unrelated), { recursive: true });
    await writeFile(unrelated, 'fixture');
    const denied = [unrelated, path.join(fakeHome, '.imcodes', 'server.json')];
    for (const file of denied) {
      const rejected = await readPreview(file, actor);
      expect(rejected.status).toBe('error');
      expect([FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN, FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH]).toContain(rejected.error);
      const handle = createProjectFileHandle(file, path.basename(file));
      const request = { attachmentId: handle.id, downloadId: 'denied', sharedActor: actor };
      await handleFileDownload({ ...request, type: FILE_TRANSFER_MSG.DOWNLOAD }, serverLink as never);
      expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
      await handleFileDownloadStream({ ...request, type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM, uploadUrl: 'https://relay.example.test/preview' }, serverLink as never);
      expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
    }
    const sameSession = await uploadPreviewFixture(Buffer.from('fixture image'));
    expect(await readPreview(sameSession, actor, { allowedRoot: projectDir })).toMatchObject({ status: 'error', error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH });
    const preview = await readPreview(sameSession, actor);
    expect(preview).toMatchObject({ status: 'ok', downloadId: expect.any(String) });
    const otherSessionActor = makeParticipantActor('shared-tab');
    otherSessionActor.effectiveActorRole = role;
    otherSessionActor.snapshot.effectiveRole = role;
    otherSessionActor.snapshot.target = { kind: 'main', serverId: 'srv-1', sessionName: 'deck_priv_other' };
    const wrongSession = { attachmentId: preview.downloadId, downloadId: 'wrong-session', sharedActor: otherSessionActor };
    await handleFileDownload({ ...wrongSession, type: FILE_TRANSFER_MSG.DOWNLOAD }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
    await handleFileDownloadStream({ ...wrongSession, type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM, uploadUrl: 'https://relay.example.test/preview' }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
    const request = { attachmentId: preview.downloadId, downloadId: 'changed', sharedActor: actor };
    await writeFile(sameSession, 'changed fixture bytes');
    await handleFileDownload({ ...request, type: FILE_TRANSFER_MSG.DOWNLOAD }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: 'download_failed' });
    await handleFileDownloadStream({ ...request, type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM, uploadUrl: 'https://relay.example.test/preview' }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: 'download_failed' });

    // A newly issued handle still binds the exact file identity, including
    // when the file is replaced with a symlink to another harmless fixture.
    const another = await uploadPreviewFixture(Buffer.from('fixture image'));
    const second = await readPreview(another, actor);
    expect(second).toMatchObject({ status: 'ok', downloadId: expect.any(String) });
    await rm(another);
    await symlink(sameSession, another);
    const replacement = { attachmentId: second.downloadId, downloadId: 'replacement', sharedActor: actor };
    await handleFileDownload({ ...replacement, type: FILE_TRANSFER_MSG.DOWNLOAD }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: 'download_failed' });
    await handleFileDownloadStream({ ...replacement, type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM, uploadUrl: 'https://relay.example.test/preview' }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: 'download_failed' });
  });

  it('enforces explicit allowedRoot strictly before upload exemption in fs.read (F4)', async () => {
    const serverParticipant = makeParticipantActor('shared-server');
    const tabParticipant = makeParticipantActor('shared-tab');
    const uploadBytes = Buffer.from('upload body', 'utf8');

    await handleFileUpload({
      type: 'file.upload',
      uploadId: 'up-reg-f4',
      filename: 'b'.repeat(32) + '.txt',
      originalName: 'note.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      content: uploadBytes.toString('base64'),
      sessionName: 'deck_priv_test',
    }, serverLink as never);

    const uploadDone = sent.find((m) => m.uploadId === 'up-reg-f4') as {
      type?: string;
      attachment?: { daemonPath?: string };
    } | undefined;
    expect(uploadDone?.type).toBe('file.upload_done');
    const registeredUploadPath = uploadDone!.attachment!.daemonPath!;

    const uploadsDir = path.join(fakeHome, '.imcodes', 'uploads');
    await mkdir(uploadsDir, { recursive: true });
    const unregisteredUploadPath = path.join(uploadsDir, `${'c'.repeat(32)}.txt`);
    await writeFile(unregisteredUploadPath, 'unregistered upload\n');

    // 1) Explicit allowedRoot=projectDir MUST reject registered upload (never bypasses allowedRoot)
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-reg-with-root',
      sessionName: 'deck_priv_test',
      path: registeredUploadPath,
      allowedRoot: projectDir,
      sharedActor: serverParticipant,
    }, serverLink as never);

    // 2) Explicit allowedRoot=projectDir allows safe sibling inside projectDir
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-proj-with-root',
      sessionName: 'deck_priv_test',
      path: path.join(projectDir, 'src', 'ssh-helper.ts'),
      allowedRoot: projectDir,
      sharedActor: serverParticipant,
    }, serverLink as never);

    // 3) No allowedRoot allows the exact registered session upload for both tab & server participants
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-reg-no-root',
      sessionName: 'deck_priv_test',
      path: registeredUploadPath,
      sharedActor: tabParticipant,
    }, serverLink as never);

    // 4) No allowedRoot still rejects unregistered file inside uploads/ and sensitive ~/.imcodes files
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-unreg-no-root',
      sessionName: 'deck_priv_test',
      path: unregisteredUploadPath,
      sharedActor: tabParticipant,
    }, serverLink as never);
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-server-json',
      sessionName: 'deck_priv_test',
      path: path.join(fakeHome, '.imcodes', 'server.json'),
      sharedActor: tabParticipant,
    }, serverLink as never);

    await vi.waitFor(() => {
      for (const id of ['read-reg-with-root', 'read-proj-with-root', 'read-reg-no-root', 'read-unreg-no-root', 'read-server-json']) {
        expect(sent.find((m) => m.requestId === id)).toBeDefined();
      }
    });

    expect(sent.find((m) => m.requestId === 'read-reg-with-root')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
    expect(sent.find((m) => m.requestId === 'read-proj-with-root')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
    });
    expect(sent.find((m) => m.requestId === 'read-reg-no-root')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
      content: 'upload body',
    });
    expect(sent.find((m) => m.requestId === 'read-unreg-no-root')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
    expect(sent.find((m) => m.requestId === 'read-server-json')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
  });

  it('rejects fs.rename when projected destination children become protected (F3-R2) and rejects sensitive raw request paths in fs.read (F4-R2)', async () => {
    const sharedActor = makeParticipantActor('shared-tab');

    // F3-R2: projectDir/staged-gh/gh/hosts.yml is safe under staged-gh, but renaming staged-gh -> .config
    // would produce .config/gh/hosts.yml (two-segment protected path)
    const stagedGh = path.join(projectDir, 'staged-gh');
    await mkdir(path.join(stagedGh, 'gh'), { recursive: true });
    await writeFile(path.join(stagedGh, 'gh', 'hosts.yml'), 'github.com:\n');

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'ren-proj-config-gh',
      sessionName: 'deck_priv_test',
      path: stagedGh,
      newPath: path.join(projectDir, '.config'),
      sharedActor,
    }, serverLink as never);

    // F4-R2: Raw requested path containing protected segment ('.ssh/../src/ssh-helper.ts') is rejected even if canonical realPath is safe
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-raw-ssh-traversal',
      sessionName: 'deck_priv_test',
      path: `${projectDir}/.ssh/../src/ssh-helper.ts`,
      sharedActor,
    }, serverLink as never);

    // F4-R2: Raw path traversing through .ssh into registered upload dir is also rejected
    const uploadBytes = Buffer.from('ok upload', 'utf8');
    await handleFileUpload({
      type: 'file.upload',
      uploadId: 'up-f4-r2',
      filename: 'e'.repeat(32) + '.txt',
      originalName: 'ok.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      content: uploadBytes.toString('base64'),
      sessionName: 'deck_priv_test',
    }, serverLink as never);
    const upDone = sent.find((m) => m.uploadId === 'up-f4-r2') as { attachment?: { daemonPath?: string } };
    const safeUploadPath = upDone.attachment!.daemonPath!;

    const relUploadPath = path.relative(path.join(fakeHome, '.imcodes', 'uploads'), safeUploadPath);
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-upload-ssh-traversal',
      sessionName: 'deck_priv_test',
      path: `${fakeHome}/.ssh/../.imcodes/uploads/${relUploadPath}`,
      sharedActor,
    }, serverLink as never);

    // F4-R2 counterexample: protected request filename ('authorized_keys') pointing to a safe project file
    // resolves to a safe canonical realPath, yet the protected raw request name MUST still be rejected
    await symlink(path.join(projectDir, 'src', 'ssh-helper.ts'), path.join(projectDir, 'authorized_keys'));
    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-protected-raw-name-to-safe-target',
      sessionName: 'deck_priv_test',
      path: path.join(projectDir, 'authorized_keys'),
      sharedActor,
    }, serverLink as never);

    await vi.waitFor(() => {
      for (const id of ['ren-proj-config-gh', 'read-raw-ssh-traversal', 'read-upload-ssh-traversal', 'read-protected-raw-name-to-safe-target']) {
        expect(sent.find((m) => m.requestId === id)).toBeDefined();
      }
    });

    expect(sent.find((m) => m.requestId === 'ren-proj-config-gh')).toMatchObject({
      type: 'fs.rename_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    await expect(readFile(path.join(stagedGh, 'gh', 'hosts.yml'), 'utf8')).resolves.toBe('github.com:\n');

    expect(sent.find((m) => m.requestId === 'read-raw-ssh-traversal')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'read-upload-ssh-traversal')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'read-protected-raw-name-to-safe-target')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });

    // Normal rename of staged-gh -> safe-renamed still succeeds
    handleWebCommand({
      type: 'fs.rename',
      requestId: 'ren-proj-safe',
      sessionName: 'deck_priv_test',
      path: stagedGh,
      newPath: path.join(projectDir, 'safe-renamed'),
      sharedActor,
    }, serverLink as never);
    await vi.waitFor(() => expect(sent.find((m) => m.requestId === 'ren-proj-safe')).toBeDefined());
    expect(sent.find((m) => m.requestId === 'ren-proj-safe')).toMatchObject({
      type: 'fs.rename_response',
      status: 'ok',
    });
  });

  it('allows shared-participant fs.read for registered uploads when uploads dir is a symlink alias while keeping traversal and allowedRoot blocks intact (F4-R3)', async () => {
    const sharedActor = makeParticipantActor('shared-tab');
    const aliasUploadsDir = path.join(rootDir, 'external-uploads-alias');
    await mkdir(aliasUploadsDir, { recursive: true });
    await rm(path.join(fakeHome, '.imcodes', 'uploads'), { recursive: true, force: true });
    await symlink(aliasUploadsDir, path.join(fakeHome, '.imcodes', 'uploads'));

    const sent: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sent.push(msg) };

    const uploadBytes = Buffer.from('hello symlinked upload', 'utf8');
    await handleFileUpload({
      type: 'file.upload',
      uploadId: 'up-f4-r3-symlink',
      filename: 'f'.repeat(32) + '.txt',
      originalName: 'symlink-note.txt',
      mime: 'text/plain',
      size: uploadBytes.length,
      content: uploadBytes.toString('base64'),
      sessionName: 'deck_priv_test',
    }, serverLink as never);
    const upDone = sent.find((m) => m.uploadId === 'up-f4-r3-symlink') as {
      attachment?: { id: string; daemonPath: string };
    } | undefined;
    expect(upDone?.attachment?.id).toBeTruthy();
    expect(upDone?.attachment?.daemonPath).toBeTruthy();

    const serverParticipant = makeParticipantActor('shared-server');
    const lexicalPath = upDone!.attachment!.daemonPath;
    const canonicalPath = await realpath(lexicalPath);
    expect(canonicalPath.startsWith(aliasUploadsDir)).toBe(true);
    const relFromUploads = path.relative(path.join(fakeHome, '.imcodes', 'uploads'), lexicalPath);

    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-symlink-upload-tab',
      sessionName: 'deck_priv_test',
      path: lexicalPath,
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-symlink-upload-server',
      sessionName: 'deck_priv_test',
      path: lexicalPath,
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-symlink-upload-traversal',
      sessionName: 'deck_priv_test',
      path: `${fakeHome}/.ssh/../.imcodes/uploads/${relFromUploads}`,
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.read',
      requestId: 'read-symlink-upload-allowed-root',
      sessionName: 'deck_priv_test',
      path: lexicalPath,
      allowedRoot: projectDir,
      sharedActor,
    }, serverLink as never);

    await vi.waitFor(() => {
      for (const id of [
        'read-symlink-upload-tab',
        'read-symlink-upload-server',
        'read-symlink-upload-traversal',
        'read-symlink-upload-allowed-root',
      ]) {
        expect(sent.find((m) => m.requestId === id)).toBeDefined();
      }
    });

    for (const id of ['read-symlink-upload-tab', 'read-symlink-upload-server']) {
      expect(sent.find((m) => m.requestId === id)).toMatchObject({
        type: 'fs.read_response',
        status: 'ok',
      });
    }
    expect(sent.find((m) => m.requestId === 'read-symlink-upload-traversal')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'read-symlink-upload-allowed-root')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH,
    });
    const authorized = sent.find(m => m.requestId === 'read-symlink-upload-tab')!;
    await handleFileDownload({
      type: FILE_TRANSFER_MSG.DOWNLOAD, downloadId: 'alias', attachmentId: authorized.downloadId, sharedActor,
    }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_DONE, content: uploadBytes.toString('base64') });
    const unregistered = path.join(aliasUploadsDir, 'unregistered.txt');
    await writeFile(unregistered, 'fixture');
    handleWebCommand({
      type: 'fs.read', requestId: 'unregistered-alias', sessionName: 'deck_priv_test',
      path: unregistered, sharedActor: serverParticipant,
    }, serverLink as never);
    await vi.waitFor(() => expect(sent.find(m => m.requestId === 'unregistered-alias')).toMatchObject({
      status: 'error', error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    }));
    const local = createProjectFileHandle(unregistered, 'unregistered.txt');
    await handleFileDownload({ type: FILE_TRANSFER_MSG.DOWNLOAD, downloadId: 'alias-denied',
      attachmentId: local.id, sharedActor: serverParticipant }, serverLink as never);
    expect(sent.at(-1)).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR, message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
  });

  it('checks full root-relative paths for both registered and assistant-published uploads across nested multi-segment protected trees (F4-R4)', async () => {
    __resetSessionFileReadGrantsForTests();
    const sharedActor = makeParticipantActor('shared-tab');
    const aliasUploadsDir = path.join(rootDir, 'external-uploads-tree');
    const safeNestedDir = path.join(aliasUploadsDir, 'reports', 'q4');
    const nestedConfigGhDir = path.join(aliasUploadsDir, 'nested', '.config', 'gh');
    const nestedDockerDir = path.join(aliasUploadsDir, 'nested', '.docker');
    await mkdir(safeNestedDir, { recursive: true });
    await mkdir(nestedConfigGhDir, { recursive: true });
    await mkdir(nestedDockerDir, { recursive: true });

    await rm(path.join(fakeHome, '.imcodes', 'uploads'), { recursive: true, force: true });
    await symlink(aliasUploadsDir, path.join(fakeHome, '.imcodes', 'uploads'));

    const safePublishedLexical = path.join(fakeHome, '.imcodes', 'uploads', 'reports', 'q4', 'summary.txt');
    const ghHostsLexical = path.join(fakeHome, '.imcodes', 'uploads', 'nested', '.config', 'gh', 'hosts.yml');
    const dockerCfgLexical = path.join(fakeHome, '.imcodes', 'uploads', 'nested', '.docker', 'config.json');
    await writeFile(safePublishedLexical, 'Q4 summary ok\n');
    await writeFile(ghHostsLexical, 'github.com:\n  oauth_token: secret\n');
    await writeFile(dockerCfgLexical, '{"auths":{}}\n');

    // Grant assistant-published file references for all three paths
    recordAssistantFileReadGrants('deck_priv_test', [
      `[summary.txt](${safePublishedLexical})`,
      `[hosts.yml](${ghHostsLexical})`,
      `[config.json](${dockerCfgLexical})`,
    ].join('\n'));

    const sent: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => sent.push(msg) };

    handleWebCommand({
      type: 'fs.read',
      requestId: 'r5-pub-safe-nested',
      sessionName: 'deck_priv_test',
      path: safePublishedLexical,
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.read',
      requestId: 'r5-pub-nested-config-gh',
      sessionName: 'deck_priv_test',
      path: ghHostsLexical,
      sharedActor,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.read',
      requestId: 'r5-pub-nested-docker-cfg',
      sessionName: 'deck_priv_test',
      path: dockerCfgLexical,
      sharedActor,
    }, serverLink as never);

    // Owner still has full access to those files
    handleWebCommand({
      type: 'fs.read',
      requestId: 'r5-owner-nested-config-gh',
      sessionName: 'deck_priv_test',
      path: ghHostsLexical,
    }, serverLink as never);

    await vi.waitFor(() => {
      for (const id of [
        'r5-pub-safe-nested',
        'r5-pub-nested-config-gh',
        'r5-pub-nested-docker-cfg',
        'r5-owner-nested-config-gh',
      ]) {
        expect(sent.find((m) => m.requestId === id)).toBeDefined();
      }
    });

    expect(sent.find((m) => m.requestId === 'r5-pub-safe-nested')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
    });
    expect(sent.find((m) => m.requestId === 'r5-pub-nested-config-gh')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'r5-pub-nested-docker-cfg')).toMatchObject({
      type: 'fs.read_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'r5-owner-nested-config-gh')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
    });
  });

  it('rejects participant dotfile uploads (.npmrc/.netrc) across file.upload, file.upload_fetch, and direct handler calls even when sanitizedName rewrites leading dot', async () => {
    const serverParticipant = makeParticipantActor('shared-server');
    const tabParticipant = makeParticipantActor('shared-tab');
    const payload = Buffer.from('//evil/:_authToken=secret\n', 'utf8');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(payload, {
      headers: { 'content-length': String(payload.length) },
    }));

    // 1. file.upload with sanitizedName="_npmrc" and originalName=".npmrc"
    handleWebCommand({
      type: 'file.upload',
      uploadId: 'up-dot-npmrc-srv',
      sessionName: 'deck_priv_test',
      filename: 'c'.repeat(32) + '.txt',
      originalName: '.npmrc',
      sanitizedName: '_npmrc',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
      destinationDirectory: projectDir,
      sharedActor: serverParticipant,
    }, serverLink as never);

    // 2. file.upload_fetch with sanitizedName="_netrc" and originalName=".netrc"
    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'up-fetch-netrc-tab',
      sessionName: 'deck_priv_test',
      filename: 'd'.repeat(32) + '.txt',
      originalName: '.netrc',
      sanitizedName: '_netrc',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: 'https://relay.example/signed-netrc',
      destinationDirectory: projectDir,
      sharedActor: tabParticipant,
    }, serverLink as never);

    await waitForSent({ uploadIds: ['up-dot-npmrc-srv', 'up-fetch-netrc-tab'] });

    expect(sent.find((m) => m.uploadId === 'up-dot-npmrc-srv')).toMatchObject({
      type: 'file.upload_error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.uploadId === 'up-fetch-netrc-tab')).toMatchObject({
      type: 'file.upload_error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Direct handleFileUpload / handleFileUploadFetch calls also reject dotfile bypasses
    await handleFileUpload({
      type: 'file.upload',
      uploadId: 'direct-dot-npmrc',
      filename: 'e'.repeat(32) + '.txt',
      originalName: '.npmrc',
      sanitizedName: '_npmrc',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
      destinationDirectory: projectDir,
      sharedActor: serverParticipant,
    }, serverLink as never);
    expect(sent.find((m) => m.uploadId === 'direct-dot-npmrc')).toMatchObject({
      type: 'file.upload_error',
      message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      code: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });

    await handleFileUploadFetch({
      type: 'file.upload_fetch',
      uploadId: 'direct-fetch-netrc',
      filename: 'f'.repeat(32) + '.txt',
      originalName: '.netrc',
      sanitizedName: '_netrc',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: 'https://relay.example/direct-netrc',
      destinationDirectory: projectDir,
      sharedActor: serverParticipant,
    }, serverLink as never);
    expect(sent.find((m) => m.uploadId === 'direct-fetch-netrc')).toMatchObject({
      type: 'file.upload_error',
      message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      code: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(lstat(path.join(projectDir, '.npmrc'))).rejects.toThrow();
    await expect(readFile(path.join(projectDir, '.netrc'), 'utf8')).resolves.toBe('machine example password secret\n');

    // 4. Owner upload with legitimate dotfile or non-sensitive file stays allowed
    handleWebCommand({
      type: 'file.upload',
      uploadId: 'owner-npmrc-ok',
      sessionName: 'deck_priv_test',
      filename: '0'.repeat(32) + '.txt',
      originalName: '.npmrc',
      sanitizedName: '_npmrc',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
      destinationDirectory: projectDir,
    }, serverLink as never);
    await vi.waitFor(() => expect(sent.find((m) => m.uploadId === 'owner-npmrc-ok')).toBeDefined());
    expect(sent.find((m) => m.uploadId === 'owner-npmrc-ok')).toMatchObject({
      type: 'file.upload_done',
    });
    await expect(readFile(path.join(projectDir, '.npmrc'), 'utf8')).resolves.toBe(payload.toString('utf8'));
  });

  it('enforces allowedRoot and allowedRootIsFile on file.upload_fetch and prevents originalName/sanitizedName spoofing on file.upload', async () => {
    const outsideDir = path.join(rootDir, 'outside-dir');
    const targetFile = path.join(projectDir, 'target.docx');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(targetFile, 'target\n');

    const payload = Buffer.from('uploaded payload\n', 'utf8');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(payload, {
      headers: { 'content-length': String(payload.length) },
    }));

    // 1. file.upload_fetch outside allowedRoot MUST fail closed before fetching
    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'fetch-outside-root',
      filename: '1'.repeat(32) + '.txt',
      originalName: 'escape.txt',
      sanitizedName: 'escape.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: 'https://relay.example/escape',
      destinationDirectory: outsideDir,
      allowedRoot: projectDir,
    }, serverLink as never);

    // 2. file.upload_fetch with allowedRootIsFile rejects non-matching target filename
    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'fetch-wrong-file-target',
      filename: '2'.repeat(32) + '.docx',
      originalName: 'other.docx',
      sanitizedName: 'other.docx',
      mime: 'application/octet-stream',
      size: payload.length,
      downloadUrl: 'https://relay.example/other',
      destinationDirectory: projectDir,
      allowedRoot: targetFile,
    }, serverLink as never);

    // 3. file.upload with allowedRootIsFile rejects originalName="evil.txt" even if sanitizedName matches staging pattern
    handleWebCommand({
      type: 'file.upload',
      uploadId: 'upload-spoof-stage-name',
      filename: '3'.repeat(32) + '.docx',
      originalName: 'evil.txt',
      sanitizedName: '.oo-stage-123-target.docx',
      mime: 'application/octet-stream',
      size: payload.length,
      content: payload.toString('base64'),
      destinationDirectory: projectDir,
      allowedRoot: targetFile,
    }, serverLink as never);

    const blockedUploadIds = ['fetch-outside-root', 'fetch-wrong-file-target', 'upload-spoof-stage-name'] as const;
    await waitForSent({ uploadIds: blockedUploadIds });

    for (const id of blockedUploadIds) {
      expect(sent.find((m) => m.uploadId === id)).toMatchObject({
        type: 'file.upload_error',
        error: FS_READ_ERROR_CODES.FORBIDDEN_PATH,
      });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // 4. Legitimate file.upload_fetch inside allowedRoot and matching .oo-stage-* succeeds
    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'fetch-stage-ok',
      filename: '4'.repeat(32) + '.docx',
      originalName: '.oo-stage-123-target.docx',
      sanitizedName: '.oo-stage-123-target.docx',
      mime: 'application/octet-stream',
      size: payload.length,
      downloadUrl: 'https://relay.example/stage-ok',
      destinationDirectory: projectDir,
      allowedRoot: targetFile,
    }, serverLink as never);

    await vi.waitFor(() => expect(sent.find((m) => m.uploadId === 'fetch-stage-ok' && m.type === 'file.upload_done')).toBeDefined());
    expect(sent.find((m) => m.uploadId === 'fetch-stage-ok' && m.type === 'file.upload_done')).toMatchObject({
      type: 'file.upload_done',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(projectDir, '.oo-stage-123-target.docx'), 'utf8')).resolves.toBe(payload.toString('utf8'));
  });

  it('blocks unconfined whole-server participant relative paths and symlinks across fs.read, fs.mkdir, fs.write, and siblings while allowing legitimate relative ops', async () => {
    const serverParticipant = makeParticipantActor('shared-server');
    const relocatedUploads = path.join(rootDir, 'relocated-uploads');
    await mkdir(relocatedUploads, { recursive: true });
    await rm(path.join(fakeHome, '.imcodes', 'uploads'), { recursive: true, force: true });
    await symlink(relocatedUploads, path.join(fakeHome, '.imcodes', 'uploads'));
    await writeFile(path.join(relocatedUploads, 'secret.txt'), 'secret-upload-body\n');
    await symlink(path.join(relocatedUploads, 'secret.txt'), path.join(projectDir, 'rel-upload-link'));
    await symlink(path.join(fakeHome, '.ssh', 'missing-key'), path.join(projectDir, 'dangling-ssh'));

    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);

    // Disallowed relative symlinks under unconfined whole-server share (NO sessionName, NO allowedRoot)
    for (const [id, relPath] of [
      ['unconfined-read-imcodes', 'leak-imcodes'],
      ['unconfined-read-key', './leak-key'],
      ['unconfined-read-aws', 'leak-aws-dir/credentials'],
      ['unconfined-read-dangling', 'dangling-ssh'],
      ['unconfined-read-upload-link', 'rel-upload-link'],
    ] as const) {
      handleWebCommand({
        type: 'fs.read',
        requestId: id,
        path: relPath,
        sharedActor: serverParticipant,
      }, serverLink as never);
    }

    handleWebCommand({
      type: 'fs.mkdir',
      requestId: 'unconfined-mkdir-aws',
      path: 'leak-aws-dir/newsub',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.mkdir',
      requestId: 'unconfined-mkdir-aws-nested',
      path: 'leak-aws-dir/nonexistent/deep',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.write',
      requestId: 'unconfined-write-imcodes',
      path: 'leak-imcodes',
      content: 'pwned',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.write',
      requestId: 'unconfined-write-aws-nested',
      path: 'leak-aws-dir/nonexistent/new-cred',
      content: 'secret=1',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.ls',
      requestId: 'unconfined-ls-aws',
      path: 'leak-aws-dir',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.git_status',
      requestId: 'unconfined-git-status-aws',
      path: 'leak-aws-dir',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.git_diff',
      requestId: 'unconfined-git-diff-imcodes',
      path: 'leak-imcodes',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'unconfined-rename-aws',
      path: 'src/ssh-helper.ts',
      newPath: 'leak-aws-dir/moved.ts',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'unconfined-delete-imcodes',
      path: 'leak-imcodes',
      sharedActor: serverParticipant,
    }, serverLink as never);

    // Legitimate relative non-sensitive operations still succeed
    handleWebCommand({
      type: 'fs.read',
      requestId: 'unconfined-read-safe',
      path: 'src/ssh-helper.ts',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.mkdir',
      requestId: 'unconfined-mkdir-safe',
      path: 'safe-rel-dir',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.write',
      requestId: 'unconfined-write-safe',
      path: 'src/rel-created.ts',
      content: 'export const ok = 1;\n',
      sharedActor: serverParticipant,
    }, serverLink as never);

    const blockedRequestIds = [
      'unconfined-read-imcodes',
      'unconfined-read-key',
      'unconfined-read-aws',
      'unconfined-read-dangling',
      'unconfined-read-upload-link',
      'unconfined-mkdir-aws',
      'unconfined-mkdir-aws-nested',
      'unconfined-write-imcodes',
      'unconfined-write-aws-nested',
      'unconfined-ls-aws',
      'unconfined-git-status-aws',
      'unconfined-git-diff-imcodes',
      'unconfined-rename-aws',
      'unconfined-delete-imcodes',
    ] as const;

    await waitForSent({
      requestIds: [...blockedRequestIds, 'unconfined-read-safe', 'unconfined-mkdir-safe', 'unconfined-write-safe'],
    });

    for (const id of blockedRequestIds) {
      expect(sent.find((m) => m.requestId === id)).toMatchObject({
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });
    }

    expect(sent.find((m) => m.requestId === 'unconfined-read-safe')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
      content: 'export const ssh = true;\n',
    });
    expect(sent.find((m) => m.requestId === 'unconfined-mkdir-safe')).toMatchObject({
      type: 'fs.mkdir_response',
      status: 'ok',
    });
    expect(sent.find((m) => m.requestId === 'unconfined-write-safe')).toMatchObject({
      type: 'fs.write_response',
      status: 'ok',
    });
    await expect(readFile(path.join(fakeHome, '.imcodes', 'server.json'), 'utf8')).resolves.toBe('{"token":"secret"}\n');
    await expect(lstat(path.join(fakeHome, '.aws', 'newsub'))).rejects.toThrow();
    await expect(readFile(path.join(projectDir, 'src', 'rel-created.ts'), 'utf8')).resolves.toBe('export const ok = 1;\n');
  });

  it('resolves relative destinationDirectory strictly against confined allowedRoot even when daemon process.cwd differs (P0-1)', async () => {
    const outsideCwd = path.join(rootDir, 'daemon-cwd');
    const allowedSub = path.join(projectDir, 'sub');
    const targetFile = path.join(projectDir, 'target.docx');
    await mkdir(outsideCwd, { recursive: true });
    await mkdir(allowedSub, { recursive: true });
    await writeFile(targetFile, 'target\n');

    const payload = Buffer.from('confined relative upload\n', 'utf8');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(payload, {
      headers: { 'content-length': String(payload.length) },
    }));
    vi.spyOn(process, 'cwd').mockReturnValue(outsideCwd);

    // 1. file.upload with destinationDirectory="." publishes inside projectDir, NOT outsideCwd
    handleWebCommand({
      type: 'file.upload',
      uploadId: 'rel-upload-dot',
      filename: '5'.repeat(32) + '.txt',
      originalName: 'dot-inline.txt',
      sanitizedName: 'dot-inline.txt',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
      destinationDirectory: '.',
      allowedRoot: projectDir,
    }, serverLink as never);

    // 2. file.upload_fetch with destinationDirectory="sub" publishes inside projectDir/sub, NOT outsideCwd/sub
    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'rel-fetch-sub',
      filename: '6'.repeat(32) + '.txt',
      originalName: 'sub-fetch.txt',
      sanitizedName: 'sub-fetch.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: 'https://relay.example/sub-fetch',
      destinationDirectory: 'sub',
      allowedRoot: projectDir,
    }, serverLink as never);

    // 3. File-root staging with destinationDirectory="." writes next to target.docx inside projectDir
    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'rel-fetch-file-stage',
      filename: '7'.repeat(32) + '.docx',
      originalName: '.oo-stage-cwd-target.docx',
      sanitizedName: '.oo-stage-cwd-target.docx',
      mime: 'application/octet-stream',
      size: payload.length,
      downloadUrl: 'https://relay.example/file-stage',
      destinationDirectory: '.',
      allowedRoot: targetFile,
    }, serverLink as never);

    await vi.waitFor(() => {
      for (const id of ['rel-upload-dot', 'rel-fetch-sub', 'rel-fetch-file-stage']) {
        expect(sent.find((m) => m.uploadId === id && m.type === 'file.upload_done')).toBeDefined();
      }
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await expect(readFile(path.join(projectDir, 'dot-inline.txt'), 'utf8')).resolves.toBe(payload.toString('utf8'));
    await expect(readFile(path.join(allowedSub, 'sub-fetch.txt'), 'utf8')).resolves.toBe(payload.toString('utf8'));
    await expect(readFile(path.join(projectDir, '.oo-stage-cwd-target.docx'), 'utf8')).resolves.toBe(payload.toString('utf8'));
    await expect(lstat(path.join(outsideCwd, 'dot-inline.txt'))).rejects.toThrow();
    await expect(lstat(path.join(outsideCwd, 'sub', 'sub-fetch.txt'))).rejects.toThrow();
    await expect(lstat(path.join(outsideCwd, '.oo-stage-cwd-target.docx'))).rejects.toThrow();
  });

  it('rejects scoped fs.rename to relative sensitive symlink destinations when daemon cwd is nested under a different session root (P0-2)', async () => {
    const otherSessionRoot = path.join(rootDir, 'other-session');
    const nestedCwd = path.join(otherSessionRoot, 'nested');
    await mkdir(nestedCwd, { recursive: true });
    await writeFile(path.join(nestedCwd, 'safe.txt'), 'safe content\n');
    await symlink(path.join(fakeHome, '.aws'), path.join(nestedCwd, 'in-root-aws-link'));

    // Also test in-root symlinked .config dir for projected two-segment subtree guard
    await mkdir(path.join(otherSessionRoot, '.config'), { recursive: true });
    await symlink(path.join(otherSessionRoot, '.config'), path.join(nestedCwd, 'in-root-config-link'));
    await mkdir(path.join(nestedCwd, 'gh'), { recursive: true });
    await writeFile(path.join(nestedCwd, 'gh', 'hosts.yml'), 'github.com:\n');

    vi.spyOn(process, 'cwd').mockReturnValue(nestedCwd);

    // 1. Tab-share participant where sessionName resolves to projectDir while process.cwd is nested under otherSessionRoot
    handleWebCommand({
      type: 'fs.rename',
      requestId: 'ren-nested-cwd-tab',
      sessionName: 'deck_priv_test',
      path: 'safe.txt',
      newPath: 'in-root-aws-link/moved.txt',
      sharedActor: makeParticipantActor('shared-tab'),
    }, serverLink as never);

    // 2. Server-share participant scoped via allowedRoot=otherSessionRoot with nested cwd & relative symlink to ~/.aws
    handleWebCommand({
      type: 'fs.rename',
      requestId: 'ren-nested-cwd-allowed-root',
      allowedRoot: otherSessionRoot,
      path: 'safe.txt',
      newPath: 'in-root-aws-link/moved.txt',
      sharedActor: makeParticipantActor('shared-server'),
    }, serverLink as never);

    // 3. Server-share participant moving safe `gh/` dir through in-root symlink into `.config/gh`
    handleWebCommand({
      type: 'fs.rename',
      requestId: 'ren-nested-cwd-projected-config',
      allowedRoot: otherSessionRoot,
      path: 'gh',
      newPath: 'in-root-config-link/gh',
      sharedActor: makeParticipantActor('shared-server'),
    }, serverLink as never);

    const blockedRenameIds = ['ren-nested-cwd-tab', 'ren-nested-cwd-allowed-root', 'ren-nested-cwd-projected-config'] as const;
    await waitForSent({ requestIds: blockedRenameIds });

    for (const id of blockedRenameIds) {
      expect(sent.find((m) => m.requestId === id)).toMatchObject({
        type: 'fs.rename_response',
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });
    }
    await expect(readFile(path.join(nestedCwd, 'safe.txt'), 'utf8')).resolves.toBe('safe content\n');
    await expect(readFile(path.join(nestedCwd, 'gh', 'hosts.yml'), 'utf8')).resolves.toBe('github.com:\n');
    await expect(lstat(path.join(fakeHome, '.aws', 'moved.txt'))).rejects.toThrow();
    await expect(lstat(path.join(otherSessionRoot, '.config', 'gh'))).rejects.toThrow();
  });

  it('protects relocated canonical upload roots across all sibling fs operations and relative aliases while keeping authorized upload previews working (P0-3)', async () => {
    const serverParticipant = makeParticipantActor('shared-server');
    const relocatedUploads = path.join(rootDir, 'relocated-uploads');
    await mkdir(relocatedUploads, { recursive: true });
    await rm(path.join(fakeHome, '.imcodes', 'uploads'), { recursive: true, force: true });
    await symlink(relocatedUploads, path.join(fakeHome, '.imcodes', 'uploads'));

    // Existing ordinary-named upload inside relocated storage, plus relative symlink alias in projectDir
    await writeFile(path.join(relocatedUploads, 'note.txt'), 'ordinary-upload-body\n');
    await symlink(relocatedUploads, path.join(projectDir, 'rel-uploads'));
    const dirWithUploadAlias = path.join(projectDir, 'wrapper-with-upload-alias');
    await mkdir(dirWithUploadAlias, { recursive: true });
    await symlink(relocatedUploads, path.join(dirWithUploadAlias, 'alias'));

    // Also register a legitimate session upload inside relocated storage to verify preview continues working
    const regBytes = Buffer.from('registered-ok\n', 'utf8');
    await handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'relocated-reg-upload',
      filename: '8'.repeat(32) + '.txt',
      originalName: 'registered.txt',
      mime: 'text/plain',
      size: regBytes.length,
      content: regBytes.toString('base64'),
      sessionName: 'deck_priv_test',
    }, serverLink as never);
    const regDone = sent.find((m) => m.uploadId === 'relocated-reg-upload' && m.type === FILE_TRANSFER_MSG.UPLOAD_DONE);
    const registeredPath = (regDone!.attachment as { daemonPath: string }).daemonPath;

    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);

    const payload = Buffer.from('upload-to-alias\n', 'utf8');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(payload, {
      headers: { 'content-length': String(payload.length) },
    }));

    handleWebCommand({
      type: 'file.upload',
      uploadId: 'rel-upload-into-alias',
      filename: '9'.repeat(32) + '.txt',
      originalName: 'note2.txt',
      sanitizedName: 'note2.txt',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
      destinationDirectory: 'rel-uploads',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'file.upload_fetch',
      uploadId: 'rel-fetch-into-alias',
      filename: 'a'.repeat(32) + '.txt',
      originalName: 'note3.txt',
      sanitizedName: 'note3.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: 'https://relay.example/note3',
      destinationDirectory: 'rel-uploads',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'file.search',
      requestId: 'rel-search-alias',
      projectDir: 'rel-uploads',
      query: 'note',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.ls',
      requestId: 'rel-ls-alias',
      path: 'rel-uploads',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.ls',
      requestId: 'rel-ls-parent-filters-alias',
      path: projectDir,
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.git_status',
      requestId: 'rel-git-status-alias',
      path: 'rel-uploads',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.git_diff',
      requestId: 'rel-git-diff-alias',
      path: 'rel-uploads/note.txt',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.mkdir',
      requestId: 'rel-mkdir-alias',
      path: 'rel-uploads/newdir',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.write',
      requestId: 'rel-write-alias',
      path: 'rel-uploads/created.txt',
      content: 'x',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'rel-rename-from-alias',
      path: 'rel-uploads/note.txt',
      newPath: path.join(projectDir, 'stolen.txt'),
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'rel-rename-into-alias',
      path: 'src/ssh-helper.ts',
      newPath: 'rel-uploads/dropped.txt',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'rel-delete-upload-file',
      path: 'rel-uploads/note.txt',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'rel-delete-wrapper-with-alias',
      path: 'wrapper-with-upload-alias',
      sharedActor: serverParticipant,
    }, serverLink as never);

    // Authorized registered upload preview continues working
    handleWebCommand({
      type: 'fs.read',
      requestId: 'rel-read-registered-ok',
      sessionName: 'deck_priv_test',
      path: registeredPath,
      chatFileReference: true,
      sharedActor: serverParticipant,
    }, serverLink as never);

    const blockedAliasUploadIds = ['rel-upload-into-alias', 'rel-fetch-into-alias'] as const;
    const blockedAliasRequestIds = [
      'rel-ls-alias',
      'rel-git-status-alias',
      'rel-git-diff-alias',
      'rel-mkdir-alias',
      'rel-write-alias',
      'rel-rename-from-alias',
      'rel-rename-into-alias',
      'rel-delete-upload-file',
      'rel-delete-wrapper-with-alias',
    ] as const;

    await waitForSent({
      uploadIds: blockedAliasUploadIds,
      requestIds: [
        'rel-search-alias',
        ...blockedAliasRequestIds,
        'rel-ls-parent-filters-alias',
        'rel-read-registered-ok',
      ],
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    for (const id of blockedAliasUploadIds) {
      expect(sent.find((m) => m.uploadId === id)).toMatchObject({
        type: 'file.upload_error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });
    }
    expect(sent.find((m) => m.requestId === 'rel-search-alias')).toMatchObject({
      type: 'file.search_response',
      results: [],
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    for (const id of blockedAliasRequestIds) {
      expect(sent.find((m) => m.requestId === id)).toMatchObject({
        status: 'error',
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });
    }

    const parentLs = sent.find((m) => m.requestId === 'rel-ls-parent-filters-alias');
    expect(parentLs?.status).toBe('ok');
    expect((parentLs?.entries as Array<{ name: string }>).map((e) => e.name)).not.toContain('rel-uploads');

    expect(sent.find((m) => m.requestId === 'rel-read-registered-ok')).toMatchObject({
      type: 'fs.read_response',
      status: 'ok',
    });

    await expect(readFile(path.join(relocatedUploads, 'note.txt'), 'utf8')).resolves.toBe('ordinary-upload-body\n');
    await expect(lstat(path.join(projectDir, 'stolen.txt'))).rejects.toThrow();
    await expect(lstat(path.join(relocatedUploads, 'dropped.txt'))).rejects.toThrow();
    await expect(lstat(path.join(relocatedUploads, 'newdir'))).rejects.toThrow();
    await expect(lstat(path.join(relocatedUploads, 'created.txt'))).rejects.toThrow();
  });

  it('blocks recursive delete/rename and filters search/ls on ordinary physical parent directories containing relocated upload storage (P0-3 closure)', async () => {
    const serverParticipant = makeParticipantActor('shared-server');
    const physicalWrapper = path.join(projectDir, 'physical-wrapper');
    const physicalUploads = path.join(physicalWrapper, 'storage-box');
    const safeSubdir = path.join(physicalWrapper, 'safe-dir');
    const cleanChild = path.join(physicalWrapper, 'safe.txt');
    await mkdir(physicalUploads, { recursive: true });
    await mkdir(safeSubdir, { recursive: true });
    await writeFile(path.join(physicalUploads, 'ordinary-upload.txt'), 'upload-secret\n');
    await writeFile(path.join(safeSubdir, 'ok.txt'), 'ok\n');
    await writeFile(cleanChild, 'safe-text\n');

    await rm(path.join(fakeHome, '.imcodes', 'uploads'), { recursive: true, force: true });
    await symlink(physicalUploads, path.join(fakeHome, '.imcodes', 'uploads'));

    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);

    handleWebCommand({
      type: 'fs.delete',
      requestId: 'phys-wrapper-delete',
      path: 'physical-wrapper',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.rename',
      requestId: 'phys-wrapper-rename',
      path: 'physical-wrapper',
      newPath: 'moved-wrapper',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'file.search',
      requestId: 'phys-wrapper-search',
      projectDir: 'physical-wrapper',
      query: '',
      sharedActor: serverParticipant,
    }, serverLink as never);

    handleWebCommand({
      type: 'fs.ls',
      requestId: 'phys-wrapper-ls',
      path: 'physical-wrapper',
      includeFiles: true,
      sharedActor: serverParticipant,
    }, serverLink as never);

    await waitForSent({
      requestIds: ['phys-wrapper-delete', 'phys-wrapper-rename', 'phys-wrapper-search', 'phys-wrapper-ls'],
    });

    expect(sent.find((m) => m.requestId === 'phys-wrapper-delete')).toMatchObject({
      type: 'fs.delete_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    expect(sent.find((m) => m.requestId === 'phys-wrapper-rename')).toMatchObject({
      type: 'fs.rename_response',
      status: 'error',
      error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });

    const searchResp = sent.find((m) => m.requestId === 'phys-wrapper-search');
    expect(searchResp?.type).toBe('file.search_response');
    expect(searchResp?.results).toContain('safe.txt');
    expect(searchResp?.results).toContain('safe-dir/ok.txt');
    expect(searchResp?.results).not.toContain('storage-box/');
    expect(searchResp?.results).not.toContain('storage-box/ordinary-upload.txt');

    const lsResp = sent.find((m) => m.requestId === 'phys-wrapper-ls');
    expect(lsResp?.status).toBe('ok');
    const lsNames = (lsResp?.entries as Array<{ name: string }>).map((e) => e.name);
    expect(lsNames).toContain('safe.txt');
    expect(lsNames).toContain('safe-dir');
    expect(lsNames).not.toContain('storage-box');

    await expect(readFile(path.join(physicalUploads, 'ordinary-upload.txt'), 'utf8')).resolves.toBe('upload-secret\n');
    await expect(lstat(path.join(projectDir, 'moved-wrapper'))).rejects.toThrow();
  });
});
