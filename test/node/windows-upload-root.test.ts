import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type Socket } from 'node:net';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FS_RIGHTS, evaluateAclReport, type AclReport } from '../../src/node/windows-security.js';
import {
  WINDOWS_ADMINISTRATORS_SID,
  WINDOWS_SYSTEM_SID,
  ensureWindowsUserUploadDirSecured,
  ensureWindowsUserUploadRoot,
  evaluateUploadDirAclReport,
  isIsolatedWindowsHomeOverride,
  isValidWindowsUserSid,
  windowsUserUploadDirAclCommands,
} from '../../src/node/windows-upload-root.js';
import { FILE_TRANSFER_MSG } from '../../shared/transport/file-transfer.js';
import {
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  MACHINE_DIRECT_FRAME_TYPE,
  MACHINE_DIRECT_HANDSHAKE_MSG,
  isRoutableMachineDirectAddress,
  validateMachineDirectTargetHello,
  type MachineDirectUploadRequest,
} from '../../shared/machine-direct-file-transfer.js';
import {
  createMachineDirectProof,
  deriveMachineDirectTransferKey,
  encryptMachineDirectFrame,
  receiveMachineDirectUpload,
} from '../../src/daemon/machine-direct-transfer.js';

const cleanupDirs: string[] = [];
const httpServers: Array<ReturnType<typeof createServer>> = [];
const netServers: Array<ReturnType<typeof createNetServer>> = [];

const ALICE_SID = 'S-1-5-21-1000-2000-3000-1001';
const BOB_SID = 'S-1-5-21-1000-2000-3000-1002';

