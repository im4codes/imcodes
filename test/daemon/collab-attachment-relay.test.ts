import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractTaggedAttachmentReferences,
  hasPotentialLocalAttachmentRefs,
  relayCollabSendAttachments,
  relayMessageAttachmentsToServer,
  resolveCollabTargetServerId,
} from '../../src/daemon/collab-attachment-relay.js';
import { MachineControlPlaneError } from '../../src/daemon/machine-exec-client.js';
import { extractMarkdownLocalFileDestinations } from '../../shared/chat-local-path.js';
import { COLLAB_ATTACHMENT_RELAY_LIMITS, scanTaggedAttachmentReferences } from '../../shared/cross-server-collab.js';

describe('collab-attachment-relay', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    vi.restoreAllMocks();
  });

  it('detects potential local attachment references accurately', () => {
    expect(hasPotentialLocalAttachmentRefs('plain message')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('see #1:(https://example.com/a.png)')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('see #1:(relative/path.png)')).toBe(false);
    expect(hasPotentialLocalAttachmentRefs('see #1:(/tmp/shot.png)')).toBe(true);
    expect(hasPotentialLocalAttachmentRefs('see #2:(~/uploads/shot.png)')).toBe(true);
    expect(hasPotentialLocalAttachmentRefs('plain', ['/tmp/a.png'])).toBe(true);
    expect(hasPotentialLocalAttachmentRefs('plain', ['   '])).toBe(false);
    expect(extractTaggedAttachmentReferences('a #1:(/tmp/one.png) b #3:(/tmp/two.png)').map((r) => r.sequence)).toEqual([1, 3]);
  });

  it('rewrites single and multiple #N:(/abs/path) references and handles spaces', async () => {
    const dir = makeTempDir('collab-relay-multi-');
    const f1 = join(dir, 'first shot.png');
    const f2 = join(dir, 'second.log');
    writeFileSync(f1, 'png-1');
    writeFileSync(f2, 'log-2');

    const sendFile = vi.fn(async (sourcePath: string, targetServerId: string) => {
      expect(targetServerId).toBe('srv-b');
      if (sourcePath.endsWith('first shot.png')) {
        return { remotePath: '/remote/.imcodes/uploads/id1/first shot.png', attachmentId: 'id1', size: 5, transport: 'direct' };
      }
      return { remotePath: '/remote/.imcodes/uploads/id2/second.log', attachmentId: 'id2', size: 5, transport: 'relay' };
    });

    const result = await relayMessageAttachmentsToServer({
      message: `Check #1:(${f1}) and #2:(${f2}) please.`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(sendFile).toHaveBeenCalledTimes(2);
    expect(result.message).toBe(
      'Check #1:(/remote/.imcodes/uploads/id1/first shot.png) and #2:(/remote/.imcodes/uploads/id2/second.log) please.',
    );
    expect(result.relayed).toEqual([
      { sourcePath: f1, remotePath: '/remote/.imcodes/uploads/id1/first shot.png', attachmentId: 'id1', transport: 'direct', size: 5 },
      { sourcePath: f2, remotePath: '/remote/.imcodes/uploads/id2/second.log', attachmentId: 'id2', transport: 'relay', size: 5 },
    ]);
    expect(result.failed).toEqual([]);
  });

  it('deduplicates repeated body references and combined body + files[] entries', async () => {
    const dir = makeTempDir('collab-relay-dedup-');
    const f1 = join(dir, 'shared.png');
    const f2 = join(dir, 'extra.png');
    writeFileSync(f1, 'img-1');
    writeFileSync(f2, 'img-2');

    const sendFile = vi.fn(async (sourcePath: string) => ({
      remotePath: `/remote/${sourcePath.endsWith('shared.png') ? 'shared' : 'extra'}.png`,
      attachmentId: sourcePath.endsWith('shared.png') ? 'att-1' : 'att-2',
      size: 5,
      transport: 'relay',
    }));

    const result = await relayMessageAttachmentsToServer({
      message: `Look #2:(${f1}) and again #5:(${f1})`,
      files: [f1, f2],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(sendFile).toHaveBeenCalledTimes(2);
    expect(result.message).toBe('#6:(/remote/extra.png)\n\nLook #2:(/remote/shared.png) and again #5:(/remote/shared.png)');
    expect(result.relayed).toHaveLength(2);
    expect(result.failed).toEqual([]);
  });

  it('prepends explicit files[] sequentially starting at #1 when body has no tags', async () => {
    const dir = makeTempDir('collab-relay-files-');
    const f1 = join(dir, 'a.png');
    const f2 = join(dir, 'b.png');
    writeFileSync(f1, 'aaa');
    writeFileSync(f2, 'bbb');

    const sendFile = vi.fn(async (sourcePath: string) => ({
      remotePath: `/remote/${sourcePath.endsWith('a.png') ? 'a' : 'b'}.png`,
      attachmentId: sourcePath.endsWith('a.png') ? 'a' : 'b',
      size: 3,
      transport: 'direct',
    }));

    const result = await relayMessageAttachmentsToServer({
      message: 'Please inspect these screenshots.',
      files: [f1, f2],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(result.message).toBe('#1:(/remote/a.png)\n#2:(/remote/b.png)\n\nPlease inspect these screenshots.');
    expect(result.relayed).toHaveLength(2);
    expect(result.failed).toEqual([]);
  });

  it('short-circuits on same-server transfers without calling sendFile', async () => {
    const dir = makeTempDir('collab-relay-same-');
    const f1 = join(dir, 'same.png');
    writeFileSync(f1, 'same');
    const sendFile = vi.fn();

    const result = await relayMessageAttachmentsToServer({
      message: `Same #1:(${f1})`,
      files: [f1],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-a',
      sendFile,
    });

    expect(sendFile).not.toHaveBeenCalled();
    expect(result.message).toBe(`Same #1:(${f1})`);
    expect(result.relayed).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('enforces bounded concurrency (MAX_CONCURRENCY = 3) and caps at MAX_FILES_PER_MESSAGE', async () => {
    const dir = makeTempDir('collab-relay-cap-');
    const total = COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE + 2;
    const files: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const p = join(dir, `file-${i}.bin`);
      writeFileSync(p, String(i));
      files.push(p);
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const sendFile = vi.fn(async (sourcePath: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      const name = sourcePath.split('/').pop()!;
      return { remotePath: `/remote/${name}`, attachmentId: name, size: 1, transport: 'relay' };
    });

    const result = await relayMessageAttachmentsToServer({
      message: 'Batch files',
      files,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(sendFile).toHaveBeenCalledTimes(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE);
    expect(maxInFlight).toBeLessThanOrEqual(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(result.relayed).toHaveLength(COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE);
    expect(result.failed).toHaveLength(2);
    expect(result.failed.every((f) => f.reason === 'max_files_exceeded')).toBe(true);
  });

  it('rejects missing files, directories, symlinks, and sensitive ~/.ssh paths without calling sendFile or resolveTargetServerId', async () => {
    const dir = makeTempDir('collab-relay-safety-');
    const realFile = join(dir, 'ok.txt');
    const subDir = join(dir, 'subdir');
    const linkPath = join(dir, 'link.txt');
    const missingPath = join(dir, 'missing.png');
    const sshPath = join(homedir(), '.ssh', 'id_rsa');
    writeFileSync(realFile, 'ok');
    mkdirSync(subDir);
    symlinkSync(realFile, linkPath);

    const sendFile = vi.fn();
    const resolveTargetServerId = vi.fn(async () => 'srv-b');

    const result = await relayMessageAttachmentsToServer({
      message: `Bad #1:(${missingPath}) #2:(${subDir}) #3:(${linkPath}) #4:(${sshPath})`,
      sourceServerId: 'srv-a',
      resolveTargetServerId,
      sendFile,
    });

    expect(resolveTargetServerId).not.toHaveBeenCalled();
    expect(sendFile).not.toHaveBeenCalled();
    expect(result.relayed).toEqual([]);
    expect(result.failed).toHaveLength(4);
    expect(result.message).toBe(`Bad #1:(${missingPath}) #2:(${subDir}) #3:(${linkPath}) #4:(${sshPath})`);
  });

  it('degrades gracefully when a single file transfer fails or omits remotePath', async () => {
    const dir = makeTempDir('collab-relay-partial-');
    const okFile = join(dir, 'ok.png');
    const failFile = join(dir, 'fail.png');
    const noPathFile = join(dir, 'nopath.png');
    writeFileSync(okFile, 'ok');
    writeFileSync(failFile, 'fail');
    writeFileSync(noPathFile, 'nopath');

    const sendFile = vi.fn(async (sourcePath: string) => {
      if (sourcePath.endsWith('fail.png')) throw new Error('relay timeout');
      if (sourcePath.endsWith('nopath.png')) return { attachmentId: 'np', size: 6, transport: 'relay' };
      return { remotePath: '/remote/ok.png', attachmentId: 'ok', size: 2, transport: 'direct' };
    });

    const result = await relayMessageAttachmentsToServer({
      message: `A #1:(${okFile}) B #2:(${failFile}) C #3:(${noPathFile})`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(result.message).toBe(`A #1:(/remote/ok.png) B #2:(${failFile}) C #3:(${noPathFile})`);
    expect(result.relayed).toHaveLength(1);
    expect(result.failed).toEqual([
      { sourcePath: failFile, reason: 'relay timeout' },
      { sourcePath: noPathFile, reason: 'missing_remote_path' },
    ]);
  });

  it('resolves targetServerId uniquely and returns null for stale/ambiguous/failing lookups', async () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    expect(await resolveCollabTargetServerId('mini', { explicitServerId: 'srv-explicit', cachedServerId: 'srv-cache' })).toBe('srv-explicit');
    expect(await resolveCollabTargetServerId('mini', { cachedServerId: 'srv-cache' })).toBe('srv-cache');
    expect(await resolveCollabTargetServerId(uuid)).toBe(uuid);
    // When listTargets is available, cachedServerId is only a hint — live lookup wins.
    expect(await resolveCollabTargetServerId('Mini', {
      cachedServerId: 'srv-stale',
      listTargets: async () => ({ servers: [{ serverId: 'srv-mini', serverName: 'mini' }] }),
    })).toBe('srv-mini');
    expect(await resolveCollabTargetServerId('mini', {
      cachedServerId: 'srv-stale',
      listTargets: async () => ({
        servers: [
          { serverId: 'srv-1', serverName: 'mini' },
          { serverId: 'srv-2', serverName: 'mini' },
        ],
      }),
    })).toBeNull();
    expect(await resolveCollabTargetServerId('srv-exact', {
      listTargets: async () => ({
        servers: [
          { serverId: 'srv-exact', serverName: 'other' },
          { serverId: 'srv-2', serverName: 'srv-exact' },
        ],
      }),
    })).toBe('srv-exact');
    expect(await resolveCollabTargetServerId('mini', {
      cachedServerId: 'srv-stale',
      listTargets: async () => { throw new Error('offline'); },
    })).toBeNull();
  });

  it('counterexample (P0 #1): scans balanced parens, aliases paren filenames safely, and rejects unclosed/unrepresentable paths', async () => {
    const dir = makeTempDir('collab-relay-parens-');
    const parenFile = join(dir, 'shot (1).png');
    const nestedFile = join(dir, 'a (b (c)).png');
    const decoysPrefixFile = join(dir, 'shot (1');
    writeFileSync(parenFile, 'REAL-SHOT');
    writeFileSync(nestedFile, 'NESTED-SHOT');
    writeFileSync(decoysPrefixFile, 'DECOY-PREFIX');

    // Scanner checks: balanced, nested, outer prose parens, and unclosed tags.
    const scanned = scanTaggedAttachmentReferences(`(see #1:(${parenFile})) #2:(${nestedFile}) #3:(${dir}/unclosed (1.png`);
    expect(scanned.refs.map((r) => r.rawPath)).toEqual([parenFile, nestedFile]);
    expect(scanned.unclosed).toHaveLength(1);
    expect(scanned.unclosed[0]?.sequence).toBe(3);

    const seenByContent = new Map<string, { path: string; name: string }>();
    const sendFile = vi.fn(async (transferPath: string) => {
      const name = transferPath.split('/').pop()!;
      const content = readFileSync(transferPath, 'utf8');
      seenByContent.set(content, { path: transferPath, name });
      expect(name).not.toMatch(/[()]/);
      return {
        remotePath: `/remote/.imcodes/uploads/att/${name}`,
        attachmentId: name,
        size: 9,
        transport: 'direct',
      };
    });

    const result = await relayMessageAttachmentsToServer({
      message: `Check #1:(${parenFile}) #2:(${nestedFile}) #3:(${dir}/shot (1.png`,
      files: [parenFile], // combined body + files[] MUST dedup and send once
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(sendFile).toHaveBeenCalledTimes(2);
    const realTransfer = seenByContent.get('REAL-SHOT');
    const nestedTransfer = seenByContent.get('NESTED-SHOT');
    expect(realTransfer?.name).toMatch(/\.png$/);
    expect(nestedTransfer?.name).toMatch(/\.png$/);
    // Temp alias directories must be cleaned up after send completes.
    expect(existsSync(realTransfer!.path)).toBe(false);
    expect(existsSync(nestedTransfer!.path)).toBe(false);
    expect(result.relayed.map((r) => r.sourcePath)).toEqual([parenFile, nestedFile]);
    expect(result.failed).toEqual([
      { sourcePath: `${dir}/shot (1.png`, reason: 'unbalanced_attachment_reference' },
    ]);
    expect(result.message).toBe(
      `Check #1:(/remote/.imcodes/uploads/att/${realTransfer!.name}) #2:(/remote/.imcodes/uploads/att/${nestedTransfer!.name}) #3:(${dir}/shot (1.png`,
    );

    // If a receiver still returns a remotePath containing parens, fail gracefully instead of emitting an unparseable tag.
    const badRemoteRes = await relayMessageAttachmentsToServer({
      message: `Look #1:(${parenFile})`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: async () => ({
        remotePath: '/remote/.imcodes/uploads/att/shot (1).png',
        attachmentId: 'bad',
        size: 9,
        transport: 'relay',
      }),
    });
    expect(badRemoteRes.relayed).toEqual([]);
    expect(badRemoteRes.failed).toEqual([
      { sourcePath: parenFile, reason: 'remote_path_unrepresentable' },
    ]);
    expect(badRemoteRes.message).toBe(`Look #1:(${parenFile})`);
  });

  it('counterexample (P0 #1 round 2): rejects stray right-paren filenames instead of uploading an existing short prefix, and accepts exact explicit files[]', async () => {
    const dir = makeTempDir('collab-relay-stray-rparen-');
    const shortPrefixFile = join(dir, 'shot');
    const strayFile = join(dir, 'shot)1.png');
    const dotFile = join(dir, 'shot).png');
    const normalFile = join(dir, 'normal.png');
    writeFileSync(shortPrefixFile, 'WRONG-SHORT-PREFIX');
    writeFileSync(strayFile, 'REAL-STRAY-RPAREN');
    writeFileSync(dotFile, 'REAL-DOT-RPAREN');
    writeFileSync(normalFile, 'NORMAL');

    // Scanner keeps normal adjacent tags, prose punctuation, and outer prose parens intact.
    const normalScan = scanTaggedAttachmentReferences(
      `(see #1:(${normalFile})) #2:(${normalFile}), #3:(${normalFile})! #4:(${normalFile}). (note)`,
    );
    expect(normalScan.unclosed).toEqual([]);
    expect(normalScan.refs).toHaveLength(4);
    expect(normalScan.refs.every((r) => r.rawPath === normalFile)).toBe(true);

    // Stray `)` followed by continuation chars is flagged ambiguous (both standalone and wrapped in prose parens).
    const ambigScan = scanTaggedAttachmentReferences(
      `A #1:(${strayFile}) B #2:(${dotFile}) C (see #3:(${strayFile}))`,
    );
    expect(ambigScan.refs).toEqual([]);
    expect(ambigScan.unclosed.map((u) => ({ seq: u.sequence, rawPath: u.rawPath, reason: u.reason }))).toEqual([
      { seq: 1, rawPath: strayFile, reason: 'ambiguous' },
      { seq: 2, rawPath: dotFile, reason: 'ambiguous' },
      { seq: 3, rawPath: strayFile, reason: 'ambiguous' },
    ]);

    // Without explicit files[], MUST NOT upload existing `shot` prefix; preserves text verbatim and reports failure.
    const sendNoFiles = vi.fn();
    const resNoFiles = await relayMessageAttachmentsToServer({
      message: `Check #1:(${strayFile}) and #2:(${dotFile})`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: sendNoFiles,
    });
    expect(sendNoFiles).not.toHaveBeenCalled();
    expect(resNoFiles.relayed).toEqual([]);
    expect(resNoFiles.failed).toEqual([
      { sourcePath: strayFile, reason: 'ambiguous_attachment_reference' },
      { sourcePath: dotFile, reason: 'ambiguous_attachment_reference' },
    ]);
    expect(resNoFiles.message).toBe(`Check #1:(${strayFile}) and #2:(${dotFile})`);

    // With explicit files[] giving the exact full path `shot)1.png`, transfers the REAL file via paren-safe alias
    // (never `shot`), cleans up temp alias, and rewrites `#1:(...)` to the paren-free remotePath.
    const transferredContents: string[] = [];
    const transferredPaths: string[] = [];
    const sendWithExplicit = vi.fn(async (transferPath: string) => {
      const name = transferPath.split('/').pop()!;
      expect(name).not.toMatch(/[()]/);
      transferredPaths.push(transferPath);
      transferredContents.push(readFileSync(transferPath, 'utf8'));
      return {
        remotePath: `/remote/.imcodes/uploads/att/${name}`,
        attachmentId: name,
        size: 17,
        transport: 'direct',
      };
    });
    const resWithExplicit = await relayMessageAttachmentsToServer({
      message: `Check #1:(${strayFile})`,
      files: [strayFile],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: sendWithExplicit,
    });
    expect(sendWithExplicit).toHaveBeenCalledTimes(1);
    expect(transferredContents).toEqual(['REAL-STRAY-RPAREN']);
    expect(existsSync(transferredPaths[0]!)).toBe(false);
    expect(resWithExplicit.failed).toEqual([]);
    expect(resWithExplicit.relayed).toHaveLength(1);
    expect(resWithExplicit.relayed[0]?.sourcePath).toBe(strayFile);
    expect(resWithExplicit.message).toBe(`Check #1:(${resWithExplicit.relayed[0]!.remotePath})`);
  });

  it('counterexample (P0 #1 round 3): space or punctuation after stray right-paren never uploads short prefix, and explicit files[] matches longest full path once', async () => {
    const dir = makeTempDir('collab-relay-rparen-space-');
    const shortPrefix = join(dir, 'shot');
    const spacedStray = join(dir, 'shot) 1.png');
    const punctStray = join(dir, 'shot), v2.png');
    const nestedSpacedStray = join(dir, 'shot) a) b.png');
    const normalFile = join(dir, 'ok.png');
    writeFileSync(shortPrefix, 'prefix');
    writeFileSync(spacedStray, 'expected');
    writeFileSync(punctStray, 'expected-punct');
    writeFileSync(nestedSpacedStray, 'expected-nested');
    writeFileSync(normalFile, 'normal');

    // 1. Without explicit files[], zero uploads and short prefix `shot` is NEVER sent.
    const sendNoFiles = vi.fn();
    const resNoFiles = await relayMessageAttachmentsToServer({
      message: `A #1:(${spacedStray}) B #2:(${punctStray}) C #3:(${nestedSpacedStray}) D (see #4:(${spacedStray}))`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: sendNoFiles,
    });
    expect(sendNoFiles).not.toHaveBeenCalled();
    expect(resNoFiles.relayed).toEqual([]);
    expect(resNoFiles.failed).toEqual([
      { sourcePath: spacedStray, reason: 'ambiguous_attachment_reference' },
      { sourcePath: punctStray, reason: 'ambiguous_attachment_reference' },
      { sourcePath: nestedSpacedStray, reason: 'ambiguous_attachment_reference' },
    ]);
    expect(resNoFiles.message).toBe(
      `A #1:(${spacedStray}) B #2:(${punctStray}) C #3:(${nestedSpacedStray}) D (see #4:(${spacedStray}))`,
    );

    // 2. With explicit files[], longest full path matches directly at tag start: transfers ONLY `expected` ONCE,
    // rewrites `#1:(...)` in place, and adds no `#2`.
    const transferredContents: string[] = [];
    const sendExplicit = vi.fn(async (transferPath: string) => {
      const name = transferPath.split('/').pop()!;
      expect(name).not.toMatch(/[()]/);
      transferredContents.push(readFileSync(transferPath, 'utf8'));
      return {
        remotePath: `/remote/.imcodes/uploads/att/${name}`,
        attachmentId: name,
        size: 8,
        transport: 'direct',
      };
    });
    const resExplicit = await relayMessageAttachmentsToServer({
      message: `Check #1:(${spacedStray})`,
      files: [spacedStray],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: sendExplicit,
    });
    expect(sendExplicit).toHaveBeenCalledTimes(1);
    expect(transferredContents).toEqual(['expected']);
    expect(resExplicit.failed).toEqual([]);
    expect(resExplicit.relayed).toHaveLength(1);
    expect(resExplicit.relayed[0]?.sourcePath).toBe(spacedStray);
    expect(resExplicit.message).toBe(`Check #1:(${resExplicit.relayed[0]!.remotePath})`);

    // 3. Adjacent tag after ambiguous tag still parses normally without poisoning the next tag.
    const seenNormal: string[] = [];
    const resMixed = await relayMessageAttachmentsToServer({
      message: `#1:(${spacedStray}) #2:(${normalFile})`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: async (transferPath) => {
        seenNormal.push(readFileSync(transferPath, 'utf8'));
        return { remotePath: '/remote/.imcodes/uploads/att/ok.png', attachmentId: 'ok', size: 6, transport: 'direct' };
      },
    });
    expect(seenNormal).toEqual(['normal']);
    expect(resMixed.failed).toEqual([{ sourcePath: spacedStray, reason: 'ambiguous_attachment_reference' }]);
    expect(resMixed.message).toBe(`#1:(${spacedStray}) #2:(/remote/.imcodes/uploads/att/ok.png)`);
  });

  it('retries sendFileToMachine once when confirmed 403 authority invalidation refreshes the token', async () => {
    const dir = makeTempDir('collab-relay-auth-retry-');
    const f1 = join(dir, 'img.png');
    writeFileSync(f1, 'img');
    const seenAuthorities: Array<string | undefined> = [];
    const sendFileToMachine = vi.fn(async (opts: { sharedMachineAuthority?: string; sourcePath: string; targetServerId: string }) => {
      seenAuthorities.push(opts.sharedMachineAuthority);
      if (opts.sharedMachineAuthority === 'stale-tok') {
        throw new MachineControlPlaneError('http_status', 'forbidden', {
          status: 403,
          authorityInvalidatedHeader: true,
        });
      }
      return { remotePath: '/remote/img.png', attachmentId: 'att-auth', size: 3, transport: 'direct' as const };
    });

    const result = await relayCollabSendAttachments({
      targetServer: 'mini',
      message: `See #1:(${f1})`,
      loadCredential: async () => ({ serverUrl: 'https://app.example.invalid', serverId: 'srv-src', token: 'tok' }),
      listTargets: async () => ({ servers: [{ serverId: 'srv-mini', serverName: 'mini' }] }),
      sendFileToMachine,
      loadSharedMachineAuthority: async () => 'stale-tok',
      refreshSharedMachineAuthority: async () => ({ retry: true, authority: 'fresh-tok' }),
    });

    expect(seenAuthorities).toEqual(['stale-tok', 'fresh-tok']);
    expect(result.message).toBe('See #1:(/remote/img.png)');
    expect(result.relayed).toHaveLength(1);
    expect(result.failed).toEqual([]);
  });

  it('rewrites adjacent Markdown links to receiver paths only for successfully relayed attachments (incl. spaces/parens)', async () => {
    const dir = makeTempDir('collab-relay-md-rewrite-');
    const plain = join(dir, 'report.png');
    const parenDir = join(dir, 'my dir');
    mkdirSync(parenDir, { recursive: true });
    const parenFile = join(parenDir, 'shot (1).png');
    const unbalanced = join(dir, 'note (1.txt');
    const existingOther = join(dir, 'other.png');
    const missingOther = join(dir, 'missing-other.png');
    writeFileSync(plain, 'PLAIN');
    writeFileSync(parenFile, 'PAREN');
    writeFileSync(unbalanced, 'UNBAL');
    writeFileSync(existingOther, 'OTHER');

    const map = new Map<string, string>([
      [plain, '/receiver/uploads/report.png'],
      // Real paren-safe transfers return paren-free remote paths (spaces still require <...>).
      [parenFile, '/receiver/uploads/my dir/shot_1.png'],
      [unbalanced, '/receiver/uploads/note_1.txt'],
      [existingOther, '/receiver/uploads/other.png'],
    ]);
    const sendFile = vi.fn(async (transferPath: string) => {
      for (const [src, dst] of map) {
        if (transferPath === src || (readFileSync(transferPath, 'utf8') === readFileSync(src, 'utf8'))) {
          return { remotePath: dst, attachmentId: 'att', size: 5, transport: 'direct' as const };
        }
      }
      throw new Error(`unexpected ${transferPath}`);
    });

    const msg = [
      `#1:(${plain}) [report.png](${plain}) [report](${plain} "report title")`,
      `#2:(${parenFile}) [shot (1).png](<${parenFile}>) [shot2](${parenFile})`,
      `[note (1.txt](<${unbalanced}>) [other.png](${existingOther}) [missing](${missingOther}) [site](https://example.com)`,
      `Inline code example \`[report.png](${plain})\` stays literal.`,
      '```markdown',
      `[fenced-report](${plain})`,
      '```',
    ].join('\n');

    const res = await relayMessageAttachmentsToServer({
      message: msg,
      files: [unbalanced],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile,
    });

    expect(res.failed).toEqual([]);
    expect(res.relayed).toHaveLength(4);
    expect(res.message).toContain('#1:(/receiver/uploads/report.png) [report.png](/receiver/uploads/report.png) [report](/receiver/uploads/report.png "report title")');
    expect(res.message).toContain('#2:(/receiver/uploads/my dir/shot_1.png) [shot (1).png](</receiver/uploads/my dir/shot_1.png>) [shot2](</receiver/uploads/my dir/shot_1.png>)');
    expect(res.message).toContain('[note (1.txt](</receiver/uploads/note_1.txt>)');
    expect(res.message).toContain('#3:(/receiver/uploads/note_1.txt)');
    expect(res.message).toContain('[other.png](/receiver/uploads/other.png)');
    expect(res.message).toContain(`[missing](${missingOther})`);
    expect(res.message).toContain('[site](https://example.com)');
    // Code spans and fenced code blocks MUST stay verbatim.
    expect(res.message).toContain(`Inline code example \`[report.png](${plain})\` stays literal.`);
    expect(res.message).toContain(`\`\`\`markdown\n[fenced-report](${plain})\n\`\`\``);
    // Shared Markdown destination extractor on the receiver sees receiver paths (never sender `plain`).
    const extracted = extractMarkdownLocalFileDestinations(res.message);
    expect(extracted).toContain('/receiver/uploads/report.png');
    expect(extracted).toContain('/receiver/uploads/my dir/shot_1.png');
    expect(extracted).toContain('/receiver/uploads/note_1.txt');
    expect(extracted).toContain('/receiver/uploads/other.png');
    expect(extracted).toContain(missingOther);
    expect(extracted).not.toContain(plain);
    expect(extracted).not.toContain(parenFile);
    expect(extracted).not.toContain(unbalanced);
    expect(extracted).not.toContain(existingOther);
  });

  it('counterexample (prefix collision): resolves full spaced Markdown destination before lookup when both prefix and spaced path exist or only prefix is relayed', async () => {
    const dir = makeTempDir('collab-relay-prefix-space-');
    const prefixFile = join(dir, 'report.png');
    const spacedFile = join(dir, 'report.png draft.png');
    writeFileSync(prefixFile, 'PREFIX-DATA');
    writeFileSync(spacedFile, 'SPACED-DATA');

    const sendMapped = vi.fn(async (transferPath: string) => {
      const content = readFileSync(transferPath, 'utf8');
      if (content === 'PREFIX-DATA') {
        return { remotePath: '/receiver/report.png', attachmentId: 'att-p', size: 11, transport: 'direct' as const };
      }
      if (content === 'SPACED-DATA') {
        return { remotePath: '/receiver/draft.png', attachmentId: 'att-s', size: 11, transport: 'direct' as const };
      }
      throw new Error(`unexpected ${transferPath}`);
    });

    // Case 1: Both prefix and spaced file are auto-relayed -> link MUST rewrite to `/receiver/draft.png`, never `/receiver/report.png draft.png`.
    const bothRes = await relayMessageAttachmentsToServer({
      message: `#1:(${prefixFile}) [attachment](${spacedFile})`,
      files: [spacedFile],
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      sendFile: sendMapped,
    });
    expect(bothRes.failed).toEqual([]);
    expect(bothRes.relayed).toHaveLength(2);
    expect(bothRes.message).toContain('[attachment](</receiver/draft.png>)');
    expect(bothRes.message).not.toContain('/receiver/report.png draft.png');
    expect(extractMarkdownLocalFileDestinations(bothRes.message)).toEqual(['/receiver/draft.png']);

    // Case 2: Only prefix is allowed -> rejected implicit spaced Markdown link stays untouched at original `spacedFile` (never rewritten via prefix, never added to failed[]).
    const prefixOnlyRes = await relayMessageAttachmentsToServer({
      message: `#1:(${prefixFile}) [attachment](${spacedFile})`,
      sourceServerId: 'srv-a',
      targetServerId: 'srv-b',
      allowedFileCheck: async (candidate) => (candidate === spacedFile ? null : { path: candidate }),
      sendFile: sendMapped,
    });
    expect(prefixOnlyRes.failed).toEqual([]);
    expect(prefixOnlyRes.relayed).toHaveLength(1);
    expect(prefixOnlyRes.message).toBe(`#1:(/receiver/report.png) [attachment](${spacedFile})`);
    expect(prefixOnlyRes.message).not.toContain('/receiver/report.png draft.png');
    expect(extractMarkdownLocalFileDestinations(prefixOnlyRes.message)).toEqual([spacedFile]);
  });
});
