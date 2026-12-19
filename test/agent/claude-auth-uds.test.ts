import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CLAUDE_CODE_MESSAGING_SOCKET,
  CLAUDE_CODE_MESSAGING_TOKEN,
  checkClaudeAuthUds,
  claudeAuthUdsEnv,
} from '../../src/agent/claude-auth-uds.js';

const SHARED_CC_SOCKS_ROOT = '/tmp/cc-socks';
let ccSocksExistedBefore = false;
let root = '';
let socketPath = '';
let server: Server | undefined;

beforeAll(async () => {
  ccSocksExistedBefore = existsSync(SHARED_CC_SOCKS_ROOT);
  // Short prefix keeps Unix socket path well within macOS sun_path 104-byte limit even with long TMPDIR.
  root = await mkdtemp(join(tmpdir(), 'imc-uds-'));
  await chmod(root, 0o700);
  socketPath = join(root, 's.sock');
});

afterEach(async () => {
  if (server) {
    const active = server;
    server = undefined;
    await new Promise<void>((resolve) => active.close(() => resolve()));
  }
  if (socketPath) await rm(socketPath, { force: true });
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  if (!ccSocksExistedBefore) {
    expect(existsSync(SHARED_CC_SOCKS_ROOT)).toBe(false);
  }
});

async function listen(response?: string, closeImmediately = false): Promise<void> {
  server = createServer((socket) => {
    socket.on('data', () => {
      if (response) socket.write(response);
      if (closeImmediately) socket.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
}

describe('Claude auth UDS context', () => {
  it('accepts the real uds address form and preserves only the UDS env', async () => {
    await listen('{"type":"auth_ok"}\n');
    const result = await checkClaudeAuthUds({
      [CLAUDE_CODE_MESSAGING_SOCKET]: `uds:${socketPath}`,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token-is-inherited-not-reused-as-a-source',
      ANTHROPIC_API_KEY: 'must-not-be-projected',
    }, { udsRoot: root });
    expect(result.reason).toBeUndefined();
    expect(result.context?.address).toBe(`uds:${socketPath}`);
    expect(claudeAuthUdsEnv({
      [CLAUDE_CODE_MESSAGING_SOCKET]: `uds:${socketPath}`,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token',
      ANTHROPIC_API_KEY: 'secret',
    }, { udsRoot: root })).toEqual({
      [CLAUDE_CODE_MESSAGING_SOCKET]: socketPath,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token',
    });
  });

  it('rejects missing, unrelated, nested, traversal, and non-socket paths', async () => {
    // Default production contract stays locked to /tmp/cc-socks/ without touching disk.
    await expect(checkClaudeAuthUds({})).resolves.toMatchObject({
      reason: `${CLAUDE_CODE_MESSAGING_SOCKET} is not set`,
    });
    await expect(checkClaudeAuthUds({ [CLAUDE_CODE_MESSAGING_SOCKET]: '/tmp/other.sock' })).resolves.toMatchObject({
      reason: 'Claude auth UDS must match uds:/tmp/cc-socks/<name>.sock',
    });
    await expect(checkClaudeAuthUds({ [CLAUDE_CODE_MESSAGING_SOCKET]: 'uds:/tmp/cc-socks/nested/x.sock' })).resolves.toMatchObject({
      reason: 'Claude auth UDS must match uds:/tmp/cc-socks/<name>.sock',
    });

    // Same path guards apply under a scoped udsRoot override.
    await expect(checkClaudeAuthUds({ [CLAUDE_CODE_MESSAGING_SOCKET]: `uds:${root}/nested/x.sock` }, { udsRoot: root })).resolves.toMatchObject({
      reason: `Claude auth UDS must match uds:${root}/<name>.sock`,
    });
    await expect(checkClaudeAuthUds({ [CLAUDE_CODE_MESSAGING_SOCKET]: `uds:${root}/../x.sock` }, { udsRoot: root })).resolves.toMatchObject({
      reason: `Claude auth UDS must match uds:${root}/<name>.sock`,
    });
    await expect(checkClaudeAuthUds({ [CLAUDE_CODE_MESSAGING_SOCKET]: `uds:${root}/missing.sock` }, { udsRoot: root })).resolves.toMatchObject({
      reason: expect.stringContaining('unavailable'),
    });
  });

  it('fails closed on invalid udsRoot overrides', async () => {
    const validEnv = {
      [CLAUDE_CODE_MESSAGING_SOCKET]: `uds:${socketPath}`,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token',
    };
    for (const badRoot of ['', '   ', 'cc-socks', '/tmp/../cc-socks', '/tmp/./cc-socks', '/', '/tmp/a\\b', 123 as unknown as string]) {
      const checked = await checkClaudeAuthUds(validEnv, { udsRoot: badRoot });
      expect(checked.context, `badRoot=${String(badRoot)}`).toBeUndefined();
      expect(checked.reason, `badRoot=${String(badRoot)}`).toContain('invalid');
      expect(claudeAuthUdsEnv(validEnv, { udsRoot: badRoot })).toEqual({});
    }
  });

  it('rejects an explicit auth error response', async () => {
    await listen('{"type":"auth_error","reason":"denied"}\n');
    const result = await checkClaudeAuthUds({
      [CLAUDE_CODE_MESSAGING_SOCKET]: socketPath,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token',
    }, { udsRoot: root });
    expect(result.context).toBeUndefined();
    expect(result.reason).toContain('handshake failed');
  });

  it('rejects silent and immediately closed sockets without an auth_ok frame', async () => {
    await listen();
    const silent = await checkClaudeAuthUds({
      [CLAUDE_CODE_MESSAGING_SOCKET]: socketPath,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token',
    }, { udsRoot: root });
    expect(silent.context).toBeUndefined();
    expect(silent.reason).toContain('handshake failed');

    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    await listen(undefined, true);
    const closed = await checkClaudeAuthUds({
      [CLAUDE_CODE_MESSAGING_SOCKET]: socketPath,
      [CLAUDE_CODE_MESSAGING_TOKEN]: 'token',
    }, { udsRoot: root });
    expect(closed.context).toBeUndefined();
    expect(closed.reason).toContain('handshake failed');
  });
});
