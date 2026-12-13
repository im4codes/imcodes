import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FS_RIGHTS, evaluateAclReport, type AclReport } from '../../src/node/windows-security.js';
import {
  WINDOWS_ADMINISTRATORS_SID,
  WINDOWS_SYSTEM_SID,
  WINDOWS_USER_READ_EXECUTE,
  assertNoReparsePointsFromRoot,
  ensureWindowsUserUploadDirSecured,
  ensureWindowsUserUploadRoot,
  evaluateUploadDirAclReport,
  isIsolatedWindowsHomeOverride,
  isValidWindowsUserSid,
  resolveWindowsUserUploadPath,
  verifyWindowsUploadRootPath,
  windowsUploadPartitionAclCommands,
  windowsUserUploadDirAclCommands,
} from '../../src/node/windows-upload-root.js';
import { DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX } from '../../shared/direct-file-transfer.js';
import { FILE_TRANSFER_DELETE_ERROR, FILE_TRANSFER_MSG } from '../../shared/transport/file-transfer.js';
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
  type receiveMachineDirectUpload as ReceiveMachineDirectUploadFn,
} from '../../src/daemon/machine-direct-transfer.js';

const cleanupDirs: string[] = [];
const httpServers: Array<ReturnType<typeof createServer>> = [];
const netServers: Array<ReturnType<typeof createNetServer>> = [];

const ALICE_SID = 'S-1-5-21-1000-2000-3000-1001';
const BOB_SID = 'S-1-5-21-1000-2000-3000-1002';

const origImcodesHome = process.env.IMCODES_HOME;

beforeEach(async () => {
  const testHome = await mkdtemp(join(tmpdir(), 'imcodes-win-home-'));
  cleanupDirs.push(testHome);
  process.env.IMCODES_HOME = testHome;
});

