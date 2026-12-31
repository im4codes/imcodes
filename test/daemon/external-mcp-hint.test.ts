import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_MCP_EXTENSIONS_TAG,
  EXTERNAL_MCP_HINT_CACHE_TTL_MS,
  EXTERNAL_MCP_HINT_MAX_CHARS,
  EXTERNAL_MCP_HINT_MAX_GROUPS,
  EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP,
  EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS,
  EXTERNAL_MCP_UNGROUPED_GROUP_ID,
  STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER,
  buildExternalMcpExtensionsHintCatalog,
  buildExternalMcpExtensionsHintText,
} from '../../shared/external-mcp-hint.js';
import { extractCleanMessagePreviewText } from '../../shared/pc-voice-global.js';
import { matchSingleWrappedBody } from '../../src/agent/agy-foreground-matching.js';
import {
  __clearExternalMcpHintCacheForTests,
  buildExpectedExternalMcpExtensionsBinding,
  computeExternalMcpHintAuthorityDigest,
  fetchTurnScopedExternalMcpHint,
  invalidateExternalMcpHintCache,
  reconcileExternalMcpHintDecision,
} from '../../src/daemon/external-mcp-catalog-hint.js';
import {
  __resetSharedMemoryAclStateForTests,
  invalidateSharedMemoryAcl,
} from '../../src/daemon/shared-context-acl-state.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../shared/shared-machine-authority.js';
import {
  configureSharedContextRuntime,
} from '../../src/context/shared-context-runtime.js';
import { buildTransportStartupMemory } from '../../src/agent/runtime-context-bootstrap.js';
import {
  buildProviderContextPayload,
  composeStartupMemoryArtifact,
  dispatchSharedContextSend,
  stripUnauthorizedCloudSkillDocs,
  stripUnauthorizedExternalMcpExtensions,
} from '../../src/agent/transport-runtime-assembly.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';
import type { RemoteMcpExtensionCatalogResponse } from '../../shared/mcp-extensions.js';
import { isMemoryDaemonEnabled, setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';

const mockProvider: TransportProvider = {
  id: 'mock-provider',
  connectionMode: 'sdk',
  capabilities: {
    streaming: true,
    multiTurn: true,
    toolCalls: true,
    cancel: true,
    resume: false,
    contextSupport: 'full-normalized-context-injection',
  },
  isConnected: () => true,
  send: async () => {},
  createSession: async () => 'sid-1',
  endSession: async () => {},
  onDelta: () => () => {},
  onComplete: () => () => {},
  onError: () => () => {},
};

const sampleRawCatalog: RemoteMcpExtensionCatalogResponse = {
  groups: [
    { id: 'alpha_ops', summary: 'Alpha operations <script>[alert]</script>\nline2', aliases: ['alpha'] },
  ],
  tools: [
    {
      name: 'alpha_status',
      groupId: 'alpha_ops',
      description: 'Read alpha status',
      inputSchema: { type: 'object', properties: {} },
      targetMachines: [
        { serverId: 'srv-a', nodeId: '1000000001', name: 'Node A', sourceId: 'src-a' },
        { serverId: 'srv-b', nodeId: '1000000002', sourceId: 'src-b' },
      ],
    },
    {
      name: 'alpha_status', // duplicate name should dedupe in count
      groupId: 'alpha_ops',
      description: 'Read alpha status duplicate',
      inputSchema: { type: 'object', properties: {} },
      targetMachines: [
        { serverId: 'srv-a', nodeId: '1000000001', name: 'Node A', sourceId: 'src-a' },
      ],
    },
    {
      name: 'alpha_restart',
      groupId: 'alpha_ops',
      description: 'Restart alpha',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'loose_tool',
      groupId: '',
      description: 'Ungrouped tool',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
};

afterEach(() => {
  __clearExternalMcpHintCacheForTests();
  __resetSharedMemoryAclStateForTests();
  configureSharedContextRuntime(null);
  setMemoryDaemonEnabled(true);
  vi.restoreAllMocks();
});

describe('shared/external-mcp-hint', () => {
  it('groups tools, deduplicates names, aggregates target hosts + server-hosted flag, and sanitizes summaries', () => {
    const hint = buildExternalMcpExtensionsHintCatalog(sampleRawCatalog);
    expect(hint.totalGroups).toBe(2);
    expect(hint.totalTools).toBe(3);
    expect(hint.truncated).toBe(false);

    const alpha = hint.groups.find((g) => g.id === 'alpha_ops')!;
    expect(alpha.toolCount).toBe(2);
    expect(alpha.serverHosted).toBe(true);
    expect(alpha.targetMachines).toHaveLength(2);
    expect(alpha.summary).not.toMatch(/[<>[\]\n]/);

    const ungrouped = hint.groups.find((g) => g.id === EXTERNAL_MCP_UNGROUPED_GROUP_ID)!;
    expect(ungrouped.toolCount).toBe(1);

    const text = buildExternalMcpExtensionsHintText(hint);
    expect(text).toContain(STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER);
    expect(text).toContain(`<${EXTERNAL_MCP_EXTENSIONS_TAG} advisory="true">`);
    expect(text).toContain('group:alpha_ops (2 tools) on [server], 1000000002, Node A (1000000001)');
    expect(text).toContain(`group:${EXTERNAL_MCP_UNGROUPED_GROUP_ID} (1 tool) on [server]`);
    expect(text).toContain('call_mcp_tool');
    expect(text).toContain(`</${EXTERNAL_MCP_EXTENSIONS_TAG}>`);
  });

  it('bounds large catalogs deterministically within max groups, machines, summary, and char budget', () => {
    const manyTools = Array.from({ length: EXTERNAL_MCP_HINT_MAX_GROUPS + 10 }, (_, idx) => ({
      name: `tool_${idx}`,
      groupId: `grp_${String(idx).padStart(2, '0')}`,
      groupSummary: `Summary ${idx} ${'x'.repeat(EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS * 2)}`,
      description: 'desc',
      inputSchema: { type: 'object', properties: {} },
      targetMachines: Array.from({ length: EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP + 4 }, (__, mIdx) => ({
        serverId: `srv-${idx}-${mIdx}`,
        nodeId: String(2_000_000_000 + mIdx),
        name: `Host-${mIdx}-Long-Label-Name`,
        sourceId: `src-${mIdx}`,
      })),
    }));

    const hint = buildExternalMcpExtensionsHintCatalog({ groups: [], tools: manyTools });
    expect(hint.groups.length).toBe(EXTERNAL_MCP_HINT_MAX_GROUPS);
    expect(hint.totalGroups).toBe(EXTERNAL_MCP_HINT_MAX_GROUPS + 10);
    expect(hint.truncated).toBe(true);
    expect(hint.groups[0]!.targetMachines.length).toBe(EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP);
    expect(hint.groups[0]!.machinesTruncated).toBe(true);
    expect(hint.groups[0]!.summary.length).toBeLessThanOrEqual(EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS);

    const text = buildExternalMcpExtensionsHintText(hint);
    expect(text.length).toBeLessThanOrEqual(EXTERNAL_MCP_HINT_MAX_CHARS);
    expect(text).toContain('more group');
    expect(text).toContain(`</${EXTERNAL_MCP_EXTENSIONS_TAG}>`);
  });

  it('returns empty string for empty catalog normally and revocation notice when replacePrevious=true', () => {
    const empty = buildExternalMcpExtensionsHintCatalog({ groups: [], tools: [] });
    expect(buildExternalMcpExtensionsHintText(empty)).toBe('');
    const revoked = buildExternalMcpExtensionsHintText(empty, { replacePrevious: true });
    expect(revoked).toContain('empty or inaccessible');
    expect(revoked).toContain(`</${EXTERNAL_MCP_EXTENSIONS_TAG}>`);
  });

  it('strips full <external-mcp-extensions> block including header in voice preview and AGY foreground matching', () => {
    const hintText = buildExternalMcpExtensionsHintText(buildExternalMcpExtensionsHintCatalog(sampleRawCatalog));
    const preview = extractCleanMessagePreviewText(`${hintText}\n\nCheck status please`);
    expect(preview).toBe('Check status please');

    // Standalone literal header text without adjacent tag must be preserved.
    const standalone = extractCleanMessagePreviewText(`${STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER}\nUser note`);
    expect(standalone).toContain('External MCP extensions');
    expect(standalone).toContain('User note');

    const truncated = extractCleanMessagePreviewText('<external-mcp-extensions advisory="true">\n- group:alpha');
    expect(truncated).toBe('');

    const matched = matchSingleWrappedBody(
      `<USER_REQUEST>\n${hintText}\n\nRun diagnostics now\n</USER_REQUEST>`,
      [{ text: 'Run diagnostics now' }],
    );
    expect(matched).toBeDefined();
  });
});

describe('external-mcp-catalog-hint fetch & reconciliation', () => {
  it('partitions TTL cache by actor/authorityDigest, sends server auth headers, and enforces mixed/participant authority', async () => {
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-main',
      token: 'owner-tok',
    });
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const sma = headers.get(SHARED_MACHINE_AUTHORITY_HEADER);
      const tools = sma === 'sma-user-b'
        ? [{ name: 'b_tool', groupId: 'b_group', description: 'b', inputSchema: { type: 'object' } }]
        : sampleRawCatalog.tools;
      return new Response(JSON.stringify({ groups: sampleRawCatalog.groups, tools }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    let nowMs = 10_000;
    const owner1 = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'owner', authority: null },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });
    const owner2 = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'owner', authority: null },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs + 1_000,
    });
    expect(owner1.catalog?.totalGroups).toBe(2);
    expect(owner2.catalog?.totalGroups).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/mcp/extensions?serverId=srv-main');

    // Participant with different authority gets a separate cache partition
    const partB = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'participant', authority: 'sma-user-b' },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs + 1_000,
    });
    expect(partB.catalog?.groups.map((g) => g.id)).toEqual(['b_group']);
    expect(partB.binding?.actorKind).toBe('participant');
    expect(partB.binding?.authorityDigest).toBe(computeExternalMcpHintAuthorityDigest('sma-user-b'));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Mixed and missing participant authority fail closed without network call
    const mixed = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'mixed', authority: null },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const noSma = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'participant', authority: null },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(mixed.catalog).toBeNull();
    expect(noSma.catalog).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // TTL expiry refetches
    nowMs += EXTERNAL_MCP_HINT_CACHE_TTL_MS + 1;
    await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'owner', authority: null },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fails open to null on 404/error/timeout/ACL-invalidation-mid-flight (never caching or revoking)', async () => {
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-main',
      token: 'owner-tok',
    });

    // 404
    const notFound = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'owner', authority: null },
      fetchImpl: (async () => new Response('missing', { status: 404 })) as unknown as typeof fetch,
    });
    expect(notFound.catalog).toBeNull();

    // Authority invalidation response
    const authInvalid = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'participant', authority: 'sma-expired' },
      fetchImpl: (async () => new Response(JSON.stringify({ reason: TURN_AUTHORITY_INVALIDATED_REASON }), {
        status: 403,
        headers: { [AUTHORITY_DENIAL_HEADER]: TURN_AUTHORITY_INVALIDATED_REASON },
      })) as unknown as typeof fetch,
    });
    expect(authInvalid.catalog).toBeNull();

    // Timeout
    const timedOut = await fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'owner', authority: null },
      timeoutMs: 50,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch,
    });
    expect(timedOut.catalog).toBeNull();

    // ACL invalidated mid-flight
    let releaseFetch!: () => void;
    const midFlightPromise = fetchTurnScopedExternalMcpHint({
      turnOrigin: { state: 'owner', authority: null },
      fetchImpl: (async () => {
        await new Promise<void>((resolve) => { releaseFetch = resolve; });
        return new Response(JSON.stringify(sampleRawCatalog), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await Promise.resolve();
    invalidateSharedMemoryAcl();
    releaseFetch();
    const midFlightResult = await midFlightPromise;
    expect(midFlightResult.catalog).toBeNull();
  });

  it('reconciles delta-skip, empty revocation vs transient failure, and per-actor isolation', async () => {
    configureSharedContextRuntime({
      workerUrl: 'https://example.test',
      serverId: 'srv-main',
      token: 'owner-tok',
    });
    const deliveredByActor = new Map();
    const turnOrigin = { state: 'owner' as const, authority: null };
    const expectedBinding = buildExpectedExternalMcpExtensionsBinding(turnOrigin);
    const bootstrapCatalog = buildExternalMcpExtensionsHintCatalog(sampleRawCatalog);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(sampleRawCatalog), { status: 200 }));

    // Turn 1: reuses matching bootstrap catalog with zero extra fetch
    const t1 = await reconcileExternalMcpHintDecision({
      actorKey: 'owner',
      turnOrigin,
      serverId: 'srv-main',
      deliveredByActor,
      bootstrapCatalog,
      bootstrapBinding: expectedBinding!,
      expectedBinding,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => 1_000,
    });
    expect(t1.action).toBe('attach');
    expect(t1.replacePrevious).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    deliveredByActor.set('owner', {
      fingerprint: t1.pendingCommit!.fingerprint,
      epoch: t1.pendingCommit!.epoch,
      lastVerifiedAt: t1.pendingCommit!.verifiedAt,
      hadNonEmpty: true,
    });

    // Turn 2: within TTL -> skipped
    const t2 = await reconcileExternalMcpHintDecision({
      actorKey: 'owner',
      turnOrigin,
      serverId: 'srv-main',
      deliveredByActor,
      expectedBinding,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => 5_000,
    });
    expect(t2.action).toBe('skip');
    expect(fetchMock).not.toHaveBeenCalled();

    // Turn 3: after TTL, transient 500 -> skip (NO false revocation notice!)
    const t3 = await reconcileExternalMcpHintDecision({
      actorKey: 'owner',
      turnOrigin,
      serverId: 'srv-main',
      deliveredByActor,
      expectedBinding,
      fetchImpl: (async () => new Response('err', { status: 500 })) as unknown as typeof fetch,
      now: () => 1_000 + EXTERNAL_MCP_HINT_CACHE_TTL_MS + 1,
    });
    expect(t3.action).toBe('skip');

    // Turn 4: after TTL, valid empty catalog -> emits revocation notice
    invalidateExternalMcpHintCache('srv-main');
    const t4 = await reconcileExternalMcpHintDecision({
      actorKey: 'owner',
      turnOrigin,
      serverId: 'srv-main',
      deliveredByActor,
      expectedBinding,
      fetchImpl: (async () => new Response(JSON.stringify({ groups: [], tools: [] }), { status: 200 })) as unknown as typeof fetch,
      now: () => 1_000 + EXTERNAL_MCP_HINT_CACHE_TTL_MS + 2,
    });
    expect(t4.action).toBe('attach');
    expect(t4.replacePrevious).toBe(true);
    expect(t4.renderedText).toContain('empty or inaccessible');
  });

  it('survives standalone startup artifact (no memory, no skills, no cloud docs) and strips independently on authority mismatch', async () => {
    const prevMemory = isMemoryDaemonEnabled();
    setMemoryDaemonEnabled(false);
    try {
      const hintCatalog = buildExternalMcpExtensionsHintCatalog(sampleRawCatalog);
      const binding = { actorKind: 'owner' as const, authorityDigest: 'digest-owner' };
      const artifact = await buildTransportStartupMemory(
        { scope: 'personal', projectId: 'proj-ext-only' },
        {
          managedSkillsOnly: true,
          includeManagedSkills: false,
          includeCloudSkillDocs: false,
          externalMcpExtensionsCatalog: hintCatalog,
          externalMcpExtensionsBinding: binding,
        },
      );
      expect(artifact).toBeDefined();
      expect(artifact!.items).toEqual([]);
      expect(artifact!.injectedText).toContain(`<${EXTERNAL_MCP_EXTENSIONS_TAG} advisory="true">`);

      const payload = buildProviderContextPayload(mockProvider, {
        userMessage: 'hello',
        namespace: { scope: 'personal', projectId: 'proj-ext-only' },
        startupMemory: artifact,
        expectedExternalMcpExtensionsBinding: binding,
      });
      expect(payload.startupMemory?.injectedText).toContain('group:alpha_ops');

      const blockedPayload = buildProviderContextPayload(mockProvider, {
        userMessage: 'hello',
        namespace: { scope: 'personal', projectId: 'proj-ext-only' },
        startupMemory: artifact,
        expectedExternalMcpExtensionsBinding: { actorKind: 'participant', authorityDigest: 'other' },
      });
      expect(blockedPayload.startupMemory).toBeUndefined();

      // Independent stripping preserves sibling catalog
      const combined = {
        ...artifact!,
        cloudSkillDocsIndex: {
          docs: [{ id: 'cdoc_1', name: 'Doc 1', summary: 'Sum', shared: false }],
          foldedFolders: [],
          totalMatched: 1,
          truncated: false,
        },
        cloudSkillDocsBinding: { actorKind: 'owner' as const, authorityDigest: 'digest-owner' },
      };
      const noCloud = stripUnauthorizedCloudSkillDocs(combined);
      expect(noCloud?.externalMcpExtensionsCatalog).toBeDefined();
      expect(noCloud?.startupBaseText).toBe('');
      expect(noCloud?.injectedText).toContain(`<${EXTERNAL_MCP_EXTENSIONS_TAG} advisory="true">`);

      // Re-composing refreshed cloud docs after stripping must never bake old external MCP text into startupBaseText.
      const recomposedWithNewCloud = composeStartupMemoryArtifact({
        ...noCloud!,
        cloudSkillDocsIndex: {
          docs: [{ id: 'cdoc_2', name: 'Doc 2', summary: 'Fresh doc', shared: false }],
          foldedFolders: [],
          totalMatched: 1,
          truncated: false,
        },
        cloudSkillDocsBinding: { actorKind: 'owner' as const, authorityDigest: 'digest-owner' },
      });
      expect(recomposedWithNewCloud.startupBaseText).toBe('');
      const afterRevokeExt = stripUnauthorizedExternalMcpExtensions(recomposedWithNewCloud);
      expect(afterRevokeExt?.startupBaseText).toBe('');
      expect(afterRevokeExt?.injectedText).toContain('Doc 2');
      expect(afterRevokeExt?.injectedText).not.toContain(`<${EXTERNAL_MCP_EXTENSIONS_TAG}`);
      expect(afterRevokeExt?.injectedText).not.toContain('group:alpha_ops');

      const noExt = stripUnauthorizedExternalMcpExtensions(combined);
      expect(noExt?.cloudSkillDocsIndex).toBeDefined();
      expect(noExt?.startupBaseText).toBe('');
      expect(noExt?.injectedText).toContain('<cloud-skill-docs');
      expect(noExt?.injectedText).not.toContain(`<${EXTERNAL_MCP_EXTENSIONS_TAG}`);

      // Stripping both catalogs consecutively with missing startupBaseText returns undefined (no injectedText leak)
      const noBaseBoth = { ...combined, startupBaseText: undefined };
      const afterFirstStrip = stripUnauthorizedCloudSkillDocs(noBaseBoth);
      expect(afterFirstStrip).toBeDefined();
      expect(afterFirstStrip?.startupBaseText).toBe('');
      expect(stripUnauthorizedExternalMcpExtensions(afterFirstStrip!)).toBeUndefined();

      // Pre-send actor/ACL change strips <external-mcp-extensions> before provider.send()
      let capturedPayload: unknown;
      const sendProvider: TransportProvider = {
        ...mockProvider,
        send: async (_sid, payload) => {
          capturedPayload = payload;
        },
      };
      let callCount = 0;
      await dispatchSharedContextSend(sendProvider, 'sid-1', {
        userMessage: 'hello',
        namespace: { scope: 'personal', projectId: 'proj-ext-only' },
        startupMemory: artifact,
        expectedExternalMcpExtensionsBinding: binding,
      }, {
        resolveExternalMcpExtensionsBeforeSend: () => {
          callCount += 1;
          return { valid: false, expectedBinding: null };
        },
      });
      expect(callCount).toBeGreaterThanOrEqual(1);
      expect((capturedPayload as { startupMemory?: unknown }).startupMemory).toBeUndefined();
    } finally {
      setMemoryDaemonEnabled(prevMemory);
    }
  });
});
