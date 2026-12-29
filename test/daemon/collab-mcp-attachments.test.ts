import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMcpServer, type MemoryMcpToolDeps } from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { COLLAB_ERRORS, COLLAB_LIMITS } from '../../shared/cross-server-collab.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

async function connectDynamicClient(caller: McpRuntimeCaller, toolDeps: MemoryMcpToolDeps) {
  const server = createMemoryMcpServer(caller, toolDeps, {}, {}, { toolCatalogMode: 'dynamic' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'collab-attach-test', version: '1.0.0' });
  await server.connect(st);
  await client.connect(ct);
  return { server, client };
}

describe('collab_send attachment auto-relay integration', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    vi.restoreAllMocks();
  });

  it('keeps plain text zero-overhead, relays #1 + files[] with bound targetServerId and authority, and rejects post-rewrite overflow', async () => {
    const dir = makeTempDir('collab-mcp-attach-');
    const shotPath = join(dir, 'shot.png');
    const extraPath = join(dir, 'extra.png');
    const missingPath = join(dir, 'missing.png');
    writeFileSync(shotPath, 'shot-bytes');
    writeFileSync(extraPath, 'extra-bytes');

    const sentFiles: Array<{ targetServerId: string; sourcePath: string; sharedMachineAuthority?: string }> = [];
    const postedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const targetsResponse = [{ serverId: 'srv-mini-1', serverName: 'mac-mini' }];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/collab/targets')) {
        return new Response(JSON.stringify({
          ok: true,
          sameProjectOnly: false,
          filterProject: null,
          servers: targetsResponse.map((s) => ({
            ...s,
            online: true,
            lastHeartbeatAt: 1700000000000,
            matchesProject: true,
            sessions: [],
          })),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/collab/messages')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postedRequests.push({ url, body });
        return new Response(JSON.stringify({
          ok: true,
          status: 'dispatched',
          messageId: `msg-${postedRequests.length}`,
          correlationId: 'corr-relay',
          toServerId: 'srv-mini-1',
          toSession: 'deck_codedeck_brain',
        }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const { server, client } = await connectDynamicClient(
      { sessionName: 'deck_laptop_brain', projectName: 'codedeck' },
      {
        nodeRole: NODE_ROLE.FULL,
        collabDeps: {
          sendFileToMachine: vi.fn(async (opts) => {
            sentFiles.push({
              targetServerId: opts.targetServerId,
              sourcePath: opts.sourcePath,
              sharedMachineAuthority: opts.sharedMachineAuthority,
            });
            const name = opts.sourcePath.endsWith('shot.png') ? 'shot.png' : 'extra.png';
            return {
              size: 10,
              attachmentId: `att-${name}`,
              transport: 'direct' as const,
              remotePath: `/remote/.imcodes/uploads/att-${name}/${name}`,
            };
          }),
          clientDeps: {
            loadCredential: async () => ({ serverUrl: 'https://app.example.invalid', serverId: 'srv-laptop', token: 'tok-src' }),
            loadSharedMachineAuthority: async () => 'turn-auth-xyz',
            fetchImpl: fetchMock as unknown as typeof fetch,
          },
        },
      },
    );

    await client.callTool({ name: 'mcp_tool_search', arguments: { query: 'group:collab' } });

    // 1. Plain text -> zero extra calls, no relayedAttachments/failedAttachments fields.
    const plainRes = await client.callTool({
      name: 'collab_send',
      arguments: { targetServer: 'mac-mini', message: 'plain hello' },
    });
    expect(plainRes.isError).toBeFalsy();
    const plainParsed = JSON.parse((plainRes.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    expect(plainParsed).not.toHaveProperty('relayedAttachments');
    expect(plainParsed).not.toHaveProperty('failedAttachments');
    expect(sentFiles).toHaveLength(0);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/api/collab/targets'))).toHaveLength(0);

    // 2. Body #1:(/path) + explicit files[] (with duplicate + missing) resolves name live, forwards authority,
    // and binds POST body.targetServerId to srv-mini-1 even on participant turns (where query ?serverId= is source).
    const relayRes = await client.callTool({
      name: 'collab_send',
      arguments: {
        targetServer: 'mac-mini',
        message: `See #1:(${shotPath}) and #2:(${missingPath})`,
        files: [shotPath, extraPath],
      },
    });
    expect(relayRes.isError).toBeFalsy();
    const relayParsed = JSON.parse((relayRes.content as Array<{ text: string }>)[0]!.text) as {
      relayedAttachments?: Array<{ remotePath: string }>;
      failedAttachments?: Array<{ sourcePath: string }>;
    };
    expect(sentFiles).toEqual([
      { targetServerId: 'srv-mini-1', sourcePath: shotPath, sharedMachineAuthority: 'turn-auth-xyz' },
      { targetServerId: 'srv-mini-1', sourcePath: extraPath, sharedMachineAuthority: 'turn-auth-xyz' },
    ]);
    expect(postedRequests[1]?.url).toContain('?serverId=srv-laptop');
    expect(postedRequests[1]?.body.targetServerId).toBe('srv-mini-1');
    expect(postedRequests[1]?.body.message).toBe(
      `#3:(/remote/.imcodes/uploads/att-extra.png/extra.png)\n\nSee #1:(/remote/.imcodes/uploads/att-shot.png/shot.png) and #2:(${missingPath})`,
    );
    expect(relayParsed.relayedAttachments).toHaveLength(2);
    expect(relayParsed.failedAttachments).toHaveLength(1);
    expect(relayParsed.failedAttachments![0]?.sourcePath).toBe(missingPath);

    // 3. Post-rewrite message exceeding MAX_BODY_BYTES returns explicit validation error instead of truncating.
    const hugeBase = 'x'.repeat(COLLAB_LIMITS.MAX_BODY_BYTES - 10);
    const overflowRes = await client.callTool({
      name: 'collab_send',
      arguments: { targetServer: 'mac-mini', message: hugeBase, files: [shotPath] },
    });
    expect(overflowRes.isError).toBe(true);
    expect(JSON.parse((overflowRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      status: 'error',
      reason: 'validation_failed',
    });

    await client.close();
    await server.close();
  });

  it('counterexample (P0 #2): never splits attachments and body across renamed or ambiguous cached server names', async () => {
    const dir = makeTempDir('collab-mcp-rebind-');
    const shotPath = join(dir, 'shot.png');
    writeFileSync(shotPath, 'img-bytes');

    const sentTargetIds: string[] = [];
    const postedBodies: Array<Record<string, unknown>> = [];
    let liveTargets: Array<{ serverId: string; serverName: string }> = [
      { serverId: 'srv-old-a', serverName: 'mini' },
    ];
    let rejectTargetMismatchOnPost = false;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/collab/targets')) {
        const isFiltered = url.includes('sameProjectOnly=true');
        const list = isFiltered ? [liveTargets[0]!] : liveTargets;
        return new Response(JSON.stringify({
          ok: true,
          sameProjectOnly: isFiltered,
          filterProject: isFiltered ? 'codedeck' : null,
          servers: list.map((s) => ({
            ...s,
            online: true,
            lastHeartbeatAt: 1700000000000,
            matchesProject: true,
            sessions: [],
          })),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/collab/messages')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postedBodies.push(body);
        if (rejectTargetMismatchOnPost) {
          return new Response(JSON.stringify({
            error: COLLAB_ERRORS.INVALID_REQUEST,
            message: 'targetServer does not match targetServerId',
          }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        if (liveTargets.length > 1 && !body.targetServerId) {
          return new Response(JSON.stringify({
            error: COLLAB_ERRORS.TARGET_AMBIGUOUS,
            message: 'Multiple servers named mini',
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          ok: true,
          status: 'dispatched',
          messageId: `msg-${postedBodies.length}`,
          correlationId: 'corr-rebind',
          toServerId: String(body.targetServerId ?? liveTargets[0]!.serverId),
          toSession: 'deck_codedeck_brain',
        }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const { server, client } = await connectDynamicClient(
      { sessionName: 'deck_laptop_brain', projectName: 'codedeck' },
      {
        nodeRole: NODE_ROLE.FULL,
        collabDeps: {
          sendFileToMachine: vi.fn(async (opts) => {
            sentTargetIds.push(opts.targetServerId);
            return {
              size: 9,
              attachmentId: `att-${opts.targetServerId}`,
              transport: 'direct' as const,
              remotePath: `/remote-${opts.targetServerId}/shot.png`,
            };
          }),
          clientDeps: {
            loadCredential: async () => ({ serverUrl: 'https://app.example.invalid', serverId: 'srv-laptop', token: 'tok-src' }),
            fetchImpl: fetchMock as unknown as typeof fetch,
          },
        },
      },
    );

    await client.callTool({ name: 'mcp_tool_search', arguments: { query: 'group:collab' } });

    // Seed cache with mini -> srv-old-a via filtered collab_list_targets.
    await client.callTool({ name: 'collab_list_targets', arguments: {} });

    // 1. A is renamed away and B takes name "mini": live lookup MUST route both file and message to srv-new-b.
    liveTargets = [{ serverId: 'srv-new-b', serverName: 'mini' }];
    const renamedRes = await client.callTool({
      name: 'collab_send',
      arguments: { targetServer: 'mini', message: `Renamed #1:(${shotPath})` },
    });
    expect(renamedRes.isError).toBeFalsy();
    expect(sentTargetIds).toEqual(['srv-new-b']);
    expect(postedBodies[0]).toMatchObject({
      targetServer: 'mini',
      targetServerId: 'srv-new-b',
      message: 'Renamed #1:(/remote-srv-new-b/shot.png)',
    });

    // 2. Filtered cache has one "mini", but live directory has two: MUST skip upload and return machine_ambiguous.
    liveTargets = [
      { serverId: 'srv-dup-1', serverName: 'mini' },
      { serverId: 'srv-dup-2', serverName: 'mini' },
    ];
    await client.callTool({ name: 'collab_list_targets', arguments: {} }); // caches srv-dup-1 from filtered list
    const ambigRes = await client.callTool({
      name: 'collab_send',
      arguments: { targetServer: 'mini', message: `Ambig #1:(${shotPath})` },
    });
    expect(ambigRes.isError).toBe(true);
    expect(sentTargetIds).toEqual(['srv-new-b']); // zero extra uploads
    expect(JSON.parse((ambigRes.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      status: 'error',
      reason: 'machine_ambiguous',
    });

    // 3. Name changes AFTER upload succeeds and BEFORE POST /messages: MUST NOT clear targetServerId and retry onto B.
    liveTargets = [{ serverId: 'srv-a', serverName: 'mini' }];
    rejectTargetMismatchOnPost = true;
    const beforePostCount = postedBodies.length;
    const raceRes = await client.callTool({
      name: 'collab_send',
      arguments: { targetServer: 'mini', message: `Race #1:(${shotPath})` },
    });
    expect(raceRes.isError).toBe(true);
    expect(sentTargetIds).toEqual(['srv-new-b', 'srv-a']);
    // Only ONE POST attempted (bound strictly to srv-a); no unbound retry!
    expect(postedBodies.length).toBe(beforePostCount + 1);
    expect(postedBodies[beforePostCount]?.targetServerId).toBe('srv-a');

    await client.close();
    await server.close();
  });
});
