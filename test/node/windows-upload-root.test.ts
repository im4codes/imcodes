import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FS_RIGHTS,
  buildCredentialAclQueryScript,
  evaluateAclReport,
  parseAclJson,
  type AclReport,
} from '../../src/node/windows-security.js';
import {
  WINDOWS_ADMINISTRATORS_SID,
  WINDOWS_SYSTEM_SID,
  WINDOWS_USER_READ_EXECUTE,
  __setWindowsPublishedFileVerifierForTests,
  assertNoReparsePointsFromRoot,
  buildEffectiveFileAclQueryScript,
  ensureWindowsUserUploadDirSecured,
  ensureWindowsUserUploadRoot,
  evaluatePublishedFileAclReport,
  evaluateUploadDirAclReport,
  isIsolatedWindowsHomeOverride,
  isPathInsideUploadServiceRoot,
  isValidWindowsUserSid,
  publishWindowsCrossRootFile,
  resolveWindowsUserUploadPath,
  verifyWindowsUploadRootPath,
  windowsUploadPartitionAclCommands,
  windowsUserUploadDirAclCommands,
} from '../../src/node/windows-upload-root.js';
import {
  DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX,
  DIRECT_FILE_TRANSFER_DATA_MSG,
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_MSG,
  DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
  DIRECT_FILE_TRANSFER_TERMINAL_STATE,
} from '../../shared/direct-file-transfer.js';
import { FILE_TRANSFER_DELETE_ERROR, FILE_TRANSFER_MSG } from '../../shared/transport/file-transfer.js';
import { sanitizeUploadFilename } from '../../shared/upload-filename.js';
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
  __setWindowsPublishedFileVerifierForTests(null);
  vi.resetModules();
  const handler = await import('../../src/daemon/file-transfer-handler.js');
  handler.__setWindowsUploadRootResolverForTests(null);
  handler.__setWindowsUploadRootVerifierForTests(null);
  const { __setWindowsPublishedFileVerifierForTests: resetHook } = await import('../../src/node/windows-upload-root.js');
  resetHook(null);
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

    // Existing untrusted partition (attacker owner or leaky DACL) MUST be refused BEFORE touching child or writing ACLs!
    const untrustedMkdir = vi.fn(async () => {});
    const untrustedApplyParent = vi.fn();
    const untrustedApplyUser = vi.fn();
    await expect(ensureWindowsUserUploadDirSecured(ALICE_SID, {
      statImpl: async (p) => {
        if (p === 'C:\\' || p === 'C:\\ProgramData' || p === 'C:\\ProgramData\\imcodes-node-uploads') {
          return { isDirectory: () => true, isSymbolicLink: () => false };
        }
        return null;
      },
      hasReparsePoint: async () => false,
      mkdirImpl: untrustedMkdir,
      applyParentAcl: untrustedApplyParent,
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir, {
        owner: ALICE_SID,
      })),
      applyAcl: untrustedApplyUser,
      verifyFinalPath: async () => true,
    })).rejects.toThrow(/windows_upload_untrusted_existing_parent:/);
    expect(untrustedMkdir).not.toHaveBeenCalled();
    expect(untrustedApplyParent).not.toHaveBeenCalled();
    expect(untrustedApplyUser).not.toHaveBeenCalled();

    // Existing untrusted <userSid> dir owned by non-SYSTEM user MUST be refused BEFORE applyAcl!
    await expect(ensureWindowsUserUploadDirSecured(ALICE_SID, {
      statImpl: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      hasReparsePoint: async () => false,
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir)),
      verifyUserOwner: async () => ALICE_SID,
      applyAcl: untrustedApplyUser,
      verifyFinalPath: async () => true,
    })).rejects.toThrow(`windows_upload_untrusted_existing_user_dir:${ALICE_SID}`);
    expect(untrustedApplyUser).not.toHaveBeenCalled();

    // Creation race: statImpl initially sees partition missing -> mkdir throws EEXIST (untrusted existing dir) ->
    // MUST route back into verifyUntakenExistingPartition and reject BEFORE applyParentAcl, child mkdir, or applyAcl!
    let racedPartitionCreated = false;
    const raceMkdirPaths: string[] = [];
    const raceApplyParent = vi.fn();
    const raceApplyUser = vi.fn();
    await expect(ensureWindowsUserUploadDirSecured(ALICE_SID, {
      statImpl: async (p) => {
        if (p === 'C:\\' || p === 'C:\\ProgramData') return { isDirectory: () => true, isSymbolicLink: () => false };
        if (p === 'C:\\ProgramData\\imcodes-node-uploads' && racedPartitionCreated) {
          return { isDirectory: () => true, isSymbolicLink: () => false };
        }
        return null;
      },
      hasReparsePoint: async () => false,
      mkdirImpl: async (p) => {
        raceMkdirPaths.push(p);
        racedPartitionCreated = true;
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      },
      applyParentAcl: raceApplyParent,
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir, { owner: ALICE_SID })),
      applyAcl: raceApplyUser,
      verifyFinalPath: async () => true,
    })).rejects.toThrow(/windows_upload_untrusted_existing_parent:/);
    expect(raceMkdirPaths).toEqual(['C:\\ProgramData\\imcodes-node-uploads']);
    expect(raceApplyParent).not.toHaveBeenCalled();
    expect(raceApplyUser).not.toHaveBeenCalled();

    // Child directory EEXIST race with untrusted owner MUST fail BEFORE applyAcl!
    let racedUserCreated = false;
    await expect(ensureWindowsUserUploadDirSecured(ALICE_SID, {
      statImpl: async (p) => {
        if (p === 'C:\\' || p === 'C:\\ProgramData' || p === 'C:\\ProgramData\\imcodes-node-uploads') {
          return { isDirectory: () => true, isSymbolicLink: () => false };
        }
        if (p === expected && racedUserCreated) {
          return { isDirectory: () => true, isSymbolicLink: () => false };
        }
        return null;
      },
      hasReparsePoint: async () => false,
      verifyParentAcl: async (dir) => evaluateAclReport(makePartitionAclReport(dir)),
      mkdirImpl: async () => {
        racedUserCreated = true;
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      },
      verifyUserOwner: async () => ALICE_SID,
      applyAcl: raceApplyUser,
      verifyFinalPath: async () => true,
    })).rejects.toThrow(`windows_upload_untrusted_existing_user_dir:${ALICE_SID}`);
    expect(raceApplyUser).not.toHaveBeenCalled();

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
    let markAliceRequestArrived!: () => void;
    const aliceRequestArrived = new Promise<void>((resolve) => { markAliceRequestArrived = resolve; });
    const payloadA = Buffer.from('from-alice-concurrent');
    const payloadB = Buffer.from('from-bob-concurrent');

    const server = createServer((req, res) => {
      if (req.url === '/alice-slow') {
        markAliceRequestArrived();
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

    // Deterministically wait until /alice-slow is received (proving ensureUploadDirectory has already pinned aliceUploads) before switching user to Bob!
    await aliceRequestArrived;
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

  it('enforces inherited/protected user RX ACL across cross-root publish (machine-direct & direct worker), rejecting private-only ACLs', async () => {
    const validFileAcl: AclReport = {
      path: resolveWindowsUserUploadPath(ALICE_SID) + '\\upl\\file.txt',
      owner: WINDOWS_SYSTEM_SID,
      protectedDacl: false,
      principals: [
        { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
        { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
        { sid: ALICE_SID, isAllow: true, inherited: true, rights: WINDOWS_USER_READ_EXECUTE },
      ],
      raw: '{}',
    };
    expect(evaluatePublishedFileAclReport(validFileAcl, ALICE_SID).ok).toBe(true);
    // Reject file missing user RX (simulating same-volume MoveFile preserving source SYSTEM-only ACL)
    expect(evaluatePublishedFileAclReport({
      ...validFileAcl,
      principals: validFileAcl.principals.filter((p) => p.sid !== ALICE_SID),
    }, ALICE_SID).reason).toBe(`missing_read_execute:${ALICE_SID}`);
    // Reject excessive write access or user owner
    expect(evaluatePublishedFileAclReport({
      ...validFileAcl,
      principals: [
        { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
        { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
        { sid: ALICE_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
      ],
    }, ALICE_SID).reason).toMatch(/^excessive_user_rights:/);

    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-cross-publish-'));
    cleanupDirs.push(root);
    const aliceUploads = join(root, 'ProgramData', 'imcodes-node-uploads', ALICE_SID);
    const serviceDir = join(process.env.IMCODES_HOME!, 'uploads');
    await mkdir(aliceUploads, { recursive: true });
    await mkdir(serviceDir, { recursive: true });

    const stagedSrc = join(serviceDir, 'private.part');
    const publishedDest = join(aliceUploads, '1'.repeat(32), 'hello.txt');
    await writeFile(stagedSrc, 'hello-world-rx');

    // If destination file lacks user RX, publishWindowsCrossRootFile fails closed WITHOUT deleting stagedSrc!
    await expect(publishWindowsCrossRootFile(stagedSrc, publishedDest, {
      verifyFileAcl: (_p, sid) => evaluatePublishedFileAclReport({
        ...validFileAcl,
        principals: validFileAcl.principals.filter((p) => p.sid !== sid),
      }, sid),
    })).rejects.toThrow(/windows_upload_file_acl_insecure/);
    expect((await readFile(stagedSrc, 'utf8'))).toBe('hello-world-rx');
    await expect(access(publishedDest)).rejects.toThrow();

    // When exclusive sibling file inherits user RX, publish succeeds and removes stagedSrc
    const appliedTo: string[] = [];
    await publishWindowsCrossRootFile(stagedSrc, publishedDest, {
      applyFileAcl: (p) => { appliedTo.push(p); },
      verifyFileAcl: (_p, sid) => evaluatePublishedFileAclReport(validFileAcl, sid),
    });
    expect(appliedTo).toHaveLength(1);
    expect(appliedTo[0]!.startsWith(join(aliceUploads, '1'.repeat(32)))).toBe(true);
    expect(await readFile(publishedDest, 'utf8')).toBe('hello-world-rx');
    await expect(access(stagedSrc)).rejects.toThrow();

    // Also verify machine-direct-transfer rejects when published file verifier rejects missing RX!
    vi.resetModules();
    const { __setWindowsPublishedFileVerifierForTests: setHook } = await import('../../src/node/windows-upload-root.js');
    setHook((_p, sid) => evaluatePublishedFileAclReport({
      ...validFileAcl,
      principals: validFileAcl.principals.filter((p) => p.sid !== sid),
    }, sid));
    const handler = await import('../../src/daemon/file-transfer-handler.js');
    handler.__setWindowsUploadRootResolverForTests(async () => aliceUploads);
    const { receiveMachineDirectUpload }: { receiveMachineDirectUpload: typeof ReceiveMachineDirectUploadFn } =
      await import('../../src/daemon/machine-direct-transfer.js');

    const payload = randomBytes(256);
    const request: Omit<MachineDirectUploadRequest, 'candidates'> = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: randomBytes(16).toString('base64url'),
      clientUploadId: randomBytes(16).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      originalName: 'denied-rx.bin',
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
          proof: createMachineDirectProof(request.capability, 'source', request.requestId, targetHello.nonce, sourceNonce, 0),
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

    const deniedRes = await receiveMachineDirectUpload({
      ...request,
      candidates: [{ host: privateIpv4Host(), port }],
    });
    expect(deniedRes.type).toBe(MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR);
    setHook(null);
  });

  it('handles production createDirectUploadFilename nested layout, duplicate original names, restart resume, commit-intent recovery, and historical TTL cleanup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-prod-worker-'));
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

    // Prepare FakeDataChannel & FakePeerConnection for real direct-file-transfer-worker restart + resume
    class FakeChannel {
      private msgCb: ((m: string | Buffer | ArrayBuffer) => void) | null = null;
      private closeCb: (() => void) | null = null;
      sent: Array<string | Uint8Array> = [];
      constructor(private readonly label: string) {}
      getLabel = () => this.label;
      isOpen = () => true;
      close = () => { this.closeCb?.(); };
      bufferedAmount = () => 0;
      setBufferedAmountLowThreshold = () => {};
      onMessage = (cb: (m: string | Buffer | ArrayBuffer) => void) => { this.msgCb = cb; };
      onClosed = (cb: () => void) => { this.closeCb = cb; };
      onError = () => {};
      onBufferedAmountLow = () => {};
      sendMessage = (m: string) => { this.sent.push(m); return true; };
      sendMessageBinary = (m: Uint8Array) => { this.sent.push(m); return true; };
      emit(m: string | Buffer | ArrayBuffer) { this.msgCb?.(m); }
    }
    let latestPeer: FakePeer | null = null;
    class FakePeer {
      private dcCb: ((ch: FakeChannel) => void) | null = null;
      private descCb: ((sdp: string, type: string) => void) | null = null;
      private stateCb: ((s: string) => void) | null = null;
      constructor() { latestPeer = this; }
      close = () => {};
      setRemoteDescription = (_sdp: string, type: string) => {
        if (type === 'offer') this.descCb?.('ans', 'answer');
      };
      addRemoteCandidate = () => {};
      rtt = () => 1;
      maxMessageSize = () => 262_144;
      getSelectedCandidatePair = () => ({ local: { address: '127.0.0.1', port: 1, type: 'host', transportType: 'udp' }, remote: { address: '127.0.0.1', port: 2, type: 'host', transportType: 'udp' } });
      onDataChannel = (cb: (ch: FakeChannel) => void) => { this.dcCb = cb; };
      onLocalDescription = (cb: (sdp: string, type: string) => void) => { this.descCb = cb; };
      onLocalCandidate = () => {};
      onStateChange = (cb: (s: string) => void) => { this.stateCb = cb; };
      emitChannel(ch: FakeChannel) { this.dcCb?.(ch); }
    }

    const loadDirectWorker = async (activeRoot: () => Promise<string | null>) => {
      vi.resetModules();
      vi.doMock('node-datachannel', () => ({ PeerConnection: FakePeer, initLogger: vi.fn(), cleanup: vi.fn() }));
      const handler = await import('../../src/daemon/file-transfer-handler.js');
      handler.__setWindowsUploadRootResolverForTests(activeRoot);
      const { __setWindowsPublishedFileVerifierForTests: setVerifier } = await import('../../src/node/windows-upload-root.js');
      setVerifier((_p, sid) => ({
        ok: sid === ALICE_SID,
        reason: sid === ALICE_SID ? 'ok' : `missing_read_execute:${sid}`,
      }));
      const worker = await import('../../src/daemon/direct-file-transfer-worker.js');
      worker.__setDirectFileTransferWorkerHostForTests(async (method, args) => {
        if (method === 'tryClaimClientUpload') return 'claim-token';
        if (method === 'releaseClientUploadClaim') return null;
        if (method === 'touchClientUploadClaim') return null;
        if (method === 'lookupAttachmentByClientUploadId') {
          return handler.lookupAttachmentByClientUploadId(String(args[0] ?? '')) ?? null;
        }
        if (method === 'finalizeDirectUploadedFile') {
          return await handler.finalizeDirectUploadedFile(args[0] as never);
        }
        throw new Error(`unexpected_host_method:${method}`);
      });
      expect(await worker.initializeDirectFileTransfer()).toBe(true);
      await handler.initFileTransfer();
      return { handler, worker };
    };

    const payload1 = Buffer.from('hello-part-1-and-part-2-payload', 'utf8');
    const splitAt = 13;
    const sha1 = createHash('sha256').update(payload1).digest('hex');

    const serverId = 'daemon-win-0001';
    const browserTabId = 'browser-tab-0001';
    const leaseId = 'lease-win-0001';

    // Attempt 1: partially upload `hello.txt` via real worker (uses production 32-hex ID nested finalPath), then drop!
    const boot1 = await loadDirectWorker(async () => aliceUploads);
    const controlSent1: Array<Record<string, unknown>> = [];
    const sender1 = { send: (m: unknown) => controlSent1.push(m as Record<string, unknown>) };
    await boot1.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-lease-0001', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, expiresAt: Date.now() + 60_000, iceServers: [],
    }, sender1);
    await boot1.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-lease-0001', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, sdp: 'browser-offer-1',
    }, sender1);
    const prepOk = await boot1.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-upload-0001', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, attemptId: 'attempt-win-0001', attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: 'op-dup-hello-0001',
      clientUploadId: 'op-dup-hello-0001', filename: 'hello.txt', size: payload1.length, sha256: sha1,
      authority: 'A'.repeat(43), authorityExpiresAt: Date.now() + 60_000,
      channelLabel: 'imcodes-file-upload-0001', iceServers: [],
    }, sender1);
    expect(prepOk).toBe(true);
    const ch1 = new FakeChannel('imcodes-file-upload-0001');
    latestPeer!.emitChannel(ch1);
    ch1.emit(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.START,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId, browserTabId, leaseId, leaseGeneration: 1, daemonGeneration: 1,
      requestId: 'req-upload-0001', attemptId: 'attempt-win-0001', attempt: 1, direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: 'op-dup-hello-0001', authority: 'A'.repeat(43),
    }));
    await vi.waitFor(() => expect(ch1.sent).toContainEqual(expect.stringContaining(DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED)));
    ch1.emit(payload1.subarray(0, splitAt));
    await vi.waitFor(() => expect(ch1.sent.some((m) => typeof m === 'string' && m.includes(`"committedBytes":${splitAt}`))).toBe(true));
    ch1.close();

    // `.part` and `.resume.json` MUST reside strictly inside serviceUploads, NEVER inside aliceUploads!
    expect((await readdir(serviceUploads)).filter((f) => f.endsWith('.part'))).toHaveLength(1);
    expect((await readdir(serviceUploads)).filter((f) => f.endsWith('.resume.json'))).toHaveLength(1);

    // Simulated process restart while active user is still Alice (or switched — resume keeps pinned Alice path!):
    // Resume MUST rehydrate nested `<aliceUploads>/<32hex>/hello.txt` from serviceUploads/*.resume.json!
    const boot2 = await loadDirectWorker(async () => aliceUploads);
    const controlSent2: Array<Record<string, unknown>> = [];
    const sender2 = { send: (m: unknown) => controlSent2.push(m as Record<string, unknown>) };
    await boot2.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-lease-0002', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, expiresAt: Date.now() + 60_000, iceServers: [],
    }, sender2);
    await boot2.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-lease-0002', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, sdp: 'browser-offer-2',
    }, sender2);
    await boot2.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-up-1-resume', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, attemptId: 'attempt-win-0002', attempt: 2,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: 'op-dup-hello-0001',
      clientUploadId: 'op-dup-hello-0001', filename: 'hello.txt', size: payload1.length, sha256: sha1,
      authority: 'B'.repeat(43), authorityExpiresAt: Date.now() + 60_000,
      channelLabel: 'imcodes-file-upload-0002', iceServers: [],
    }, sender2);
    const ch1r = new FakeChannel('imcodes-file-upload-0002');
    latestPeer!.emitChannel(ch1r);
    ch1r.emit(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.START,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId, browserTabId, leaseId, leaseGeneration: 1, daemonGeneration: 1,
      requestId: 'req-up-1-resume', attemptId: 'attempt-win-0002', attempt: 2, direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: 'op-dup-hello-0001', authority: 'B'.repeat(43), resumeOffset: splitAt,
    }));
    await vi.waitFor(() => expect(ch1r.sent).toContainEqual(expect.stringContaining(DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED)));
    ch1r.emit(payload1.subarray(splitAt));
    await vi.waitFor(() => expect(ch1r.sent.some((m) => typeof m === 'string' && m.includes(`"committedBytes":${payload1.length}`))).toBe(true));
    ch1r.emit(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId, browserTabId, leaseId, leaseGeneration: 1, daemonGeneration: 1,
      requestId: 'req-up-1-resume', attemptId: 'attempt-win-0002', attempt: 2, direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: 'op-dup-hello-0001', totalBytes: payload1.length, sha256: sha1,
    }));
    await vi.waitFor(() => expect(controlSent2).toContainEqual(expect.objectContaining({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
    })));
    const committed1 = boot2.handler.lookupAttachmentByClientUploadId('op-dup-hello-0001')!;
    expect(committed1.daemonPath.startsWith(aliceUploads)).toBe(true);
    expect(committed1.originalName).toBe('hello.txt');
    expect(await readFile(committed1.daemonPath, 'utf8')).toBe(payload1.toString('utf8'));

    // Negative cross-root ACL check on direct-file-transfer-worker finishUpload:
    // if user RX is missing, publish rejects fail-closed (no COMMITTED terminal state, no attachment registered)
    const { __setWindowsPublishedFileVerifierForTests: setBoot2Verifier } = await import('../../src/node/windows-upload-root.js');
    setBoot2Verifier((_p, sid) => ({ ok: false, reason: `missing_read_execute:${sid}` }));
    const controlSentNeg: Array<Record<string, unknown>> = [];
    const senderNeg = { send: (m: unknown) => controlSentNeg.push(m as Record<string, unknown>) };
    await boot2.worker.handleDirectFileTransferCommand({
      type: DIRECT_FILE_TRANSFER_MSG.PREPARE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: 'req-upload-neg-0001', serverId, browserTabId, leaseId,
      leaseGeneration: 1, daemonGeneration: 1, attemptId: 'attempt-neg-0001', attempt: 1,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, operationId: 'op-neg-rx-0001',
      clientUploadId: 'op-neg-rx-0001', filename: 'hello.txt', size: payload1.length, sha256: sha1,
      authority: 'C'.repeat(43), authorityExpiresAt: Date.now() + 60_000,
      channelLabel: 'imcodes-file-upload-0003', iceServers: [],
    }, senderNeg);
    const chNeg = new FakeChannel('imcodes-file-upload-0003');
    latestPeer!.emitChannel(chNeg);
    chNeg.emit(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.START,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId, browserTabId, leaseId, leaseGeneration: 1, daemonGeneration: 1,
      requestId: 'req-upload-neg-0001', attemptId: 'attempt-neg-0001', attempt: 1, direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: 'op-neg-rx-0001', authority: 'C'.repeat(43),
    }));
    await vi.waitFor(() => expect(chNeg.sent).toContainEqual(expect.stringContaining(DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED)));
    chNeg.emit(payload1);
    await vi.waitFor(() => expect(chNeg.sent.some((m) => typeof m === 'string' && m.includes(`"committedBytes":${payload1.length}`))).toBe(true));
    chNeg.emit(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId, browserTabId, leaseId, leaseGeneration: 1, daemonGeneration: 1,
      requestId: 'req-upload-neg-0001', attemptId: 'attempt-neg-0001', attempt: 1, direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      operationId: 'op-neg-rx-0001', totalBytes: payload1.length, sha256: sha1,
    }));
    await vi.waitFor(() => expect(controlSentNeg).toContainEqual(expect.objectContaining({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
    })));
    expect(boot2.handler.lookupAttachmentByClientUploadId('op-neg-rx-0001')).toBeUndefined();
    setBoot2Verifier((_p, sid) => ({ ok: sid === ALICE_SID, reason: sid === ALICE_SID ? 'ok' : `missing_read_execute:${sid}` }));

    // Also test duplicate `hello.txt` commit-intents keyed by distinct 32-hex IDs + interrupted nested commit recovery + forged destinationDirectory rejection!
    const expiredAliceFile = join(aliceUploads, boot2.handler.createDirectUploadFilename('stale.txt'));
    await mkdir(expiredAliceFile, { recursive: true });
    await writeFile(join(expiredAliceFile, 'stale.txt'), 'stale-alice-bytes');
    const expiredDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(expiredAliceFile, expiredDate, expiredDate);

    const dupIdA = boot2.handler.createDirectUploadFilename('hello.txt');
    const dupIdB = boot2.handler.createDirectUploadFilename('hello.txt');
    expect(dupIdA).not.toBe(dupIdB);
    const dupTargetA = join(aliceUploads, dupIdA, 'hello.txt');
    const dupTargetB = join(aliceUploads, dupIdB, 'hello.txt');
    await mkdir(join(aliceUploads, dupIdA), { recursive: true });
    await mkdir(join(aliceUploads, dupIdB), { recursive: true });
    await writeFile(dupTargetA, 'dup-hello-A');
    await writeFile(dupTargetB, 'dup-hello-B');
    await writeFile(
      join(serviceUploads, `${dupIdA}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`),
      JSON.stringify({
        clientUploadId: 'cid-dup-hello-a',
        filename: dupIdA,
        originalName: 'hello.txt',
        mime: 'text/plain',
        resolved: dupTargetA,
        size: 11,
      }),
    );
    await writeFile(
      join(serviceUploads, `${dupIdB}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`),
      JSON.stringify({
        clientUploadId: 'cid-dup-hello-b',
        filename: dupIdB,
        originalName: 'hello.txt',
        mime: 'text/plain',
        resolved: dupTargetB,
        size: 11,
      }),
    );

    const forgedId = boot2.handler.createDirectUploadFilename('forged.txt');
    const forgedTarget = join(aliceUploads, forgedId, 'forged.txt');
    await mkdir(join(aliceUploads, forgedId), { recursive: true });
    await writeFile(forgedTarget, 'forged-dest');
    await writeFile(
      join(serviceUploads, `${forgedId}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`),
      JSON.stringify({
        clientUploadId: 'cid-forged-dest',
        filename: forgedId,
        originalName: 'forged.txt',
        resolved: forgedTarget,
        size: 11,
        destinationDirectory: adminDest,
      }),
    );

    // Restart with Bob active (never Alice): TTL cleanup removes expired Alice subdir, AND commit recovery replays BOTH duplicate `hello.txt` uploads without collision while dropping forged intent!
    const boot3 = await loadDirectWorker(async () => bobUploads);
    await expect(access(expiredAliceFile)).rejects.toThrow();

    boot3.worker.__setDirectFileTransferWorkerHostForTests(async (method, args) => {
      if (method === 'lookupAttachmentByClientUploadId') {
        return boot3.handler.lookupAttachmentByClientUploadId(String(args[0] ?? ''));
      }
      if (method === 'finalizeDirectUploadedFile') {
        return await boot3.handler.finalizeDirectUploadedFile(args[0] as never);
      }
      throw new Error(`unexpected_host_method:${method}`);
    });
    expect(await boot3.worker.recoverInterruptedUploadCommits()).toBe(2);
    expect(boot3.handler.lookupAttachmentByClientUploadId('cid-dup-hello-a')).toMatchObject({
      daemonPath: dupTargetA,
      originalName: 'hello.txt',
    });
    expect(boot3.handler.lookupAttachmentByClientUploadId('cid-dup-hello-b')).toMatchObject({
      daemonPath: dupTargetB,
      originalName: 'hello.txt',
    });
    expect(boot3.handler.lookupAttachmentByClientUploadId('cid-forged-dest')).toBeUndefined();
    await expect(access(join(adminDest, 'forged.txt'))).rejects.toThrow();
    vi.doUnmock('node-datachannel');
  });

  it('reads inherited ACEs for regular/relay uploads without weakening credential checks, keeps same-root nested renames atomic, and supports 240-byte filenames', async () => {
    // Credential ACL query MUST keep ($true, $false) while effective file ACL query uses ($true, $true)
    expect(buildCredentialAclQueryScript('C:\\ProgramData\\imcodes-node')).toContain('GetAccessRules($true, $false,');
    expect(buildEffectiveFileAclQueryScript()).toContain('$p = $env:IMCODES_WIN_TARGET_PATH');
    expect(buildEffectiveFileAclQueryScript()).toContain('GetAccessRules($true, $true,');

    // Special characters ($$, $&, single quotes, Unicode) MUST round-trip verbatim without String.replace collapse
    for (const rawName of ['budget$$.txt', 'price$&item.txt', "o'reilly's.txt", "预算$$$&'清单.txt"]) {
      const sanitized = sanitizeUploadFilename(rawName);
      expect(sanitized).toBe(rawName);
      const targetPath = `C:\\ProgramData\\imcodes-node-uploads\\${ALICE_SID}\\11111111111111111111111111111111\\${sanitized}`;
      const script = buildEffectiveFileAclQueryScript(targetPath);
      expect(script).toContain('GetAccessRules($true, $true,');
      const match = /FromBase64String\('([^']+)'\)/.exec(script);
      expect(match).toBeTruthy();
      expect(Buffer.from(match![1]!, 'base64').toString('utf8')).toBe(targetPath);
    }

    // Parse inherited-only ACEs as produced by NTFS inheritance on writeFile / createWriteStream uploads
    const inheritedOnlyReport = parseAclJson(JSON.stringify({
      path: 'C:\\ProgramData\\imcodes-node-uploads\\S-1-5-21-1000-2000-3000-1001\\upl\\note.txt',
      owner: WINDOWS_SYSTEM_SID,
      protectedDacl: false,
      principals: [
        { sid: WINDOWS_SYSTEM_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
        { sid: WINDOWS_ADMINISTRATORS_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.FullControl },
        { sid: ALICE_SID, isAllow: true, inherited: true, rights: WINDOWS_USER_READ_EXECUTE },
      ],
    }));
    expect(evaluatePublishedFileAclReport(inheritedOnlyReport, ALICE_SID).ok).toBe(true);
    expect(evaluatePublishedFileAclReport({
      ...inheritedOnlyReport,
      principals: [
        ...inheritedOnlyReport.principals,
        { sid: BOB_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.ReadData },
      ],
    }, ALICE_SID).reason).toMatch(/^unauthorized_allow:/);

    const root = await mkdtemp(join(tmpdir(), 'imcodes-win-r3-p0-'));
    cleanupDirs.push(root);
    const aliceUploads = join(root, 'ProgramData', 'imcodes-node-uploads', ALICE_SID);
    const serviceUploads = join(process.env.IMCODES_HOME!, 'uploads');
    await mkdir(aliceUploads, { recursive: true });
    await mkdir(serviceUploads, { recursive: true });

    // Exercise BOTH handleFileUpload and handleFileUploadFetch with inherited-only ACL verifier
    const payload = Buffer.from('inherited-ace-ok', 'utf8');
    const server = createServer((req, res) => {
      if (req.url === '/inherited.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(payload.length) });
        res.end(payload);
        return;
      }
      res.writeHead(404).end();
    });
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    vi.resetModules();
    const { __setWindowsPublishedFileVerifierForTests: setHook1 } = await import('../../src/node/windows-upload-root.js');
    setHook1((_p, sid) => evaluatePublishedFileAclReport({ ...inheritedOnlyReport, path: _p }, sid));
    const transfer = await import('../../src/daemon/file-transfer-handler.js');
    transfer.__setWindowsUploadRootResolverForTests(async () => aliceUploads);

    const inlineDone: Array<Record<string, unknown>> = [];
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'r3-inline-inherited',
      filename: `${'1'.repeat(32)}.txt`,
      originalName: 'inline-inherited.txt',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
    }, { send: (m) => inlineDone.push(m as Record<string, unknown>) });
    expect(inlineDone).toContainEqual(expect.objectContaining({ type: FILE_TRANSFER_MSG.UPLOAD_DONE }));

    const relayDone: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'r3-relay-inherited',
      filename: `${'2'.repeat(32)}.txt`,
      originalName: 'relay-inherited.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/inherited.txt`,
    }, { send: (m) => relayDone.push(m as Record<string, unknown>) });
    expect(relayDone).toContainEqual(expect.objectContaining({ type: FILE_TRANSFER_MSG.UPLOAD_DONE }));

    // Extra inherited principal MUST cause both paths to fail closed with UPLOAD_ERROR
    setHook1((_p, sid) => evaluatePublishedFileAclReport({
      ...inheritedOnlyReport,
      principals: [
        ...inheritedOnlyReport.principals,
        { sid: BOB_SID, isAllow: true, inherited: true, rights: FS_RIGHTS.ReadData },
      ],
    }, sid));
    const inlineDenied: Array<Record<string, unknown>> = [];
    await transfer.handleFileUpload({
      type: FILE_TRANSFER_MSG.UPLOAD,
      uploadId: 'r3-inline-denied',
      filename: `${'3'.repeat(32)}.txt`,
      originalName: 'denied.txt',
      mime: 'text/plain',
      size: payload.length,
      content: payload.toString('base64'),
    }, { send: (m) => inlineDenied.push(m as Record<string, unknown>) });
    expect(inlineDenied).toContainEqual(expect.objectContaining({ type: FILE_TRANSFER_MSG.UPLOAD_ERROR }));

    const relayDenied: Array<Record<string, unknown>> = [];
    await transfer.handleFileUploadFetch({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'r3-relay-denied',
      filename: `${'4'.repeat(32)}.txt`,
      originalName: 'denied-relay.txt',
      mime: 'text/plain',
      size: payload.length,
      downloadUrl: `http://127.0.0.1:${port}/inherited.txt`,
    }, { send: (m) => relayDenied.push(m as Record<string, unknown>) });
    expect(relayDenied).toContainEqual(expect.objectContaining({ type: FILE_TRANSFER_MSG.UPLOAD_ERROR }));
    setHook1(null);

    // P0 #3: isPathInsideUploadServiceRoot classifies nested service-root paths as same-root,
    // and publishWindowsCrossRootFile uses a short 37-byte sibling temp for 240-byte filenames!
    const longName = `${'x'.repeat(236)}.txt`;
    expect(isPathInsideUploadServiceRoot(join(serviceUploads, 'a'.repeat(32), longName), serviceUploads)).toBe(true);
    expect(isPathInsideUploadServiceRoot(join(aliceUploads, 'a'.repeat(32), longName), serviceUploads)).toBe(false);

    const longSrc = join(serviceUploads, 'long-src.part');
    const longCrossDest = join(aliceUploads, 'a'.repeat(32), longName);
    await writeFile(longSrc, 'long-filename-cross-root');
    const tempBasenames: string[] = [];
    await publishWindowsCrossRootFile(longSrc, longCrossDest, {
      applyFileAcl: (tempPath) => {
        tempBasenames.push(win32.basename(tempPath.replaceAll('/', '\\')));
      },
      verifyFileAcl: (_p, sid) => evaluatePublishedFileAclReport(inheritedOnlyReport, sid),
    });
    expect(tempBasenames).toHaveLength(1);
    expect(tempBasenames[0]!.length).toBeLessThan(48);
    expect(await readFile(longCrossDest, 'utf8')).toBe('long-filename-cross-root');

    // Same-root nested machine-direct upload (fallback null resolver) MUST stay on atomic rename without touching cross-root file verifier
    vi.resetModules();
    const { __setWindowsPublishedFileVerifierForTests: setSameRootGuard } = await import('../../src/node/windows-upload-root.js');
    setSameRootGuard(() => ({ ok: false, reason: 'must_not_run_cross_root_on_same_root' }));
    const sameHandler = await import('../../src/daemon/file-transfer-handler.js');
    sameHandler.__setWindowsUploadRootResolverForTests(async () => null);
    const { receiveMachineDirectUpload }: { receiveMachineDirectUpload: typeof ReceiveMachineDirectUploadFn } =
      await import('../../src/daemon/machine-direct-transfer.js');

    const tcpPayload = randomBytes(128);
    const tcpReq: Omit<MachineDirectUploadRequest, 'candidates'> = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: randomBytes(16).toString('base64url'),
      clientUploadId: randomBytes(16).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      originalName: longName,
      size: tcpPayload.length,
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    };
    const tcpServer = createNetServer((socket: Socket) => {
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
          requestId: tcpReq.requestId,
          nonce: sourceNonce,
          proof: createMachineDirectProof(tcpReq.capability, 'source', tcpReq.requestId, targetHello.nonce, sourceNonce, 0),
        })}\n`);
        const key = deriveMachineDirectTransferKey(tcpReq.capability, targetHello.nonce, sourceNonce, tcpReq.requestId);
        socket.write(encryptMachineDirectFrame(key, tcpReq.requestId, 0n, Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), tcpPayload])));
        const finish = Buffer.alloc(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.FINISH_FRAME_PLAINTEXT_BYTES);
        finish[0] = MACHINE_DIRECT_FRAME_TYPE.FINISH;
        finish.writeBigUInt64BE(BigInt(tcpPayload.length), 1);
        socket.write(encryptMachineDirectFrame(key, tcpReq.requestId, 1n, finish));
      })();
    });
    netServers.push(tcpServer);
    await new Promise<void>((resolve) => tcpServer.listen({ host: '0.0.0.0', port: 0 }, resolve));
    const tcpPort = (tcpServer.address() as { port: number }).port;

    const sameRootRes = await receiveMachineDirectUpload({
      ...tcpReq,
      candidates: [{ host: privateIpv4Host(), port: tcpPort }],
    });
    expect(sameRootRes.type).toBe(MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE);
    const sameDone = sameRootRes as { attachment: { daemonPath: string } };
    expect(isPathInsideUploadServiceRoot(sameDone.attachment.daemonPath, serviceUploads)).toBe(true);
    expect(await readFile(sameDone.attachment.daemonPath)).toEqual(tcpPayload);
    setSameRootGuard(null);
  });
});
