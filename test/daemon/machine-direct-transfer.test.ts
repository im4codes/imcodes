import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, open, readFile, readdir, rm, stat, unlink, utimes, writeFile, type FileHandle } from 'node:fs/promises';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MACHINE_DIRECT_FILE_TRANSFER_ERROR,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  MACHINE_DIRECT_FRAME_TYPE,
  MACHINE_DIRECT_HANDSHAKE_MSG,
  isRoutableMachineDirectAddress,
  validateMachineDirectTargetHello,
  type MachineDirectUploadRequest,
} from '../../shared/machine-direct-file-transfer.js';
import {
  bindMachineFetchResumeIdentity,
  createMachineDirectProof,
  deriveMachineDirectTransferKey,
  encryptMachineDirectFrame,
  readMachineFetchResumeIdentity,
  receiveMachineDirectUpload,
  sendMachineDirectFetch,
  startMachineDirectFetchReceiver,
  startMachineDirectSender,
} from '../../src/daemon/machine-direct-transfer.js';

const cleanup: string[] = [];
const servers: Server[] = [];
const resumeArtifacts = new Set<string>();
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  const uploadDir = join(homedir(), '.imcodes', 'uploads');
  await Promise.all([...resumeArtifacts].flatMap((clientUploadId) => [
    rm(join(uploadDir, `.machine-resume-${clientUploadId}.part`), { force: true }),
    rm(join(uploadDir, `.machine-resume-${clientUploadId}.json`), { force: true }),
  ]));
  resumeArtifacts.clear();
});

function privateIpv4Host(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal && isRoutableMachineDirectAddress(address.address)) return address.address;
    }
  }
  throw new Error('private IPv4 test interface unavailable');
}

async function readJsonLine(socket: Socket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) return;
      cleanupListeners();
      try { resolve(JSON.parse(buffered.subarray(0, newline).toString('utf8')) as unknown); } catch (error) { reject(error); }
    };
    const onError = (error: Error) => { cleanupListeners(); reject(error); };
    const cleanupListeners = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.once('error', onError);
  });
}