afterEach(async () => {
  const handler = await import('../../src/daemon/file-transfer-handler.js');
  handler.__setWindowsUploadRootResolverForTests(null);
  vi.restoreAllMocks();
  await Promise.all(httpServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all(netServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeUploadAclReport(userSid: string, overrides: Partial<AclReport> = {}): AclReport {
  return {
    path: 'C:\\Users\\alice\\AppData\\Local\\IM.codes\\node\\uploads',
    owner: WINDOWS_SYSTEM_SID,
    protectedDacl: true,
    principals: [
      { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
      { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
      { sid: userSid, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
    ],
    raw: '{}',
    ...overrides,
  };
}

function privateIpv4Host(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal && isRoutableMachineDirectAddress(address.address)) {
        return address.address;
      }
    }
  }
  throw new Error('private IPv4 test interface unavailable');
}

describe('Windows LocalSystem upload staging root', () => {
  it('stays disabled off Windows, for non-SYSTEM processes, for isolated IMCODES_HOME overrides, and when no user resolves', async () => {
    expect(isIsolatedWindowsHomeOverride({ IMCODES_HOME: 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\test-home' })).toBe(true);
    expect(isIsolatedWindowsHomeOverride({ IMCODES_HOME: 'C:\\ProgramData\\imcodes-node', ProgramData: 'C:\\ProgramData' })).toBe(false);
    expect(isIsolatedWindowsHomeOverride({ IMCODES_HOME: 'C:\\ProgramData\\IM.codes\\node', ProgramData: 'C:\\ProgramData' })).toBe(false);
    expect(isIsolatedWindowsHomeOverride({})).toBe(false);

    // Off Windows
    await expect(ensureWindowsUserUploadRoot({
      platform: 'linux',
      isSystemProcess: () => true,
      resolveTargetPrincipal: () => ({ sid: ALICE_SID, profileDir: 'C:\\Users\\alice' }),
    })).resolves.toBeNull();

    // Isolated IMCODES_HOME in tests must never touch real user profiles
    const probePrincipal = vi.fn(() => ({ sid: ALICE_SID, profileDir: 'C:\\Users\\alice' }));
    await expect(ensureWindowsUserUploadRoot({
      platform: 'win32',
      env: { IMCODES_HOME: 'C:\\Temp\\isolated-imcodes-home', ProgramData: 'C:\\ProgramData' },
      isSystemProcess: () => true,
      resolveTargetPrincipal: probePrincipal,
    })).resolves.toBeNull();
    expect(probePrincipal).not.toHaveBeenCalled();

    // Non-SYSTEM process returns null
    await expect(ensureWindowsUserUploadRoot({
      platform: 'win32',
      env: { ProgramData: 'C:\\ProgramData' },
      isSystemProcess: () => false,
      resolveTargetPrincipal: probePrincipal,
    })).resolves.toBeNull();
    expect(probePrincipal).not.toHaveBeenCalled();

    // SYSTEM process with no resolved desktop/single user returns null
    await expect(ensureWindowsUserUploadRoot({
      platform: 'win32',
      env: { ProgramData: 'C:\\ProgramData' },
      isSystemProcess: () => true,
      resolveTargetPrincipal: () => null,
    })).resolves.toBeNull();
  });

  it('builds protected SYSTEM + Administrators + target user DACLs and verifies credential ACL stays unchanged', () => {
    expect(isValidWindowsUserSid(ALICE_SID)).toBe(true);
    expect(isValidWindowsUserSid('S-1-12-1-1000-2000-3000-4000')).toBe(true);
    expect(isValidWindowsUserSid('S-1-1-0')).toBe(false);
    expect(isValidWindowsUserSid('alice; whoami')).toBe(false);

    const targetDir = 'C:\\Users\\alice\\AppData\\Local\\IM.codes\\node\\uploads';
    expect(windowsUserUploadDirAclCommands(targetDir, ALICE_SID)).toEqual([
      [targetDir, '/reset'],
      [targetDir, '/grant:r', '*S-1-5-18:(OI)(CI)F'],
      [targetDir, '/grant:r', '*S-1-5-32-544:(OI)(CI)F'],
      [targetDir, '/grant:r', `*${ALICE_SID}:(OI)(CI)F`],
      [targetDir, '/inheritance:r'],
      [targetDir, '/setowner', '*S-1-5-18'],
    ]);

    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID), ALICE_SID).ok).toBe(true);
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, { protectedDacl: false }), ALICE_SID).reason)
      .toBe('dacl_inheritance_enabled');
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, {
      principals: [...makeUploadAclReport(ALICE_SID).principals, {
        sid: BOB_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.ReadData,
      }],
    }), ALICE_SID).reason).toMatch(/^unauthorized_allow:/);
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, {
      principals: makeUploadAclReport(ALICE_SID).principals.filter((p) => p.sid !== ALICE_SID),
    }), ALICE_SID).reason).toBe(`missing_full_control:${ALICE_SID}`);

    // Crucially: assertCredentialDirSecured evaluator (ProgramData\\imcodes-node) still rejects user SIDs!
    expect(evaluateAclReport(makeUploadAclReport(ALICE_SID)).ok).toBe(false);
  });

  it('walks profile directories cleanly, applies protected DACL, and rejects reparse points fail-closed', async () => {
    const existingDirs = new Set<string>(['C:\\Users\\alice']);
    const createdDirs: string[] = [];
    const aclApplied: Array<{ dir: string; sid: string }> = [];

    const resolved = await ensureWindowsUserUploadRoot({
      platform: 'win32',
      env: { ProgramData: 'C:\\ProgramData' },
      isSystemProcess: () => true,
      resolveTargetPrincipal: () => ({ sid: ALICE_SID, profileDir: 'C:\\Users\\alice\\' }),
      statImpl: async (p) => (existingDirs.has(p) ? { isDirectory: () => true, isSymbolicLink: () => false } : null),
      mkdirImpl: async (p) => {
        existingDirs.add(p);
        createdDirs.push(p);
      },
      hasReparsePoint: async () => false,
      applyAcl: async (dir, sid) => { aclApplied.push({ dir, sid }); },
      verifyAcl: async (dir, sid) => evaluateUploadDirAclReport(makeUploadAclReport(sid, { path: dir }), sid),
    });

    const expected = 'C:\\Users\\alice\\AppData\\Local\\IM.codes\\node\\uploads';
    expect(resolved).toBe(expected);
    expect(createdDirs).toEqual([
      'C:\\Users\\alice\\AppData',
      'C:\\Users\\alice\\AppData\\Local',
      'C:\\Users\\alice\\AppData\\Local\\IM.codes',
      'C:\\Users\\alice\\AppData\\Local\\IM.codes\\node',
      expected,
    ]);
    expect(aclApplied).toEqual([{ dir: expected, sid: ALICE_SID }]);

    // Reparse-point / junction on intermediate IM.codes directory MUST fail closed before mkdir or ACL writes
    const aclOnJunction = vi.fn();
    await expect(ensureWindowsUserUploadDirSecured('C:\\Users\\alice', ALICE_SID, {
      statImpl: async (p) => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async (p) => win32.basename(p) === 'IM.codes',
      applyAcl: aclOnJunction,
      verifyAcl: async () => ({ ok: true, reason: 'ok' }),
    })).rejects.toThrow(/windows_upload_reparse_point_refused/);
    expect(aclOnJunction).not.toHaveBeenCalled();

    // Symlink at profile root fails closed across both POSIX and Windows
    await expect(ensureWindowsUserUploadDirSecured('C:\\Users\\alice', ALICE_SID, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => true }),
      hasReparsePoint: async () => false,
      applyAcl: aclOnJunction,
      verifyAcl: async () => ({ ok: true, reason: 'ok' }),
    })).rejects.toThrow(/windows_upload_reparse_point_refused/);
    expect(aclOnJunction).not.toHaveBeenCalled();
  });

  it('stages uploads, handles delete/cleanup/download across user switches, and fails closed on reparse errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-upload-e2e-'));
    cleanupDirs.push(root);
    const aliceUploads = join(root, 'users', 'alice', 'AppData', 'Local', 'IM.codes', 'node', 'uploads');
    const bobUploads = join(root, 'users', 'bob', 'AppData', 'Local', 'IM.codes', 'node', 'uploads');

    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    let currentRoot: () => Promise<string | null> = async () => aliceUploads;
    transfer.__setWindowsUploadRootResolverForTests(() => currentRoot());

    const payload = Buffer.from('hello-from-system-to-shell_session1', 'utf8');
    const server = createServer((req, res) => {
      if (req.url === '/hello.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(payload.length) });
        res.end(payload);
        return;
      }
      res.writeHead(404).end();
    });
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const sentAlice: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'win-up-1',
      filename: `${'1'.repeat(32)}.txt`,
      originalName: 'hello.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/hello.txt`,
    }, { send: (msg) => sentAlice.push(msg as Record<string, unknown>) });

    const doneAlice = sentAlice.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as {
      attachment: { id: string; daemonPath: string };
    } | undefined;
    expect(doneAlice).toBeTruthy();
    expect(doneAlice!.attachment.daemonPath.startsWith(aliceUploads)).toBe(true);
    expect((await readFile(doneAlice!.attachment.daemonPath)).toString('utf8')).toBe(payload.toString('utf8'));

    // Switch active interactive user to Bob: new uploads go to Bob's profile,
    // while Alice's prior upload remains downloadable and cleanly deletable!
    currentRoot = async () => bobUploads;
    const dlAlice: Array<Record<string, unknown>> = [];
    await transfer.handleFileDownload({
      type: FILE_TRANSFER_MSG.DOWNLOAD,
      downloadId: 'win-dl-alice',
      attachmentId: doneAlice!.attachment.id,
    }, { send: (msg) => dlAlice.push(msg as Record<string, unknown>) });
    expect(dlAlice.find((m) => m.type === FILE_TRANSFER_MSG.DOWNLOAD_DONE)?.content).toBe(payload.toString('base64'));

    const sentBob: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'win-up-2',
      filename: `${'2'.repeat(32)}.txt`,
      originalName: 'bob.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/hello.txt`,
    }, { send: (msg) => sentBob.push(msg as Record<string, unknown>) });
    const doneBob = sentBob.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as {
      attachment: { id: string; daemonPath: string };
    };
    expect(doneBob.attachment.daemonPath.startsWith(bobUploads)).toBe(true);

    // Delete Alice's attachment cleanly after active user changed to Bob
    const delAlice: Array<Record<string, unknown>> = [];
    await transfer.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'win-del-alice',
      attachmentId: doneAlice!.attachment.id,
    }, { send: (msg) => delAlice.push(msg as Record<string, unknown>) });
    expect(delAlice.find((m) => m.type === FILE_TRANSFER_MSG.DELETE_DONE)).toBeTruthy();
    await expect(access(doneAlice!.attachment.daemonPath)).rejects.toThrow();

    // Create an expired upload folder in Alice's root and trigger cleanup via Bob's next upload
    const staleDir = join(aliceUploads, 'a'.repeat(32));
    await mkdir(staleDir, { recursive: true });
    await writeFile(join(staleDir, 'old.txt'), 'old');
    const expiredDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(staleDir, expiredDate, expiredDate);

    // Delete Bob's upload cleanly, then verify stale cleanup triggers without touching Bob's deleted file
    const sentTrigger: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'win-up-3',
      filename: `${'3'.repeat(32)}.txt`,
      originalName: 'bob2.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/hello.txt`,
    }, { send: (msg) => sentTrigger.push(msg as Record<string, unknown>) });
    expect(sentTrigger.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBeTruthy();
    await expect(access(staleDir)).rejects.toThrow();

    // Reparse-point refusal error propagates fail-closed on upload
    currentRoot = async () => { throw new Error('windows_upload_reparse_point_refused:C:\\Users\\bob\\AppData\\Local\\IM.codes'); };
    const failedUpload: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'win-up-fail',
      filename: `${'4'.repeat(32)}.txt`,
      originalName: 'fail.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/hello.txt`,
    }, { send: (msg) => failedUpload.push(msg as Record<string, unknown>) });
    expect(failedUpload.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_ERROR)).toBeTruthy();
  });

  it('stages machine-direct uploads into the active Windows upload root rather than imcodesStateDir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-direct-'));
    cleanupDirs.push(root);
    const aliceUploads = join(root, 'users', 'alice', 'AppData', 'Local', 'IM.codes', 'node', 'uploads');

    const handler = await import('../../src/daemon/file-transfer-handler.js');
    handler.__setWindowsUploadRootResolverForTests(async () => aliceUploads);

    const payload = randomBytes(1024);
    const clientUploadId = randomBytes(24).toString('base64url');
    const request: Omit<MachineDirectUploadRequest, 'candidates'> = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      clientUploadId,
      capability: randomBytes(32).toString('base64url'),
      originalName: 'direct-win.bin',
      size: payload.length,
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    };

    const server = createNetServer((socket: Socket) => {
      void (async () => {
        let buf = Buffer.alloc(0);
        const line = await new Promise<unknown>((resolve, reject) => {
          socket.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const nl = buf.indexOf(0x0a);
            if (nl >= 0) resolve(JSON.parse(buf.subarray(0, nl).toString('utf8')));
          });
          socket.once('error', reject);
        });
        const targetHello = validateMachineDirectTargetHello(line)!;
        const sourceNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
        socket.write(`${JSON.stringify({
          type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
          requestId: request.requestId,
          nonce: sourceNonce,
          proof: createMachineDirectProof(
            request.capability,
            'source',
            request.requestId,
            targetHello.nonce,
            sourceNonce,
            0,
          ),
        })}\n`);
        const key = deriveMachineDirectTransferKey(request.capability, targetHello.nonce, sourceNonce, request.requestId);
        socket.write(encryptMachineDirectFrame(key, request.requestId, 0n, Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), payload])));
        const finish = Buffer.alloc(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.FINISH_FRAME_PLAINTEXT_BYTES);
        finish[0] = MACHINE_DIRECT_FRAME_TYPE.FINISH;
        finish.writeBigUInt64BE(BigInt(payload.length), 1);
        socket.write(encryptMachineDirectFrame(key, request.requestId, 1n, finish));
      })();
    });
    netServers.push(server);
    await new Promise<void>((resolve) => server.listen({ host: '0.0.0.0', port: 0 }, resolve));
    const port = (server.address() as { port: number }).port;

    const response = await receiveMachineDirectUpload({
      ...request,
      candidates: [{ host: privateIpv4Host(), port }],
    });
    expect(response.type).toBe(MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE);
    const done = response as { attachment: { daemonPath: string } };
    expect(done.attachment.daemonPath.startsWith(aliceUploads)).toBe(true);
    expect(createHash('sha256').update(await readFile(done.attachment.daemonPath)).digest('hex'))
      .toBe(createHash('sha256').update(payload).digest('hex'));
    const defaultUploads = join(homedir(), '.imcodes', 'uploads');
    const leaked = (await readdir(defaultUploads).catch(() => [])).filter((f) => f.includes(clientUploadId));
    expect(leaked).toEqual([]);
  });
});
