import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEMORY_MCP_SESSION_CREATE_HOOK_PATH,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import { QUICK_COLLAB_ADD_APPROVAL_LIMITS } from '../../shared/quick-collab-approvals.js';
import { SESSION_IDENTITY_SESSION_MAX_CHARS } from '../../shared/session-identity.js';
import {
  SESSION_CREATE_HOOK_MAX_BODY_BYTES,
  SESSION_CREATE_KINDS,
} from '../../shared/session-mcp-control.js';
import { startHookServer } from '../../src/daemon/hook-server.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';

describe('session_create hook body budget & shared code-point validation', () => {
  let closeHook: (() => Promise<void>) | null = null;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (closeHook) {
      await closeHook();
      closeHook = null;
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('accepts long CJK (>16 KiB) and 100k emoji identities over real HookServer and rejects >budget with 413', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-hook-budget-'));
    const createSpy = vi.fn(async (_caller: string, req: { kind?: string; identity?: string }) => ({
      ok: true as const,
      kind: req.kind === SESSION_CREATE_KINDS.SUB ? SESSION_CREATE_KINDS.SUB : SESSION_CREATE_KINDS.MAIN,
      sessionName: 'deck_sub_budgettest',
      projectName: 'alpha',
      projectDir: '/workspace/alpha',
      agentType: 'claude-code-sdk',
      label: null,
      identityApplied: Boolean(req.identity),
    }));
    const started = await startHookServer(vi.fn(), {
      stateDir: tempDir,
      createSession: createSpy,
    });
    closeHook = () => new Promise<void>((resolve) => started.server.close(() => resolve()));

    const postCreate = (payload: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${started.port}${MEMORY_MCP_SESSION_CREATE_HOOK_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-imcodes-session': 'deck_alpha_brain' },
        body: JSON.stringify(payload),
      });

    // 1. 10,000 CJK chars = 30,000 UTF-8 bytes (> old 16 KiB limit) -> accepted!
    const cjkIdentity = '测'.repeat(10_000);
    expect(Buffer.byteLength(cjkIdentity, 'utf8')).toBeGreaterThan(16 * 1024);
    const cjkRes = await postCreate({
      from: 'deck_alpha_brain',
      kind: SESSION_CREATE_KINDS.SUB,
      identity: cjkIdentity,
    });
    expect(cjkRes.status).toBe(200);
    expect(createSpy).toHaveBeenLastCalledWith(
      'deck_alpha_brain',
      expect.objectContaining({ kind: SESSION_CREATE_KINDS.SUB, identity: cjkIdentity }),
    );

    // 2. 100,000 emoji code points = 400,000 UTF-8 bytes (exact SESSION_IDENTITY_SESSION_MAX_CHARS limit) -> accepted!
    const emojiIdentity = '😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS);
    expect(Buffer.byteLength(emojiIdentity, 'utf8')).toBe(400_000);
    const emojiRes = await postCreate({
      from: 'deck_alpha_brain',
      kind: SESSION_CREATE_KINDS.SUB,
      identity: emojiIdentity,
    });
    expect(emojiRes.status).toBe(200);

    // 3. Oversized body strictly exceeding SESSION_CREATE_HOOK_MAX_BODY_BYTES -> 413.
    const hugeRes = await postCreate({
      from: 'deck_alpha_brain',
      kind: SESSION_CREATE_KINDS.SUB,
      identity: 'a'.repeat(SESSION_CREATE_HOOK_MAX_BODY_BYTES + 100),
    });
    expect(hugeRes.status).toBe(413);
  });

  it('validates session_create.identity and quick_collab_add.reason by Unicode code points in live MCP Zod schemas', async () => {
    const createSpy = vi.fn(async (req: { kind?: string; identity?: string }) => ({
      ok: true as const,
      kind: SESSION_CREATE_KINDS.SUB,
      sessionName: 'deck_sub_cp',
      projectName: 'alpha',
      projectDir: '/workspace/alpha',
      agentType: 'claude-code-sdk',
      label: null,
      identityApplied: Boolean(req.identity),
    }));
    const addSpy = vi.fn(async () => ({
      agent: { id: 'qca_1' } as never,
      duplicated: false,
      count: 1,
    }));
    const caller: McpRuntimeCaller = {
      userId: 'u1',
      sessionName: 'deck_alpha_brain',
      projectName: 'alpha',
    };
    const server = createMemoryMcpServer(
      caller,
      {
        createSession: createSpy,
        quickCollabDeps: { add: addSpy },
      },
      {},
      {},
      { toolCatalogMode: 'static_full' },
    );
    const client = new Client({ name: 'cp-boundary-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      // 100,000 emoji = 200,000 UTF-16 code units, EXACTLY 100,000 Unicode code points -> accepted!
      const exactIdentity = '😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS);
      expect(exactIdentity.length).toBe(200_000);
      const okCreate = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
        arguments: { kind: SESSION_CREATE_KINDS.SUB, identity: exactIdentity },
      });
      expect(okCreate.isError).not.toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);

      const overCreate = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
        arguments: { kind: SESSION_CREATE_KINDS.SUB, identity: `${exactIdentity}a` },
      });
      expect(overCreate.isError).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);

      const blankCreate = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
        arguments: { kind: SESSION_CREATE_KINDS.SUB, identity: '   ' },
      });
      expect(blankCreate.isError).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);

      // 240 emoji = 480 UTF-16 code units, EXACTLY 240 Unicode code points -> accepted!
      const exactReason = '😀'.repeat(QUICK_COLLAB_ADD_APPROVAL_LIMITS.MAX_REASON_CHARS);
      expect(exactReason.length).toBe(480);
      const okAdd = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD,
        arguments: { targetSessionKey: 'deck_ops_brain', reason: exactReason },
      });
      expect(okAdd.isError).not.toBe(true);
      expect(addSpy).toHaveBeenCalledTimes(1);

      const overAdd = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD,
        arguments: { targetSessionKey: 'deck_ops_brain', reason: `${exactReason}a` },
      });
      expect(overAdd.isError).toBe(true);
      expect(addSpy).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });
});