async function startProtocolSource(
  request: Omit<MachineDirectUploadRequest, 'candidates'>,
  sendFrames: (socket: Socket, key: Buffer, resumeOffset: number) => void | Promise<void>,
): Promise<{ host: string; port: number }> {
  const server = createServer((socket) => {
    void (async () => {
      const targetHello = validateMachineDirectTargetHello(await readJsonLine(socket));
      if (!targetHello || targetHello.requestId !== request.requestId) throw new Error('invalid target hello');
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
          targetHello.resumeOffset ?? 0,
        ),
      })}\n`);
      const key = deriveMachineDirectTransferKey(request.capability, targetHello.nonce, sourceNonce, request.requestId);
      await sendFrames(socket, key, targetHello.resumeOffset ?? 0);
    })().catch(() => socket.destroy());
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '0.0.0.0', port: 0 }, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test listener unavailable');
  return { host: privateIpv4Host(), port: address.port };
}

async function machinePartFiles(): Promise<Set<string>> {
  const uploadDir = join(homedir(), '.imcodes', 'uploads');
  const files = await readdir(uploadDir).catch(() => []);
  return new Set(files.filter((file) => file.includes('.machine-') && file.endsWith('.part')));
}

function requestBase(size: number): Omit<MachineDirectUploadRequest, 'candidates'> {
  const clientUploadId = randomBytes(24).toString('base64url');
  resumeArtifacts.add(clientUploadId);
  return {
    type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
    requestId: randomBytes(24).toString('base64url'),
    clientUploadId,
    capability: randomBytes(32).toString('base64url'),
    originalName: 'adversarial.bin',
    size,
    expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
  };
}

describe('machine direct encrypted TCP transfer', () => {
  it('reuses the encrypted sender to stream from a controlled source into a Full receiver temp file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-direct-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'controlled-source.bin');
    const tempPath = join(dir, '.full-destination.part');
    const content = Buffer.from(`reverse-direct-${'r'.repeat(180_000)}`);
    await writeFile(sourcePath, content);
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const receiver = await startMachineDirectFetchReceiver({ tempPath, request });
    expect(receiver).not.toBeNull();
    const response = await sendMachineDirectFetch({
      ...request,
      sourcePath,
      candidates: [{ host: 'fe80::1', port: receiver!.candidates[0]!.port }, ...receiver!.candidates],
    });
    const start = await receiver!.completion;
    expect(response).toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: request.requestId,
      size: content.length,
    });
    expect(start).toMatchObject({
      size: content.length,
      originalName: 'controlled-source.bin',
      sourceIdentity: { size: content.length, device: expect.any(Number), inode: expect.any(Number) },
    });
    await expect(readFile(tempPath)).resolves.toEqual(content);
    receiver!.close();
  });

  it('detects a stalled frame before the overall transfer budget', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-stall-'));
    cleanup.push(dir);
    const tempPath = join(dir, '.full-destination.part');
    const stallTimeoutMs = 50;
    const request = {
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
        requestId: randomBytes(24).toString('base64url'),
        capability: randomBytes(32).toString('base64url'),
        expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const receiver = await startMachineDirectFetchReceiver({
      tempPath,
      request,
      // Keep the overall budget far above the per-frame stall threshold and
      // assert the protocol's specific stall error rather than sleeping a
      // fixed number of wall-clock milliseconds. Fixed sleeps are flaky on
      // loaded CI runners when timer callbacks are delayed.
      transferTimeoutMs: stallTimeoutMs + 30_000,
      stallTimeoutMs,
    });
    expect(receiver).not.toBeNull();
    const socket = connect({ host: receiver!.candidates[0]!.host, port: receiver!.candidates[0]!.port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const targetHello = validateMachineDirectTargetHello(await readJsonLine(socket));
    expect(targetHello).not.toBeNull();
    const sourceNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
    socket.write(`${JSON.stringify({
      type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
      requestId: request.requestId,
      nonce: sourceNonce,
      proof: createMachineDirectProof(request.capability, 'source', request.requestId, targetHello!.nonce, sourceNonce),
    })}\n`);
    const key = deriveMachineDirectTransferKey(request.capability, targetHello!.nonce, sourceNonce, request.requestId);
    socket.write(encryptMachineDirectFrame(
      key,
      request.requestId,
      0n,
      Buffer.from([MACHINE_DIRECT_FRAME_TYPE.START, ...Buffer.from(JSON.stringify({ size: 1, originalName: 'stall.bin', sourceIdentity: { size: 1, mtimeMs: 1, device: 1, inode: 1 } }))]),
    ));
    const startedAt = Date.now();
    await expect(receiver!.completion).rejects.toThrow('transfer_timeout');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    socket.destroy();
    receiver!.close();
  });

  it('resumes a reverse machine-direct fetch after a connection loss without rewriting its prefix', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-resume-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'controlled-source.bin');
    const tempPath = join(dir, '.full-destination.part');
    await writeFile(sourcePath, 'abcdef');
    const sourceStat = await stat(sourcePath);
    const sourceIdentity = {
      size: sourceStat.size,
      mtimeMs: sourceStat.mtimeMs,
      device: sourceStat.dev,
      inode: sourceStat.ino,
    };
    const firstRequest = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const first = await startMachineDirectFetchReceiver({ tempPath, request: firstRequest, transferTimeoutMs: 1_000 });
    expect(first).not.toBeNull();
    const candidate = first!.candidates[0]!;
    const socket = connect({ host: candidate.host, port: candidate.port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const targetHello = validateMachineDirectTargetHello(await readJsonLine(socket));
    expect(targetHello?.resumeOffset).toBeUndefined();
    const sourceNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
    socket.write(`${JSON.stringify({
      type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
      requestId: firstRequest.requestId,
      nonce: sourceNonce,
      proof: createMachineDirectProof(firstRequest.capability, 'source', firstRequest.requestId, targetHello!.nonce, sourceNonce),
    })}\n`);
    const key = deriveMachineDirectTransferKey(firstRequest.capability, targetHello!.nonce, sourceNonce, firstRequest.requestId);
    socket.write(encryptMachineDirectFrame(key, firstRequest.requestId, 0n, Buffer.concat([
      Buffer.from([MACHINE_DIRECT_FRAME_TYPE.START]),
      Buffer.from(JSON.stringify({ size: 6, originalName: 'controlled-source.bin', sourceIdentity })),
    ])));
    socket.end(encryptMachineDirectFrame(
      key,
      firstRequest.requestId,
      1n,
      Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('abc')]),
    ));
    await expect(first!.completion).rejects.toThrow();
    await expect(readFile(tempPath, 'utf8')).resolves.toBe('abc');

    const retryRequest = {
      ...firstRequest,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
    };
    const retry = await startMachineDirectFetchReceiver({ tempPath, request: retryRequest });
    expect(retry).not.toBeNull();
    const response = await sendMachineDirectFetch({
      ...retryRequest,
      sourcePath,
      candidates: retry!.candidates,
    });
    await expect(retry!.completion).resolves.toEqual({
      size: 6,
      originalName: 'controlled-source.bin',
      sourceIdentity,
      resumeOffset: 3,
    });
    expect(response).toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: retryRequest.requestId,
      size: 6,
    });
    await expect(readFile(tempPath, 'utf8')).resolves.toBe('abcdef');
    retry!.close();
  });

  it('rejects a reverse-direct partial when the source was replaced, then restarts from zero', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-source-replaced-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'controlled-source.bin');
    const tempPath = join(dir, '.full-destination.part');
    await writeFile(sourcePath, 'AAAAA');
    const oldStat = await stat(sourcePath);
    const oldIdentity = {
      size: oldStat.size,
      mtimeMs: oldStat.mtimeMs,
      device: oldStat.dev,
      inode: oldStat.ino,
    };
    const firstRequest = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const first = await startMachineDirectFetchReceiver({ tempPath, request: firstRequest, transferTimeoutMs: 1_000 });
    expect(first).not.toBeNull();
    const socket = connect({ host: first!.candidates[0]!.host, port: first!.candidates[0]!.port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const targetHello = validateMachineDirectTargetHello(await readJsonLine(socket));
    expect(targetHello).not.toBeNull();
    const sourceNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
    socket.write(`${JSON.stringify({
      type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
      requestId: firstRequest.requestId,
      nonce: sourceNonce,
      proof: createMachineDirectProof(
        firstRequest.capability,
        'source',
        firstRequest.requestId,
        targetHello!.nonce,
        sourceNonce,
      ),
    })}\n`);
    const key = deriveMachineDirectTransferKey(firstRequest.capability, targetHello!.nonce, sourceNonce, firstRequest.requestId);
    socket.write(encryptMachineDirectFrame(key, firstRequest.requestId, 0n, Buffer.concat([
      Buffer.from([MACHINE_DIRECT_FRAME_TYPE.START]),
      Buffer.from(JSON.stringify({ size: 5, originalName: 'controlled-source.bin', sourceIdentity: oldIdentity })),
    ])));
    socket.end(encryptMachineDirectFrame(
      key,
      firstRequest.requestId,
      1n,
      Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('AA')]),
    ));
    await expect(first!.completion).rejects.toThrow();
    await expect(readFile(tempPath, 'utf8')).resolves.toBe('AA');

    await unlink(sourcePath);
    await writeFile(sourcePath, 'hello');
    const replacementRequest = {
      ...firstRequest,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
    };
    const replacement = await startMachineDirectFetchReceiver({ tempPath, request: replacementRequest });
    expect(replacement).not.toBeNull();
    const replacementSend = sendMachineDirectFetch({
      ...replacementRequest,
      sourcePath,
      candidates: replacement!.candidates,
    });
    await expect(replacement!.completion).rejects.toThrow('source_identity_mismatch');
    // The source may finish writing into the kernel before it observes the
    // receiver close. Receiver identity validation is the commit authority.
    await expect(replacementSend).resolves.toMatchObject({ requestId: replacementRequest.requestId });
    await expect(readFile(tempPath)).rejects.toThrow();

    const freshRequest = {
      ...replacementRequest,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
    };
    const fresh = await startMachineDirectFetchReceiver({ tempPath, request: freshRequest });
    expect(fresh).not.toBeNull();
    await expect(sendMachineDirectFetch({
      ...freshRequest,
      sourcePath,
      candidates: fresh!.candidates,
    })).resolves.toMatchObject({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE, size: 5 });
    await expect(fresh!.completion).resolves.toMatchObject({ size: 5 });
    await expect(readFile(tempPath, 'utf8')).resolves.toBe('hello');
    fresh!.close();
  });

  it('returns a correlated connect failure immediately when every legacy candidate is link-local', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-link-local-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'controlled-source.bin');
    await writeFile(sourcePath, 'link-local-only');
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      candidates: [
        { host: '169.254.10.20', port: 45125 },
        { host: 'fe80::1', port: 45125 },
      ],
      sourcePath,
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;

    await expect(sendMachineDirectFetch(request)).resolves.toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_ERROR,
      requestId: request.requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.CONNECT_FAILED,
    });
  });

  it('rejects a non-regular reverse source before opening a data connection', async () => {
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      candidates: [{ host: '192.168.2.145', port: 9 }],
      sourcePath: tmpdir(),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    await expect(sendMachineDirectFetch(request)).resolves.toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_ERROR,
      requestId: request.requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.SOURCE_INVALID,
    });
  });

  it.each(['tamper', 'size-mismatch'] as const)('rejects reverse %s and removes the Full temp file', async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-adversarial-'));
    cleanup.push(dir);
    const tempPath = join(dir, '.destination.part');
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const receiver = await startMachineDirectFetchReceiver({ tempPath, request, transferTimeoutMs: 1_000 });
    expect(receiver).not.toBeNull();
    const candidate = receiver!.candidates[0]!;
    const socket = connect({ host: candidate.host, port: candidate.port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const targetHello = validateMachineDirectTargetHello(await readJsonLine(socket));
    expect(targetHello).not.toBeNull();
    const sourceNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
    socket.write(`${JSON.stringify({
      type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
      requestId: request.requestId,
      nonce: sourceNonce,
      proof: createMachineDirectProof(request.capability, 'source', request.requestId, targetHello!.nonce, sourceNonce),
    })}\n`);
    const key = deriveMachineDirectTransferKey(request.capability, targetHello!.nonce, sourceNonce, request.requestId);
    const start = Buffer.concat([
      Buffer.from([MACHINE_DIRECT_FRAME_TYPE.START]),
      Buffer.from(JSON.stringify({
        size: failure === 'size-mismatch' ? 4 : 3,
        originalName: 'bad.bin',
        sourceIdentity: {
          size: failure === 'size-mismatch' ? 4 : 3,
          mtimeMs: 1,
          device: 1,
          inode: 1,
        },
      })),
    ]);
    socket.write(encryptMachineDirectFrame(key, request.requestId, 0n, start));
    const data = encryptMachineDirectFrame(
      key,
      request.requestId,
      1n,
      Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('abc')]),
    );
    if (failure === 'tamper') data[data.length - 1] ^= 0xff;
    socket.write(data);
    if (failure === 'size-mismatch') {
      const finish = Buffer.alloc(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.FINISH_FRAME_PLAINTEXT_BYTES);
      finish[0] = MACHINE_DIRECT_FRAME_TYPE.FINISH;
      finish.writeBigUInt64BE(3n, 1);
      socket.write(encryptMachineDirectFrame(key, request.requestId, 2n, finish));
    }
    socket.end();
    await expect(receiver!.completion).rejects.toThrow();
    await expect(readFile(tempPath)).rejects.toThrow();
    receiver!.close();
  });

  it('streams a file over a routed-private candidate and commits a normal attachment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-direct-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'source.txt');
    const content = Buffer.from(`direct-${'x'.repeat(160_000)}`);
    await writeFile(sourcePath, content);
    const base: Omit<MachineDirectUploadRequest, 'candidates'> = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      clientUploadId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      originalName: 'source.txt',
      mime: 'text/plain',
      size: content.length,
      expiresAt: Date.now() + 15_000,
    };
    const sender = await startMachineDirectSender({ sourcePath, request: base });
    expect(sender).not.toBeNull();
    const response = await receiveMachineDirectUpload({ ...base, candidates: sender!.candidates });
    await expect(sender!.completion).resolves.toBeUndefined();
    expect(response.type).toBe(MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE);
    if (response.type !== MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE) throw new Error(response.error);
    await expect(readFile(response.attachment.daemonPath)).resolves.toEqual(content);
    await unlink(response.attachment.daemonPath).catch(() => {});
    await unlink(`${response.attachment.daemonPath}.meta.json`).catch(() => {});
    sender!.close();
  });

  it.runIf(process.env.IMC_BIG_TRANSFER === '1')('real-socket 15KiB and 500MiB repeat sends preserve bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-direct-big-'));
    cleanup.push(dir);
    for (const size of [15 * 1024, 500 * 1024 * 1024]) {
      const sourcePath = join(dir, `source-${size}.bin`);
      await writeFile(sourcePath, Buffer.alloc(size, 0x5a));
      const base: Omit<MachineDirectUploadRequest, 'candidates'> = {
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
        requestId: randomBytes(24).toString('base64url'),
        clientUploadId: randomBytes(24).toString('base64url'),
        capability: randomBytes(32).toString('base64url'),
        originalName: `source-${size}.bin`,
        size,
        expiresAt: Date.now() + 10 * 60_000,
      };
      resumeArtifacts.add(base.clientUploadId);
      const sender = await startMachineDirectSender({ sourcePath, request: base });
      expect(sender).not.toBeNull();
      const first = await receiveMachineDirectUpload({ ...base, candidates: sender!.candidates });
      await expect(sender!.completion).resolves.toBeUndefined();
      expect(first.type).toBe(MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE);
      if (first.type !== MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE) throw new Error(first.error);

      // A completed upload must release its claim and make an idempotent repeat
      // immediately return the existing attachment rather than waiting forever.
      const second = await receiveMachineDirectUpload({
        ...base,
        requestId: randomBytes(24).toString('base64url'),
        candidates: [],
      });
      expect(second).toMatchObject({
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
        attachment: { daemonPath: first.attachment.daemonPath, size },
      });
      const digest = createHash('sha256').update(await readFile(first.attachment.daemonPath)).digest('hex');
      expect(digest).toBe(createHash('sha256').update(Buffer.alloc(size, 0x5a)).digest('hex'));
      await unlink(first.attachment.daemonPath).catch(() => {});
      await unlink(`${first.attachment.daemonPath}.meta.json`).catch(() => {});
      sender!.close();
    }
  }, 180_000);

  it('fails closed when the upload source changes after its resume identity was bound', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-direct-source-change-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'source.txt');
    await writeFile(sourcePath, 'first');
    const sourceStat = await stat(sourcePath);
    const base: Omit<MachineDirectUploadRequest, 'candidates'> = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      clientUploadId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      originalName: 'source.txt',
      size: 5,
      expiresAt: Date.now() + 15_000,
    };
    resumeArtifacts.add(base.clientUploadId);
    const sender = await startMachineDirectSender({
      sourcePath,
      request: base,
      expectedSourceIdentity: {
        size: sourceStat.size,
        mtimeMs: sourceStat.mtimeMs,
        device: sourceStat.dev,
        inode: sourceStat.ino,
      },
    });
    expect(sender).not.toBeNull();
    await unlink(sourcePath);
    await writeFile(sourcePath, 'other');

    await expect(receiveMachineDirectUpload({ ...base, candidates: sender!.candidates })).resolves.toMatchObject({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TRANSFER_FAILED,
    });
    sender!.close();
    await expect(sender!.completion).rejects.toThrow('direct_closed');
  });

  it('rejects an expired authority before opening a socket', async () => {
    const response = await receiveMachineDirectUpload({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      clientUploadId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      candidates: [{ host: '192.168.2.145', port: 9 }],
      originalName: 'expired.txt',
      size: 1,
      expiresAt: Date.now() - 1,
    });
    expect(response).toMatchObject({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR, error: 'expired' });
  });

  it.each(['tamper', 'replay'] as const)('rejects %s frames without trusting unauthenticated bytes', async (failure) => {
    const before = await machinePartFiles();
    const base = requestBase(3);
    const candidate = await startProtocolSource(base, (socket, key) => {
      const frame = encryptMachineDirectFrame(
        key,
        base.requestId,
        0n,
        Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('abc')]),
      );
      if (failure === 'tamper') frame[frame.length - 1] ^= 0xff;
      socket.end(failure === 'replay' ? Buffer.concat([frame, frame]) : frame);
    });

    const response = await receiveMachineDirectUpload({ ...base, candidates: [candidate] });

    expect(response).toMatchObject({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.AUTH_FAILED,
    });
    const after = await machinePartFiles();
    if (failure === 'tamper') {
      expect(after).toEqual(before);
    } else {
      expect([...after].filter((file) => !before.has(file))).toEqual([
        `.machine-resume-${base.clientUploadId}.part`,
      ]);
    }
  });

  it('resumes an authenticated machine-direct upload from the receiver-owned durable offset', async () => {
    const before = await machinePartFiles();
    const base = requestBase(6);
    const candidate = await startProtocolSource(base, (socket, key) => {
      socket.write(encryptMachineDirectFrame(
        key,
        base.requestId,
        0n,
        Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('abc')]),
      ));
    });

    const response = await receiveMachineDirectUpload(
      { ...base, candidates: [candidate] },
      { transferTimeoutMs: 25 },
    );

    expect(response).toMatchObject({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.ERROR,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.TIMEOUT,
    });
    const afterFailure = await machinePartFiles();
    expect([...afterFailure].filter((file) => !before.has(file))).toEqual([
      `.machine-resume-${base.clientUploadId}.part`,
    ]);

    const retry = { ...base, requestId: randomBytes(24).toString('base64url') };
    const retryCandidate = await startProtocolSource(retry, (socket, key, resumeOffset) => {
      expect(resumeOffset).toBe(3);
      socket.write(encryptMachineDirectFrame(
        key,
        retry.requestId,
        0n,
        Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('def')]),
      ));
      const finish = Buffer.alloc(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.FINISH_FRAME_PLAINTEXT_BYTES);
      finish[0] = MACHINE_DIRECT_FRAME_TYPE.FINISH;
      finish.writeBigUInt64BE(6n, 1);
      socket.end(encryptMachineDirectFrame(key, retry.requestId, 1n, finish));
    });
    const completed = await receiveMachineDirectUpload({ ...retry, candidates: [retryCandidate] });
    expect(completed.type).toBe(MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE);
    if (completed.type !== MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE) throw new Error(completed.error);
    await expect(readFile(completed.attachment.daemonPath, 'utf8')).resolves.toBe('abcdef');
    await unlink(completed.attachment.daemonPath).catch(() => {});
    await unlink(`${completed.attachment.daemonPath}.meta.json`).catch(() => {});
  });

  it('binds and resumes reverse direct fetch with >53-bit uint64 sourceIdentity and strict fetch_start shape', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-ntfs-'));
    cleanup.push(dir);
    const tempPath = join(dir, '.ntfs.part');
    const ntfsIdentity = {
      size: 6,
      mtimeMs: 1700000000456,
      device: '57420895249428693',
      inode: '18446744073709551615',
    };

    const req1 = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const recv1 = await startMachineDirectFetchReceiver({ tempPath, request: req1, transferTimeoutMs: 200, stallTimeoutMs: 50 });
    expect(recv1).not.toBeNull();
    const sock1 = connect({ host: recv1!.candidates[0]!.host, port: recv1!.candidates[0]!.port });
    await new Promise<void>((resolve, reject) => { sock1.once('connect', resolve); sock1.once('error', reject); });
    const th1 = validateMachineDirectTargetHello(await readJsonLine(sock1))!;
    const sn1 = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
    sock1.write(`${JSON.stringify({
      type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
      requestId: req1.requestId,
      nonce: sn1,
      proof: createMachineDirectProof(req1.capability, 'source', req1.requestId, th1.nonce, sn1),
    })}\n`);
    const key1 = deriveMachineDirectTransferKey(req1.capability, th1.nonce, sn1, req1.requestId);
    sock1.write(encryptMachineDirectFrame(
      key1,
      req1.requestId,
      0n,
      Buffer.concat([
        Buffer.from([MACHINE_DIRECT_FRAME_TYPE.START]),
        Buffer.from(JSON.stringify({ size: 6, originalName: 'ntfs.bin', sourceIdentity: ntfsIdentity })),
      ]),
    ));
    sock1.write(encryptMachineDirectFrame(
      key1,
      req1.requestId,
      1n,
      Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('abc')]),
    ));
    await expect(recv1!.completion).rejects.toThrow();
    sock1.destroy();
    recv1!.close();
    await expect(readMachineFetchResumeIdentity(tempPath)).resolves.toEqual(ntfsIdentity);

    // Resume on second attempt with identical >53-bit uint64 sourceIdentity
    const req2 = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const recv2 = await startMachineDirectFetchReceiver({ tempPath, request: req2 });
    expect(recv2).not.toBeNull();
    const sock2 = connect({ host: recv2!.candidates[0]!.host, port: recv2!.candidates[0]!.port });
    await new Promise<void>((resolve, reject) => { sock2.once('connect', resolve); sock2.once('error', reject); });
    const th2 = validateMachineDirectTargetHello(await readJsonLine(sock2))!;
    expect(th2.resumeOffset).toBe(3);
    const sn2 = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
    sock2.write(`${JSON.stringify({
      type: MACHINE_DIRECT_HANDSHAKE_MSG.SOURCE_HELLO,
      requestId: req2.requestId,
      nonce: sn2,
      proof: createMachineDirectProof(req2.capability, 'source', req2.requestId, th2.nonce, sn2, 3),
    })}\n`);
    const key2 = deriveMachineDirectTransferKey(req2.capability, th2.nonce, sn2, req2.requestId);
    sock2.write(encryptMachineDirectFrame(
      key2,
      req2.requestId,
      0n,
      Buffer.concat([
        Buffer.from([MACHINE_DIRECT_FRAME_TYPE.START]),
        Buffer.from(JSON.stringify({ size: 6, originalName: 'ntfs.bin', sourceIdentity: ntfsIdentity, resumeOffset: 3 })),
      ]),
    ));
    sock2.write(encryptMachineDirectFrame(
      key2,
      req2.requestId,
      1n,
      Buffer.concat([Buffer.from([MACHINE_DIRECT_FRAME_TYPE.DATA]), Buffer.from('def')]),
    ));
    const finish = Buffer.alloc(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.FINISH_FRAME_PLAINTEXT_BYTES);
    finish[0] = MACHINE_DIRECT_FRAME_TYPE.FINISH;
    finish.writeBigUInt64BE(6n, 1);
    sock2.end(encryptMachineDirectFrame(key2, req2.requestId, 2n, finish));
    const completedStart = await recv2!.completion;
    expect(completedStart.sourceIdentity).toEqual(ntfsIdentity);
    await expect(readFile(tempPath, 'utf8')).resolves.toBe('abcdef');
    recv2!.close();
  });

  it('rejects same-length source mutation during accept/before START and mid-stream without splicing mixed bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-machine-fetch-splice-'));
    cleanup.push(dir);
    const sourcePath = join(dir, 'source.bin');
    const tempPath = join(dir, '.dest.part');

    // 1. Pre-START same-length overwrite after open/before handshake completes
    await writeFile(sourcePath, 'AAAAAA');
    const initialStat = await stat(sourcePath);
    await writeFile(tempPath, 'AAA');
    await bindMachineFetchResumeIdentity(tempPath, {
      size: initialStat.size,
      mtimeMs: initialStat.mtimeMs,
      device: initialStat.dev,
      inode: initialStat.ino,
    });

    const req1 = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    let sawStartOrFinish1 = false;
    const preStartServer = createServer((socket) => {
      void (async () => {
        await writeFile(sourcePath, 'BBBBBB');
        const nextDate = new Date(initialStat.mtimeMs + 2_000);
        await utimes(sourcePath, nextDate, nextDate);
        const targetNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
        socket.write(`${JSON.stringify({
          type: MACHINE_DIRECT_HANDSHAKE_MSG.TARGET_HELLO,
          requestId: req1.requestId,
          nonce: targetNonce,
          proof: createMachineDirectProof(req1.capability, 'target', req1.requestId, targetNonce, undefined, 3),
          resumeOffset: 3,
        })}\n`);
        await readJsonLine(socket);
        // Any encrypted bytes after source_hello would mean START/FINISH leaked
        await new Promise<void>((resolve) => {
          socket.on('data', () => { sawStartOrFinish1 = true; });
          socket.once('end', resolve);
          socket.once('close', resolve);
        });
      })();
    });
    servers.push(preStartServer);
    await new Promise<void>((resolve, reject) => { preStartServer.once('error', reject); preStartServer.listen({ host: '0.0.0.0', port: 0 }, resolve); });
    const port1 = (preStartServer.address() as { port: number }).port;
    const res1 = await sendMachineDirectFetch({
      ...req1,
      sourcePath,
      candidates: [{ host: privateIpv4Host(), port: port1 }],
    });
    expect(res1).toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_ERROR,
      requestId: req1.requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.SOURCE_INVALID,
    });
    expect(sawStartOrFinish1).toBe(false);

    // 2. Mid-stream same-length overwrite between START and FINISH must fail with source_invalid and withhold FINISH
    const largeInitial = Buffer.alloc(200_000, 'A');
    await writeFile(sourcePath, largeInitial);
    const largeStat = await stat(sourcePath);
    const req2 = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: randomBytes(24).toString('base64url'),
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    let mutatedMidStream = false;
    let receivedFrames = 0;
    let resolveMutationDone!: () => void;
    let rejectMutationDone!: (error: unknown) => void;
    const mutationDone = new Promise<void>((resolve, reject) => {
      resolveMutationDone = resolve;
      rejectMutationDone = reject;
    });
    const mutationDoneWithTimeout = () => Promise.race([
      mutationDone,
      new Promise<void>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('mid-stream mutation timed out')), 5_000);
        timer.unref?.();
      }),
    ]);
    const midStreamServer = createServer((socket) => {
      void (async () => {
        const targetNonce = randomBytes(MACHINE_DIRECT_FILE_TRANSFER_LIMITS.NONCE_BYTES).toString('base64url');
        socket.write(`${JSON.stringify({
          type: MACHINE_DIRECT_HANDSHAKE_MSG.TARGET_HELLO,
          requestId: req2.requestId,
          nonce: targetNonce,
          proof: createMachineDirectProof(req2.capability, 'target', req2.requestId, targetNonce, undefined, 0),
        })}\n`);
        await readJsonLine(socket);
        socket.on('data', () => {
          receivedFrames += 1;
          if (!mutatedMidStream) {
            mutatedMidStream = true;
            socket.pause();
            void (async () => {
              try {
                await writeFile(sourcePath, Buffer.alloc(200_000, 'B'));
                const nextDate = new Date(largeStat.mtimeMs + 2_000);
                await utimes(sourcePath, nextDate, nextDate);
                resolveMutationDone();
              } catch (error) {
                rejectMutationDone(error);
              } finally {
                socket.resume();
              }
            })();
          }
        });
      })();
    });
    servers.push(midStreamServer);
    await new Promise<void>((resolve, reject) => { midStreamServer.once('error', reject); midStreamServer.listen({ host: '0.0.0.0', port: 0 }, resolve); });
    const port2 = (midStreamServer.address() as { port: number }).port;
    const probeHandle = await open(sourcePath, 'r');
    const fileHandleProto = Object.getPrototypeOf(probeHandle) as { stat: FileHandle['stat'] };
    await probeHandle.close();
    const originalStat = fileHandleProto.stat;
    const targetIno = BigInt(largeStat.ino);
    let targetHandle: FileHandle | null = null;
    let targetBigintCalls = 0;
    // Deterministically wait for the peer-triggered mid-stream overwrite before the sender's
    // post-DATA/pre-FINISH stat check so fast loopback kernel buffers cannot race past it.
    fileHandleProto.stat = async function (this: FileHandle, options?: Parameters<FileHandle['stat']>[0]) {
      const isBigint = Boolean(options && typeof options === 'object' && options.bigint);
      if (this === targetHandle && targetBigintCalls >= 2) {
        await mutationDoneWithTimeout();
      }
      const result = await originalStat.call(this, options as never);
      if (isBigint) {
        const ino = (result as { ino?: bigint }).ino;
        if (targetHandle === null && ino === targetIno) {
          targetHandle = this;
          targetBigintCalls = 1;
        } else if (this === targetHandle) {
          targetBigintCalls += 1;
        }
      }
      return result;
    } as FileHandle['stat'];
    let res2: Awaited<ReturnType<typeof sendMachineDirectFetch>>;
    try {
      res2 = await sendMachineDirectFetch({
        ...req2,
        sourcePath,
        candidates: [{ host: privateIpv4Host(), port: port2 }],
      });
    } finally {
      fileHandleProto.stat = originalStat;
    }
    expect(mutatedMidStream).toBe(true);
    expect(receivedFrames).toBeGreaterThan(0);
    expect(res2).toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_ERROR,
      requestId: req2.requestId,
      error: MACHINE_DIRECT_FILE_TRANSFER_ERROR.SOURCE_INVALID,
    });
  });
});