afterEach(async () => {
  vi.resetModules();
  const handler = await import('../../src/daemon/file-transfer-handler.js');
  handler.__setWindowsUploadRootResolverForTests(null);
  handler.__setWindowsUploadRootVerifierForTests(null);
  vi.restoreAllMocks();
  if (origImcodesHome === undefined) delete process.env.IMCODES_HOME;
  else process.env.IMCODES_HOME = origImcodesHome;
  await Promise.all(httpServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all(netServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makePartitionAclReport(dir = 'C:\\ProgramData\\imcodes-node-uploads', overrides: Partial<AclReport> = {}): AclReport {
  return {
    path: dir,
    owner: WINDOWS_SYSTEM_SID,
    protectedDacl: true,
    principals: [
      { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
      { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
    ],
    raw: '{}',
    ...overrides,
  };
}

function makeUploadAclReport(userSid: string, overrides: Partial<AclReport> = {}): AclReport {
  return {
    path: resolveWindowsUserUploadPath(userSid),
    owner: WINDOWS_SYSTEM_SID,
    protectedDacl: true,
    principals: [
      { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
      { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
      { sid: userSid, isAllow: true, inherited: false, rights: WINDOWS_USER_READ_EXECUTE },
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

describe('Windows LocalSystem upload staging root (Option 1 partition)', () => {
  it('stays disabled off Windows, for non-SYSTEM processes, for isolated IMCODES_HOME overrides, and when no user resolves', async () => {
    expect(isIsolatedWindowsHomeOverride({ IMCODES_HOME: 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\test-home' })).toBe(true);
    expect(isIsolatedWindowsHomeOverride({ IMCODES_HOME: 'C:\\ProgramData\\imcodes-node', ProgramData: 'C:\\ProgramData' })).toBe(false);
    expect(isIsolatedWindowsHomeOverride({ IMCODES_HOME: 'C:\\ProgramData\\IM.codes\\node', ProgramData: 'C:\\ProgramData' })).toBe(false);
    expect(isIsolatedWindowsHomeOverride({})).toBe(false);

    // Off Windows
    await expect(ensureWindowsUserUploadRoot({
      platform: 'linux',
      env: { ProgramData: 'C:\\ProgramData' },
      isSystemProcess: () => true,
      resolveTargetPrincipal: () => ({ sid: ALICE_SID }),
    })).resolves.toBeNull();

    // Isolated IMCODES_HOME in tests must never touch real ProgramData user partitions
    const probePrincipal = vi.fn(() => ({ sid: ALICE_SID }));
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

  it('enforces protected SYSTEM/Admin + user RX DACLs without /reset and keeps credential ACL strictly SYSTEM+Admin', () => {
    expect(isValidWindowsUserSid(ALICE_SID)).toBe(true);
    expect(isValidWindowsUserSid('S-1-12-1-1000-2000-3000-4000')).toBe(true);
    expect(isValidWindowsUserSid('S-1-1-0')).toBe(false);
    expect(isValidWindowsUserSid('alice; whoami')).toBe(false);

    const partitionDir = 'C:\\ProgramData\\imcodes-node-uploads';
    const userDir = resolveWindowsUserUploadPath(ALICE_SID);
    expect(userDir).toBe(`C:\\ProgramData\\imcodes-node-uploads\\${ALICE_SID}`);

    // Neither partition nor per-SID command sequences ever contain /reset
    const partCmds = windowsUploadPartitionAclCommands(partitionDir);
    expect(JSON.stringify(partCmds)).not.toContain('/reset');
    expect(partCmds).toEqual([[
      partitionDir,
      '/inheritance:r',
      '/grant:r', '*S-1-5-18:(OI)(CI)F',
      '/grant:r', '*S-1-5-32-544:(OI)(CI)F',
      '/setowner', '*S-1-5-18',
    ]]);

    const userCmds = windowsUserUploadDirAclCommands(userDir, ALICE_SID);
    expect(JSON.stringify(userCmds)).not.toContain('/reset');
    expect(userCmds).toEqual([[
      userDir,
      '/inheritance:r',
      '/grant:r', '*S-1-5-18:(OI)(CI)F',
      '/grant:r', '*S-1-5-32-544:(OI)(CI)F',
      '/grant:r', `*${ALICE_SID}:(OI)(CI)RX`,
      '/setowner', '*S-1-5-18',
    ]]);

    // Valid read-only user RX report passes
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID), ALICE_SID).ok).toBe(true);

    // Reject write/delete/FullControl for user SID (user must never have write or junction control)
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, {
      principals: [
        { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
        { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
        { sid: ALICE_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
      ],
    }), ALICE_SID).reason).toMatch(/^excessive_user_rights:/);

    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, {
      principals: [
        { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
        { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
        { sid: ALICE_SID, isAllow: true, inherited: false, rights: WINDOWS_USER_READ_EXECUTE | FS_RIGHTS.WriteData },
      ],
    }), ALICE_SID).reason).toMatch(/^excessive_user_rights:/);

    // Reject inherited DACL, user ownership, or unauthorized principal
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, { protectedDacl: false }), ALICE_SID).reason)
      .toBe('dacl_inheritance_enabled');
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, { owner: ALICE_SID }), ALICE_SID).reason)
      .toBe(`unauthorized_owner:${ALICE_SID}`);
    expect(evaluateUploadDirAclReport(makeUploadAclReport(ALICE_SID, {
      principals: [...makeUploadAclReport(ALICE_SID).principals, {
        sid: BOB_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.ReadData,
      }],
    }), ALICE_SID).reason).toMatch(/^unauthorized_allow:/);

    // Crucially: assertCredentialDirSecured evaluator (ProgramData\\imcodes-node) still rejects user SIDs!
    expect(evaluateAclReport(makeUploadAclReport(ALICE_SID)).ok).toBe(false);
  });

  it('walks from volume root C:\\, rejects ancestor junctions/reparse points and ACL/handle drift fail-closed', async () => {
    const existingDirs = new Set<string>(['C:\\', 'C:\\ProgramData']);
    const checkedSegments: string[] = [];
    const createdDirs: string[] = [];
    const parentAclApplied: string[] = [];
    const userAclApplied: Array<{ dir: string; sid: string }> = [];

    const resolved = await ensureWindowsUserUploadRoot({
      platform: 'win32',
      env: { ProgramData: 'C:\\ProgramData' },
      isSystemProcess: () => true,
      resolveTargetPrincipal: () => ({ sid: ALICE_SID }),
      statImpl: async (p) => {
        checkedSegments.push(p);
        return existingDirs.has(p) ? { isDirectory: () => true, isSymbolicLink: () => false } : null;
      },
      mkdirImpl: async (p) => {
        existingDirs.add(p);
        createdDirs.push(p);
      },
      hasReparsePoint: async () => false,
      applyParentAcl: async (dir) => { parentAclApplied.push(dir); },
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir)),
      applyAcl: async (dir, sid) => { userAclApplied.push({ dir, sid }); },
      verifyAcl: async (dir, sid) => evaluateUploadDirAclReport(makeUploadAclReport(sid, { path: dir }), sid),
      verifyFinalPath: async () => true,
    });

    const expected = resolveWindowsUserUploadPath(ALICE_SID);
    expect(resolved).toBe(expected);
    // Checked from volume root C:\ -> ProgramData -> imcodes-node-uploads
    expect(checkedSegments.slice(0, 3)).toEqual(['C:\\', 'C:\\ProgramData', 'C:\\ProgramData\\imcodes-node-uploads']);
    expect(createdDirs).toEqual(['C:\\ProgramData\\imcodes-node-uploads', expected]);
    expect(parentAclApplied).toEqual(['C:\\ProgramData\\imcodes-node-uploads']);
    expect(userAclApplied).toEqual([{ dir: expected, sid: ALICE_SID }]);

    // Reparse-point at C:\ProgramData ancestor MUST fail closed BEFORE mkdir or ACL writes
    const aclOnJunction = vi.fn();
    await expect(assertNoReparsePointsFromRoot(expected, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async (p) => p === 'C:\\ProgramData',
    })).rejects.toThrow(/windows_upload_reparse_point_refused:C:\\ProgramData/);

    await expect(ensureWindowsUserUploadDirSecured(ALICE_SID, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async (p) => win32.basename(p) === 'ProgramData',
      applyParentAcl: aclOnJunction,
      applyAcl: aclOnJunction,
    })).rejects.toThrow(/windows_upload_reparse_point_refused/);
    expect(aclOnJunction).not.toHaveBeenCalled();

    // Post-registration re-validation fails if ancestor becomes a reparse point, handle mismatches, or user gains write access
    await expect(verifyWindowsUploadRootPath(expected, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async () => false,
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir)),
      verifyAcl: async (dir, sid) => evaluateUploadDirAclReport(makeUploadAclReport(sid, { path: dir }), sid),
      verifyFinalPath: async () => true,
    })).resolves.toBe(true);

    await expect(verifyWindowsUploadRootPath(expected, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async (p) => p === 'C:\\ProgramData\\imcodes-node-uploads',
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir)),
      verifyAcl: async (dir, sid) => evaluateUploadDirAclReport(makeUploadAclReport(sid, { path: dir }), sid),
      verifyFinalPath: async () => true,
    })).resolves.toBe(false);

    await expect(verifyWindowsUploadRootPath(expected, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async () => false,
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir)),
      verifyAcl: async (dir, sid) => evaluateUploadDirAclReport(makeUploadAclReport(sid, {
        path: dir,
        principals: [
          { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
          { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
          { sid: sid, isAllow: true, inherited: false, rights: FS_RIGHTS.FullControl },
        ],
      }), sid),
      verifyFinalPath: async () => true,
    })).resolves.toBe(false);
  });

  it('keeps metadata/intents in service-private storage and rejects post-registration ancestor symlink swap + forged records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-p0-1-'));
    cleanupDirs.push(root);
    const uploadsPartition = join(root, 'ProgramData', 'imcodes-node-uploads');
    const aliceUploads = join(uploadsPartition, ALICE_SID);
    const bobUploads = join(uploadsPartition, BOB_SID);
    const attackerTarget = join(root, 'attacker-victim');
    await mkdir(aliceUploads, { recursive: true });
    await mkdir(bobUploads, { recursive: true });
    await mkdir(attackerTarget, { recursive: true });
    await writeFile(join(attackerTarget, 'victim.txt'), 'do-not-delete');

    const serviceUploads = join(process.env.IMCODES_HOME!, 'uploads');
    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    let activeSid = ALICE_SID;
    transfer.__setWindowsUploadRootResolverForTests(async () => join(uploadsPartition, activeSid));

    const payload = Buffer.from('alice-readonly-file', 'utf8');
    const server = createServer((req, res) => {
      if (req.url === '/alice.txt') {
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
      uploadId: 'win-p0-1-alice',
      filename: `${'1'.repeat(32)}.txt`,
      originalName: 'alice.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/alice.txt`,
    }, { send: (msg) => sentAlice.push(msg as Record<string, unknown>) });
    const doneAlice = sentAlice.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as {
      attachment: { id: string; daemonPath: string };
    };
    expect(doneAlice.attachment.daemonPath.startsWith(aliceUploads)).toBe(true);

    // Sidecar metadata MUST live inside serviceUploads/.service-meta, NEVER inside aliceUploads
    const aliceUploadSubdir = join(aliceUploads, doneAlice.attachment.id);
    expect(await readdir(aliceUploadSubdir)).toEqual(['alice.txt']);
    const metaFiles = await readdir(join(serviceUploads, '.service-meta'));
    expect(metaFiles).toContain(`${doneAlice.attachment.id}.meta.json`);

    // Plant a forged .meta.json and forged .commit-intent.json inside aliceUploads (if someone ever dropped them there):
    // recovery must ignore both!
    await writeFile(join(aliceUploadSubdir, '.meta.json'), JSON.stringify({ originalName: 'forged-evil.exe' }));
    await writeFile(join(aliceUploads, 'forged.bin'), 'evil');
    await writeFile(
      join(aliceUploads, `forged.bin${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`),
      JSON.stringify({
        clientUploadId: 'forged-cid',
        filename: 'forged.bin',
        originalName: 'forged.bin',
        resolved: join(aliceUploads, 'forged.bin'),
        size: 4,
        destinationDirectory: attackerTarget,
      }),
    );

    const directWorker = await import('../../src/daemon/direct-file-transfer-worker.js');
    expect(await directWorker.recoverInterruptedUploadCommits()).toBe(0);
    await expect(access(join(attackerTarget, 'forged.bin'))).rejects.toThrow();

    // Switch active user to Bob and swap Alice's directory ancestor with a real symlink to attackerTarget!
    activeSid = BOB_SID;
    const oldLeafStat = await lstat(aliceUploadSubdir).catch(() => null);
    expect(oldLeafStat).not.toBeNull();
    await rm(aliceUploads, { recursive: true, force: true });
    await symlink(attackerTarget, aliceUploads);

    // Subsequent delete against Alice's registered attachment MUST fail closed (FORBIDDEN) and NOT touch victim.txt
    const delRes: Array<Record<string, unknown>> = [];
    await transfer.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'del-compromised',
      attachmentId: doneAlice.attachment.id,
    }, { send: (msg) => delRes.push(msg as Record<string, unknown>) });
    expect(delRes).toContainEqual(expect.objectContaining({
      type: FILE_TRANSFER_MSG.DELETE_ERROR,
      error: FILE_TRANSFER_DELETE_ERROR.FORBIDDEN,
    }));
    expect((await readFile(join(attackerTarget, 'victim.txt'))).toString('utf8')).toBe('do-not-delete');

    // Backdate victim.txt so TTL cleanup would delete it if it followed the compromised root — must skip safely!
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(join(attackerTarget, 'victim.txt'), oldTime, oldTime);

    const bobSent: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'win-p0-1-bob',
      filename: `${'2'.repeat(32)}.txt`,
      originalName: 'alice.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/alice.txt`,
    }, { send: (msg) => bobSent.push(msg as Record<string, unknown>) });
    expect(bobSent.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBeTruthy();
    expect((await readFile(join(attackerTarget, 'victim.txt'))).toString('utf8')).toBe('do-not-delete');

    // Also on simulated restart, compromised root is skipped by recoverRegistry and forged .meta.json is never trusted
    vi.resetModules();
    const restarted = await import('../../src/daemon/file-transfer-handler.js');
    restarted.__setWindowsUploadRootResolverForTests(async () => bobUploads);
    await restarted.initFileTransfer();
    expect(restarted.lookupAttachmentByClientUploadId('forged-cid')).toBeUndefined();
  });

  it('pins per-transfer upload root across concurrent user switches and syncs worker roots across process restarts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-p0-2-'));
    cleanupDirs.push(root);
    const uploadsPartition = join(root, 'ProgramData', 'imcodes-node-uploads');
    const aliceUploads = join(uploadsPartition, ALICE_SID);
    const bobUploads = join(uploadsPartition, BOB_SID);
    await mkdir(aliceUploads, { recursive: true });
    await mkdir(bobUploads, { recursive: true });

    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    let currentRoot = aliceUploads;
    transfer.__setWindowsUploadRootResolverForTests(async () => currentRoot);

    let releaseAliceStream!: () => void;
    const aliceStreamGate = new Promise<void>((resolve) => { releaseAliceStream = resolve; });
    const payloadA = Buffer.from('from-alice-concurrent');
    const payloadB = Buffer.from('from-bob-concurrent');

    const server = createServer((req, res) => {
      if (req.url === '/alice-slow') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(payloadA.length) });
        void aliceStreamGate.then(() => {
          res.end(payloadA);
        });
        return;
      }
      if (req.url === '/bob-fast') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(payloadB.length) });
        res.end(payloadB);
        return;
      }
      res.writeHead(404).end();
    });
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    // Start Alice's upload while active root is Alice, then immediately switch active root to Bob mid-flight!
    const sentAlice: Array<Record<string, unknown>> = [];
    const alicePromise = transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'concurrent-alice',
      filename: `${'a'.repeat(32)}.txt`,
      originalName: 'a.txt',
      mime: 'text/plain',
      size: payloadA.length,
      downloadUrl: `http://127.0.0.1:${port}/alice-slow`,
    }, { send: (msg) => sentAlice.push(msg as Record<string, unknown>) });

    // Wait a tick so Alice is past ensureUploadDirectory and blocked on HTTP stream; now switch user to Bob!
    await new Promise((r) => setTimeout(r, 30));
    currentRoot = bobUploads;

    const sentBob: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'concurrent-bob',
      filename: `${'b'.repeat(32)}.txt`,
      originalName: 'b.txt',
      mime: 'text/plain',
      size: payloadB.length,
      downloadUrl: `http://127.0.0.1:${port}/bob-fast`,
    }, { send: (msg) => sentBob.push(msg as Record<string, unknown>) });

    releaseAliceStream();
    await alicePromise;

    const doneAlice = sentAlice.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as {
      attachment: { id: string; daemonPath: string };
    };
    const doneBob = sentBob.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE) as {
      attachment: { id: string; daemonPath: string };
    };
    expect(doneAlice.attachment.daemonPath.startsWith(aliceUploads)).toBe(true);
    expect(doneBob.attachment.daemonPath.startsWith(bobUploads)).toBe(true);

    // Worker-to-host root registration + restart persistence test:
    // Create a file staged by worker in a third user's root (Charlie) that the host never called ensureUploadDirectory on!
    const CHARLIE_SID = 'S-1-5-21-1000-2000-3000-1003';
    const charlieUploads = join(uploadsPartition, CHARLIE_SID);
    await mkdir(charlieUploads, { recursive: true });
    const workerFilename = `${'c'.repeat(32)}_worker.txt`;
    const workerResolved = join(charlieUploads, workerFilename);
    await writeFile(workerResolved, 'from-isolated-worker');

    const directRef = await transfer.finalizeDirectUploadedFile({
      clientUploadId: 'worker-charlie-cid',
      filename: workerFilename,
      originalName: 'worker.txt',
      mime: 'text/plain',
      resolved: workerResolved,
      size: 20,
    });
    expect(directRef.daemonPath).toBe(workerResolved);

    // Host can immediately delete Charlie's worker-staged file even though currentRoot === bobUploads!
    // Restart simulation FIRST: reload fresh module with currentRoot === bobUploads (Charlie NOT returned by resolver),
    // verify recoverRegistry recovers Charlie's file via persisted .upload-roots.json AND delete works!
    vi.resetModules();
    const restarted = await import('../../src/daemon/file-transfer-handler.js');
    restarted.__setWindowsUploadRootResolverForTests(async () => bobUploads);
    await restarted.initFileTransfer();

    const dlCharlie: Array<Record<string, unknown>> = [];
    await restarted.handleFileDownload({
      type: FILE_TRANSFER_MSG.DOWNLOAD,
      downloadId: 'dl-charlie-restart',
      attachmentId: workerFilename,
    }, { send: (msg) => dlCharlie.push(msg as Record<string, unknown>) });
    const dlDone = dlCharlie.find((m) => m.type === FILE_TRANSFER_MSG.DOWNLOAD_DONE) as { content?: string } | undefined;
    expect(dlCharlie).toContainEqual(expect.objectContaining({ type: FILE_TRANSFER_MSG.DOWNLOAD_DONE }));
    expect(Buffer.from(String(dlDone?.content ?? ''), 'base64').toString('utf8')).toBe('from-isolated-worker');

    const delCharlie: Array<Record<string, unknown>> = [];
    await restarted.handleFileDelete({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'del-charlie',
      attachmentId: workerFilename,
    }, { send: (msg) => delCharlie.push(msg as Record<string, unknown>) });
    expect(delCharlie.find((m) => m.type === FILE_TRANSFER_MSG.DELETE_DONE)).toBeTruthy();
    await expect(access(workerResolved)).rejects.toThrow();
  });

  it('keeps explicit destinationDirectory uploads strictly in service-private staging even when user root resolution throws', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-p0-3-'));
    cleanupDirs.push(root);
    const destDir = join(root, 'admin-only-dest');
    const userRootDir = join(root, 'ProgramData', 'imcodes-node-uploads', ALICE_SID);
    await mkdir(destDir, { recursive: true });
    await mkdir(userRootDir, { recursive: true });

    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    const failingUserResolver = vi.fn(async () => {
      throw new Error('windows_upload_root_unavailable');
    });
    transfer.__setWindowsUploadRootResolverForTests(failingUserResolver);

    const directContent = Buffer.from('direct-dest-bytes', 'utf8');
    const sentUpload: Array<Record<string, unknown>> = [];
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'dest-inline-1',
      filename: `${'d'.repeat(32)}.txt`,
      originalName: 'admin-doc.txt',
      mime: 'text/plain',
      size: directContent.length,
      content: directContent.toString('base64'),
      destinationDirectory: destDir,
    }, { send: (msg) => sentUpload.push(msg as Record<string, unknown>) });
    expect(sentUpload.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBeTruthy();
    expect((await readFile(join(destDir, 'admin-doc.txt'))).toString('utf8')).toBe('direct-dest-bytes');
    expect(failingUserResolver).not.toHaveBeenCalled();
    expect(await readdir(userRootDir)).toEqual([]);

    // Also verify handleFileUploadFetch with destinationDirectory bypasses user root resolver
    const fetchContent = Buffer.from('fetch-dest-bytes', 'utf8');
    const server = createServer((req, res) => {
      if (req.url === '/dest.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(fetchContent.length) });
        res.end(fetchContent);
        return;
      }
      res.writeHead(404).end();
    });
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const sentFetch: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'dest-fetch-1',
      filename: `${'e'.repeat(32)}.txt`,
      originalName: 'admin-fetch.txt',
      mime: 'text/plain',
      size: fetchContent.length,
      downloadUrl: `http://127.0.0.1:${port}/dest.txt`,
      destinationDirectory: destDir,
    }, { send: (msg) => sentFetch.push(msg as Record<string, unknown>) });
    expect(sentFetch.find((m) => m.type === FILE_TRANSFER_MSG.UPLOAD_DONE)).toBeTruthy();
    expect((await readFile(join(destDir, 'admin-fetch.txt'))).toString('utf8')).toBe('fetch-dest-bytes');
    expect(failingUserResolver).not.toHaveBeenCalled();
    expect(await readdir(userRootDir)).toEqual([]);

    // And ensureUploadDirectory({ destinationDirectory }) keeps direct-file-transfer-worker isolated in service-private root
    const ensured = await transfer.ensureUploadDirectory({ destinationDirectory: destDir });
    expect(ensured).toBe(join(process.env.IMCODES_HOME!, 'uploads'));
    expect(failingUserResolver).not.toHaveBeenCalled();
  });

  it('stages machine-direct uploads into pinned Windows user root with .part/.json kept in service-private dir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-direct-'));
    cleanupDirs.push(root);
    const aliceUploads = join(root, 'ProgramData', 'imcodes-node-uploads', ALICE_SID);
    const bobUploads = join(root, 'ProgramData', 'imcodes-node-uploads', BOB_SID);
    await mkdir(aliceUploads, { recursive: true });
    await mkdir(bobUploads, { recursive: true });

    const handler = await import('../../src/daemon/file-transfer-handler.js');
    const { receiveMachineDirectUpload }: { receiveMachineDirectUpload: typeof ReceiveMachineDirectUploadFn } =
      await import('../../src/daemon/machine-direct-transfer.js');
    let currentRoot = aliceUploads;
    handler.__setWindowsUploadRootResolverForTests(async () => currentRoot);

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
        // Switch active user to Bob MID-HANDSHAKE; Alice's upload must stay pinned to Alice!
        currentRoot = bobUploads;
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
    expect(await readdir(bobUploads)).toEqual([]);
    const serviceUploads = join(process.env.IMCODES_HOME!, 'uploads');
    const leaked = (await readdir(serviceUploads).catch(() => [])).filter((f) => f.includes(clientUploadId));
    expect(leaked).toEqual([]);
  });

  it('recovers valid Windows user-root commit-intents from service storage, rejects forged destinationDirectory intents, and TTL-cleans persisted historical roots on restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-intent-ttl-'));
    cleanupDirs.push(root);
    const uploadsPartition = join(root, 'ProgramData', 'imcodes-node-uploads');
    const aliceUploads = join(uploadsPartition, ALICE_SID);
    const bobUploads = join(uploadsPartition, BOB_SID);
    const adminDest = join(root, 'admin-dest');
    await mkdir(aliceUploads, { recursive: true });
    await mkdir(bobUploads, { recursive: true });
    await mkdir(adminDest, { recursive: true });

    const serviceUploads = join(process.env.IMCODES_HOME!, 'uploads');
    await mkdir(serviceUploads, { recursive: true });

    // Create an expired file in Alice's upload root and persist Alice's root via an upload,
    // plus stage a valid published file + commit-intent in serviceUploads (and a forged dest-dir intent).
    const handler = await import('../../src/daemon/file-transfer-handler.js');
    handler.__setWindowsUploadRootResolverForTests(async () => aliceUploads);
    await handler.ensureUploadDirectory();

    const expiredAliceFile = join(aliceUploads, `${'f'.repeat(32)}_stale.txt`);
    await writeFile(expiredAliceFile, 'stale-alice-bytes');
    const expiredDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(expiredAliceFile, expiredDate, expiredDate);

    const validName = `${'e'.repeat(32)}_recover.txt`;
    const validTarget = join(aliceUploads, validName);
    await writeFile(validTarget, 'recover-me');
    await writeFile(
      join(serviceUploads, `${validName}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`),
      JSON.stringify({
        clientUploadId: 'cid-recover-alice',
        filename: validName,
        originalName: 'recover.txt',
        mime: 'text/plain',
        resolved: validTarget,
        size: 10,
      }),
    );

    const forgedName = `${'d'.repeat(32)}_forged.txt`;
    const forgedTarget = join(aliceUploads, forgedName);
    await writeFile(forgedTarget, 'forged-dest');
    await writeFile(
      join(serviceUploads, `${forgedName}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`),
      JSON.stringify({
        clientUploadId: 'cid-forged-dest',
        filename: forgedName,
        originalName: 'forged.txt',
        resolved: forgedTarget,
        size: 11,
        destinationDirectory: adminDest,
      }),
    );

    // Simulate restart when active user has switched to Bob (resolver returns Bob, never Alice):
    vi.resetModules();
    const restartedHandler = await import('../../src/daemon/file-transfer-handler.js');
    restartedHandler.__setWindowsUploadRootResolverForTests(async () => bobUploads);
    await restartedHandler.initFileTransfer();

    // Expired file in persisted historical Alice root MUST be cleaned up on restart!
    await expect(access(expiredAliceFile)).rejects.toThrow();

    // Worker commit-intent recovery in serviceUploads replays valid Alice intent via host and drops forged destinationDirectory intent!
    const directWorker = await import('../../src/daemon/direct-file-transfer-worker.js');
    directWorker.__setDirectFileTransferWorkerHostForTests(async (method, args) => {
      if (method === 'lookupAttachmentByClientUploadId') {
        return restartedHandler.lookupAttachmentByClientUploadId(String(args[0] ?? ''));
      }
      if (method === 'finalizeDirectUploadedFile') {
        return await restartedHandler.finalizeDirectUploadedFile(args[0] as never);
      }
      throw new Error(`unexpected_host_method:${method}`);
    });
    expect(await directWorker.recoverInterruptedUploadCommits()).toBe(1);
    expect(restartedHandler.lookupAttachmentByClientUploadId('cid-recover-alice')).toMatchObject({
      daemonPath: validTarget,
      originalName: 'recover.txt',
    });
    expect(restartedHandler.lookupAttachmentByClientUploadId('cid-forged-dest')).toBeUndefined();
    await expect(access(join(adminDest, 'forged.txt'))).rejects.toThrow();
  });
});
