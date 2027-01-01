import { Hono } from 'hono';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ackPendingKnowledgeDelta,
  applyKnowledgeL0UpdateForSession,
  buildKnowledgeDocsPrefixForFreshStart,
  getKnowledgeSessionRevision,
  markAllKnowledgeSessionsDirty,
  markKnowledgeSessionDirty,
  needsKnowledgeSessionRefresh,
  peekPendingKnowledgeDelta,
  registerResumedKnowledgeSession,
  resetAllKnowledgeInjectionStatesForTests,
} from '../../src/context/knowledge-mounts-injection.js';
import {
  handleKnowledgeMountsInvalidated,
  reconcileKnowledgeSessionForTurn,
  resolveKnowledgeDocsPrefixForSession,
} from '../../src/daemon/knowledge-mounts-sync.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import * as bindFlow from '../../src/bind/bind-flow.js';
import { registerMemoryMcpTools } from '../../src/daemon/memory-mcp-tools.js';
import { searchMountedKnowledgeForMemoryTool } from '../../src/daemon/search-memory-knowledge.js';
import { runCloudDocsCli } from '../../src/cli/cloud-docs.js';
import {
  KNOWLEDGE_MOUNT_API_PATH,
  type KnowledgeL0Resolution,
} from '../../shared/knowledge-mounts.js';

function makeResolution(overrides: Partial<KnowledgeL0Resolution> = {}): KnowledgeL0Resolution {
  return {
    entries: [
      {
        kind: 'doc',
        docId: 'cdoc_1',
        name: 'Runbook.md',
        folderPath: 'Ops',
        summary: 'Core restart steps',
        scopeType: 'org_unit',
        scopeId: 'ou_1',
        shared: false,
        indexStatus: 'indexed',
        updatedAt: 100,
      },
    ],
    effectiveDocIds: ['cdoc_1'],
    effectiveDocCount: 1,
    foldedFolderCount: 0,
    inheritUserMounts: true,
    visibility: 'actor_private',
    fingerprint: 'fp_1',
    renderedBlock: '<knowledge-docs>\n</knowledge-docs>',
    estimatedTokens: 30,
    ...overrides,
  };
}

describe('knowledge mounts daemon runtime, MCP SDK surface, and cloud-docs mount CLI', () => {
  beforeEach(() => {
    resetAllKnowledgeInjectionStatesForTests();
    vi.restoreAllMocks();
  });

  it('snapshots stable prefix, sanitizes removals, isolates audience changes, and ACKs only delivered seqs', () => {
    const built = buildKnowledgeDocsPrefixForFreshStart({
      sessionId: 'deck_test_brain',
      resolution: makeResolution({ audienceDigest: 'private:u1' }),
      userId: 'u1',
      sharedSession: false,
      orgUnitAncestorIds: ['ou_1'],
      projectKey: 'repo/app',
      maxTokens: 1_000,
    });
    expect(built.prefixText).toContain('<knowledge-docs>');
    expect(built.prefixText).toContain('[CloudDoc: Runbook.md | id=cdoc_1]');
    expect(peekPendingKnowledgeDelta('deck_test_brain', { userId: 'u1', audienceDigest: 'private:u1' }).text).toBe('');

    // Mid-session update adds a folder, adds a user-scope doc, and removes cdoc_1.
    const nextRes = makeResolution({
      entries: [
        {
          kind: 'folder',
          folderId: 'f_big',
          name: '云科手册',
          accessibleDocCount: 22,
          sampleDocNames: ['A', 'B'],
          scopeType: 'org_unit',
          scopeId: 'ou_1',
          shared: false,
        },
        {
          kind: 'doc',
          docId: 'cdoc_priv',
          name: 'Private.md',
          folderPath: null,
          summary: 'Personal',
          scopeType: 'user',
          scopeId: '',
          shared: false,
          indexStatus: 'indexed',
          updatedAt: 200,
        },
      ],
      effectiveDocIds: ['cdoc_priv'],
      effectiveDocCount: 23,
      foldedFolderCount: 1,
      audienceDigest: 'private:u1',
      fingerprint: 'fp_2',
    });
    expect(applyKnowledgeL0UpdateForSession('deck_test_brain', nextRes, { ownerUserId: 'u1' })).toBe(3);

    // Switching to sharedSession WITHOUT re-resolving under the new audience MUST withhold cached deltas.
    const unverifiedSharedPeek = peekPendingKnowledgeDelta('deck_test_brain', { sharedSession: true, userId: 'u1' });
    expect(unverifiedSharedPeek.text).toBe('');
    expect(unverifiedSharedPeek.requiresReconcile).toBe(true);

    // Same-audience private peek renders sanitized removal (no old title/summary!).
    const privPeek = peekPendingKnowledgeDelta('deck_test_brain', { userId: 'u1', audienceDigest: 'private:u1' });
    expect(privPeek.text).toContain('[added] [KnowledgeBase: 云科手册 | folder=f_big | 22 docs]');
    expect(privPeek.text).toContain('Private.md');
    expect(privPeek.text).toContain('[removed] doc=cdoc_1');
    expect(privPeek.text).not.toContain('Runbook.md');

    // Partial ACK + concurrent new delta MUST NOT drop unacknowledged items.
    const firstTwo = privPeek.deliveredSeqs.slice(0, 1);
    const queuedDuringSend = applyKnowledgeL0UpdateForSession('deck_test_brain', makeResolution({
      entries: [
        ...nextRes.entries,
        {
          kind: 'doc',
          docId: 'cdoc_concurrent',
          name: 'Concurrent.md',
          folderPath: null,
          summary: 'Added while send in flight',
          scopeType: 'project',
          scopeId: 'repo/app',
          shared: false,
          indexStatus: 'indexed',
          updatedAt: 300,
        },
      ],
      effectiveDocIds: ['cdoc_priv', 'cdoc_concurrent'],
      audienceDigest: 'private:u1',
      fingerprint: 'fp_3',
    }), { ownerUserId: 'u1' });
    expect(queuedDuringSend).toBe(1);
    ackPendingKnowledgeDelta('deck_test_brain', firstTwo);
    const afterPartialAck = peekPendingKnowledgeDelta('deck_test_brain', { userId: 'u1', audienceDigest: 'private:u1' });
    expect(afterPartialAck.text).toContain('Concurrent.md');
    expect(afterPartialAck.deliveredSeqs.length).toBe(privPeek.deliveredSeqs.length); // 1 removed + 1 added

    // Audience transition to shared_common drops old queued deltas and strips user-layer entries.
    applyKnowledgeL0UpdateForSession('deck_test_brain', makeResolution({
      entries: [
        {
          kind: 'doc',
          docId: 'cdoc_shared',
          name: 'SharedGuide.md',
          folderPath: 'Shared',
          summary: 'Mutually visible',
          scopeType: 'org_unit',
          scopeId: 'ou_1',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 400,
        },
        {
          kind: 'doc',
          docId: 'cdoc_user_should_strip',
          name: 'UserLeak.md',
          folderPath: null,
          summary: 'Should not appear',
          scopeType: 'user',
          scopeId: '',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 401,
        },
      ],
      effectiveDocIds: ['cdoc_shared'],
      visibility: 'shared_common',
      audienceDigest: 'shared:abc123',
      fingerprint: 'fp_4',
    }), { ownerUserId: 'u1', sharedSession: true });
    const sharedPeek = peekPendingKnowledgeDelta('deck_test_brain', { sharedSession: true, userId: 'u1', audienceDigest: 'shared:abc123' });
    expect(sharedPeek.text).toContain('SharedGuide.md');
    expect(sharedPeek.text).not.toContain('UserLeak.md');
    expect(sharedPeek.text).not.toContain('Concurrent.md');
    expect(sharedPeek.text).not.toContain('Private.md');
    expect(sharedPeek.text).not.toContain('云科手册');

    // Fail-closed clears state and emits nothing.
    applyKnowledgeL0UpdateForSession('deck_test_brain', makeResolution({
      entries: [],
      effectiveDocIds: [],
      visibility: 'shared_common',
      audienceDigest: 'fail_closed',
      fingerprint: 'fail_closed',
    }), { ownerUserId: 'u1', sharedSession: true });
    const failPeek = peekPendingKnowledgeDelta('deck_test_brain', { sharedSession: true, userId: 'u1' });
    expect(failPeek.text).toBe('');
    expect(failPeek.requiresReconcile).toBe(true);
  });

  it('tracks resumed sessions as dirty until reconciled and marks shared sessions dirty on invalidation', () => {
    registerResumedKnowledgeSession({
      sessionId: 'deck_resumed_1',
      userId: 'u1',
      sharedSession: true,
      orgUnitAncestorIds: ['ou_1'],
      projectKey: 'repo/app',
    });
    expect(needsKnowledgeSessionRefresh('deck_resumed_1', { userId: 'u1', sharedSession: true, orgUnitAncestorIds: ['ou_1'], projectKey: 'repo/app' })).toBe(true);

    applyKnowledgeL0UpdateForSession('deck_resumed_1', makeResolution({
      visibility: 'shared_common',
      audienceDigest: 'shared:s1',
      fingerprint: 'fp_s1',
    }), { ownerUserId: 'u1', sharedSession: true, orgUnitAncestorIds: ['ou_1'], projectKey: 'repo/app' });
    expect(needsKnowledgeSessionRefresh('deck_resumed_1', { userId: 'u1', sharedSession: true, orgUnitAncestorIds: ['ou_1'], projectKey: 'repo/app' })).toBe(false);

    markAllKnowledgeSessionsDirty('u1');
    expect(needsKnowledgeSessionRefresh('deck_resumed_1', { userId: 'u1', sharedSession: true, orgUnitAncestorIds: ['ou_1'], projectKey: 'repo/app' })).toBe(true);
  });

  it('forwards sources and includeKnowledge through the real MCP SDK tool schema and defaults to [memory, knowledge, history]', async () => {
    const searchMemory = vi.fn(async () => ({ items: [{ projectionId: 'p1', projectId: 'repo/app', summary: 'hist' }] }));
    const server = new McpServer({ name: 'test-mcp', version: '1.0.0' });
    registerMemoryMcpTools(
      server,
      {
        userId: 'u1',
        serverId: 'srv_1',
        sessionName: 'deck_proj_brain',
        projectName: 'repo/app',
        namespace: { scope: 'personal', userId: 'u1', projectId: 'repo/app' },
      },
      {
        searchMemory,
        isMemoryFeatureEnabled: () => true,
        participantSearchOptions: {
          fetchImpl: vi.fn(async () => new Response(JSON.stringify({
            query: 'x',
            effectiveMode: 'lexical',
            embeddingAvailable: false,
            visibility: 'actor_private',
            totalAccessibleDocs: 1,
            mountedDocCount: 1,
            inheritUserMounts: true,
            hits: [],
          }), { status: 200 })),
        },
      },
    );
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const parseResult = (res: unknown) => {
        const content = (res as { content?: Array<{ text?: string }> }).content ?? [];
        return JSON.parse(content[0]?.text ?? '{}') as { sources?: string[]; items?: unknown[] };
      };

      const rDefault = parseResult(await client.callTool({ name: 'search_memory', arguments: { query: 'test' } }));
      expect(rDefault.sources).toEqual(['memory', 'knowledge', 'history']);
      expect(searchMemory).toHaveBeenCalledTimes(1);

      searchMemory.mockClear();
      const rKnowledgeOnly = parseResult(await client.callTool({ name: 'search_memory', arguments: { query: 'test', sources: ['knowledge'] } }));
      expect(rKnowledgeOnly.sources).toEqual(['knowledge']);
      expect(searchMemory).not.toHaveBeenCalled();

      const rMemoryKnowledgeOnly = parseResult(await client.callTool({ name: 'search_memory', arguments: { query: 'test', sources: ['memory', 'knowledge'] } }));
      expect(rMemoryKnowledgeOnly.sources).toEqual(['memory', 'knowledge']);
      expect(searchMemory).not.toHaveBeenCalled();

      const rNoKnowledge = parseResult(await client.callTool({ name: 'search_memory', arguments: { query: 'test', includeKnowledge: false } }));
      expect(rNoKnowledge.sources).toEqual(['memory', 'history']);
      expect(searchMemory).toHaveBeenCalledTimes(1);

      searchMemory.mockClear();
      const rHistoryOnly = parseResult(await client.callTool({ name: 'search_memory', arguments: { query: 'test', sources: ['history'] } }));
      expect(rHistoryOnly.sources).toEqual(['history']);
      expect(searchMemory).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it('searchMountedKnowledgeForMemoryTool enforces participant authority and formats citations', async () => {
    const blocked = await searchMountedKnowledgeForMemoryTool({
      query: '10.0.0.1',
      limit: 5,
      orgUnitIds: ['ou_1'],
      projectKey: 'repo/app',
      sharedSession: true,
      credentials: { workerUrl: 'https://im.test', serverId: 'srv_1', token: 'tok_1' },
      requireSharedMachineAuthority: true,
      loadSharedMachineAuthority: async () => null,
    });
    expect(blocked.hits).toEqual([]);
    expect(blocked.degradedReason).toBe('knowledge_authority_unavailable');

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      query: '10.0.0.1',
      effectiveMode: 'hybrid',
      embeddingAvailable: true,
      visibility: 'actor_private',
      totalAccessibleDocs: 1,
      mountedDocCount: 1,
      inheritUserMounts: true,
      hits: [
        {
          docId: 'cdoc_99',
          name: 'NetPlan.md',
          citation: '[CloudDoc: NetPlan.md | id=cdoc_99]',
          headingPath: 'Switches',
          locationLabel: 'L4',
          excerpt: 'Core IP 10.0.0.1',
          score: 0.91,
          vectorScore: 0.85,
          lexicalScore: 3.1,
          source: 'chunk',
          indexStatus: 'indexed',
          updatedAt: 500,
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const ok = await searchMountedKnowledgeForMemoryTool({
      query: '10.0.0.1',
      limit: 5,
      orgUnitIds: ['ou_1'],
      projectKey: 'repo/app',
      sharedSession: false,
      credentials: { workerUrl: 'https://im.test', serverId: 'srv_1', token: 'tok_1' },
      fetchImpl,
    });
    expect(ok.hits).toHaveLength(1);
    expect(ok.hits[0]!.citation).toBe('[CloudDoc: NetPlan.md | id=cdoc_99]');
    expect(ok.hits[0]!.source).toBe('knowledge');
  });

  it('routes imcodes cloud-docs mount CLI commands against a strict Hono parent+sub-router with no trailing-slash 404', async () => {
    const sub = new Hono();
    sub.get('/', (c) => c.json({
      ownMounts: [],
      inheritedMounts: [],
      inheritUserMounts: true,
      effectiveL0: { effectiveDocCount: 1, foldedFolderCount: 0, renderedBlock: '<knowledge-docs/>' },
    }));
    sub.post('/', async (c) => {
      const body = await c.req.json();
      return c.json({ mount: { id: 'km_1', ...body } }, 201);
    });
    sub.put('/prefs', async (c) => c.json({ pref: await c.req.json() }));
    sub.delete('/:id', (c) => c.json({ ok: true, id: c.req.param('id') }));
    sub.get('/folder-outline/:folderId', (c) => c.json({
      ok: true,
      folderId: c.req.param('folderId'),
      folderName: 'Ops',
      docCount: 2,
      folderCount: 0,
      docs: [],
      markdown: `# Ops (${c.req.query('projectKey') ?? 'none'})`,
      visibility: 'actor_private',
    }));

    const app = new Hono();
    app.route(KNOWLEDGE_MOUNT_API_PATH, sub);

    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(`${init?.method ?? 'GET'} ${url}`);
      return app.request(url, init);
    };

    const baseOpts = {
      fetchImpl,
      env: {
        IMCODES_SERVER_URL: 'https://im.test',
        IMCODES_SERVER_ID: 'srv_1',
        IMCODES_TOKEN: 'tok_1',
      },
    };

    const rList = await runCloudDocsCli(['mount', 'list', '--scope', 'project', '--scope-id', 'repo/app', '--json'], baseOpts);
    expect(rList.exitCode).toBe(0);

    const rAdd = await runCloudDocsCli(['mount', 'add', '--target-type', 'folder', '--target-id', 'f_1', '--scope', 'project', '--scope-id', 'repo/app', '--json'], baseOpts);
    expect(rAdd.exitCode).toBe(0);

    const rOutline = await runCloudDocsCli(['mount', 'outline', 'f_1', '--project-key', 'repo/app', '--org-unit-ids', 'ou_1', '--json'], baseOpts);
    expect(rOutline.exitCode).toBe(0);
    expect(rOutline.stdout).toContain('repo/app');

    const rPrefs = await runCloudDocsCli(['mount', 'prefs', '--scope', 'project', '--scope-id', 'repo/app', '--inherit-user-mounts', 'false', '--json'], baseOpts);
    expect(rPrefs.exitCode).toBe(0);

    const rRemove = await runCloudDocsCli(['mount', 'remove', 'km_1', '--json'], baseOpts);
    expect(rRemove.exitCode).toBe(0);

    // Explicitly assert NO trailing slash on root GET/POST requests.
    expect(seenUrls.some((u) => u.startsWith(`GET https://im.test${KNOWLEDGE_MOUNT_API_PATH}/?`))).toBe(false);
    expect(seenUrls.some((u) => u.startsWith(`POST https://im.test${KNOWLEDGE_MOUNT_API_PATH}/?`))).toBe(false);
    expect(seenUrls.some((u) => u.includes('projectKey=repo%2Fapp') && u.includes('orgUnitIds=ou_1'))).toBe(true);
    expect(seenUrls.every((u) => u.includes('serverId=srv_1'))).toBe(true);
  });

  it('injects session scope defaults into literal mount outline command from L0 hint while standalone CLI stays explicit', async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      return new Response(JSON.stringify({
        ok: true,
        folderId: 'f_hint',
        folderName: 'HintFolder',
        docCount: 1,
        folderCount: 0,
        docs: [],
        markdown: '# HintFolder',
        visibility: 'shared_common',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const baseOpts = {
      fetchImpl,
      env: {
        IMCODES_SERVER_URL: 'https://im.test',
        IMCODES_SERVER_ID: 'srv_1',
        IMCODES_TOKEN: 'tok_1',
      },
    };

    // MCP session-bound call uses verbatim L0 hint args: ['mount', 'outline', 'f_hint'].
    const mcpRes = await runCloudDocsCli(['mount', 'outline', 'f_hint', '--json'], {
      ...baseOpts,
      resolveDefaultMountScope: () => ({
        orgUnitIds: ['ou_root', 'ou_dept'],
        projectKey: 'repo/bound',
        sharedSession: true,
      }),
    });
    expect(mcpRes.exitCode).toBe(0);
    expect(seenUrls[0]).toContain('orgUnitIds=ou_root%2Cou_dept');
    expect(seenUrls[0]).toContain('projectKey=repo%2Fbound');
    expect(seenUrls[0]).toContain('sharedSession=1');

    // Standalone CLI without session binding keeps query explicit (no auto-injected scope).
    const cliRes = await runCloudDocsCli(['mount', 'outline', 'f_hint', '--json'], baseOpts);
    expect(cliRes.exitCode).toBe(0);
    expect(seenUrls[1]).not.toContain('orgUnitIds=');
    expect(seenUrls[1]).not.toContain('projectKey=');
    expect(seenUrls[1]).not.toContain('sharedSession=');
  });

  it('withholds and never ACKs stale deltas when dirty, rejects late revisions, forces shared reconcile, and suppresses failed assembly', async () => {
    const base = makeResolution({
      entries: [
        {
          kind: 'doc',
          docId: 'cdoc_shared_1',
          name: 'SecretBeforeRevoke.md',
          folderPath: null,
          summary: 'old',
          scopeType: 'project',
          scopeId: 'repo/app',
          scopeLabel: 'repo/app',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 1,
        },
      ],
      effectiveDocIds: ['cdoc_shared_1'],
      effectiveDocCount: 1,
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_a',
      fingerprint: 'fp_a',
    });
    buildKnowledgeDocsPrefixForFreshStart({
      sessionId: 'deck_stale_1',
      resolution: base,
      userId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
    });
    const revBefore = getKnowledgeSessionRevision('deck_stale_1');
    const queued = applyKnowledgeL0UpdateForSession('deck_stale_1', makeResolution({
      entries: [
        ...base.entries,
        {
          kind: 'doc',
          docId: 'cdoc_added',
          name: 'AddedTitle.md',
          folderPath: null,
          summary: 'new',
          scopeType: 'project',
          scopeId: 'repo/app',
          scopeLabel: 'repo/app',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 2,
        },
      ],
      effectiveDocIds: ['cdoc_shared_1', 'cdoc_added'],
      effectiveDocCount: 2,
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_a',
      fingerprint: 'fp_b',
    }), {
      ownerUserId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
      expectedRevision: revBefore,
    });
    expect(queued).toBe(1);

    // Synchronous invalidation marks dirty immediately before debounced network sync runs.
    handleKnowledgeMountsInvalidated({ type: 'knowledge_mounts.updated' });
    expect(needsKnowledgeSessionRefresh('deck_stale_1')).toBe(true);

    // Peek MUST fail closed: empty text, empty deliveredSeqs, requiresReconcile=true.
    const dirtyPeek = peekPendingKnowledgeDelta('deck_stale_1', {
      sharedSession: true,
      userId: 'u1',
      audienceDigest: 'shared:aud_a',
      projectKey: 'repo/app',
    });
    expect(dirtyPeek.requiresReconcile).toBe(true);
    expect(dirtyPeek.text).toBe('');
    expect(dirtyPeek.deliveredSeqs).toEqual([]);

    // Assembly MUST withhold stale deltas when knowledgeDeltaContext.ok === false.
    const builtPayload = buildProviderContextPayload(
      {
        id: 'fake-provider',
        supportsSessionResume: false,
        capabilities: { contextSupport: 'full-normalized-context-injection' },
      } as never,
      {
        userMessage: 'hi',
        deliveryId: 'd1',
        sessionIdentity: { sessionName: 'deck_stale_1' },
        participantRestricted: true,
        namespace: { scope: 'project', projectId: 'repo/app', userId: 'u1' },
        knowledgeDeltaContext: { ok: false, sharedSession: true, userId: 'u1', projectKey: 'repo/app' },
      } as never,
    );
    expect(builtPayload.messagePreamble ?? '').not.toContain('AddedTitle.md');
    expect(builtPayload.pendingKnowledgeDeltaDeliveredSeqs ?? []).toEqual([]);

    // Late stale response carrying old revision MUST be rejected and keep state dirty.
    const lateApplied = applyKnowledgeL0UpdateForSession('deck_stale_1', makeResolution({
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_a',
      fingerprint: 'fp_late',
    }), {
      ownerUserId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
      expectedRevision: revBefore,
    });
    expect(lateApplied).toBe(0);
    expect(needsKnowledgeSessionRefresh('deck_stale_1')).toBe(true);

    // Shared session MUST proactively reconcile even when clean, keeping dirty on timeout and succeeding on retry.
    const credsSpy = vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
      workerUrl: 'https://im.test',
      serverId: 'srv_1',
      token: 'tok_1',
    } as never);
    try {
      const cleanShared = makeResolution({
        entries: base.entries,
        effectiveDocIds: ['cdoc_shared_1'],
        effectiveDocCount: 1,
        visibility: 'shared_common',
        audienceDigest: 'shared:aud_a',
        fingerprint: 'fp_a',
      });
      buildKnowledgeDocsPrefixForFreshStart({
        sessionId: 'deck_shared_poll',
        resolution: cleanShared,
        userId: 'u1',
        sharedSession: true,
        projectKey: 'repo/app',
      });
      expect(needsKnowledgeSessionRefresh('deck_shared_poll')).toBe(false);

      const failRes = await reconcileKnowledgeSessionForTurn({
        sessionName: 'deck_shared_poll',
        serverId: 'srv_1',
        trustedOwnerId: 'u1',
        participantRestricted: true,
        projectName: 'repo/app',
        fetchImpl: async () => { throw new Error('timeout'); },
      });
      expect(failRes.ok).toBe(false);
      expect(needsKnowledgeSessionRefresh('deck_shared_poll')).toBe(true);

      const retryRes = await reconcileKnowledgeSessionForTurn({
        sessionName: 'deck_shared_poll',
        serverId: 'srv_1',
        trustedOwnerId: 'u1',
        participantRestricted: true,
        projectName: 'repo/app',
        fetchImpl: async () => new Response(JSON.stringify({
          entries: [],
          effectiveDocIds: [],
          effectiveDocCount: 0,
          foldedFolderCount: 0,
          inheritUserMounts: false,
          visibility: 'shared_common',
          audienceDigest: 'shared:aud_b',
          fingerprint: 'fp_b',
          renderedBlock: '',
          estimatedTokens: 0,
        }), { status: 200 }),
      });
      expect(retryRes.ok).toBe(true);
      expect(retryRes.audienceDigest).toBe('shared:aud_b');
      expect(needsKnowledgeSessionRefresh('deck_shared_poll')).toBe(false);

      // Zero remaining budget still registers baseline without emitting prefix text.
      const zeroRes = await resolveKnowledgeDocsPrefixForSession({
        sessionName: 'deck_zero_budget',
        serverId: 'srv_1',
        trustedOwnerId: 'u1',
        projectName: 'repo/app',
        maxTokens: 0,
        fetchImpl: async () => new Response(JSON.stringify(cleanShared), { status: 200 }),
      });
      expect(zeroRes.ok).toBe(true);
      expect(zeroRes.prefixText).toBe('');
      expect(zeroRes.usedTokens).toBe(0);
      expect(needsKnowledgeSessionRefresh('deck_zero_budget')).toBe(false);
    } finally {
      credsSpy.mockRestore();
    }
  });

  it('emits one bounded refresh delta after cold resume when a mount event arrives before the first turn, and never repeats', () => {
    // 1. Cold resume WITH NO post-registration mutation -> silent baseline (0 deltas).
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_clean',
      userId: 'u1',
      projectKey: 'repo/app',
    });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_clean', makeResolution(), {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(0);

    // 2. Cold resume WITH a mount mutation (add) before first turn -> 1 bounded notice, no repeat.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_add',
      userId: 'u1',
      projectKey: 'repo/app',
    });
    markKnowledgeSessionDirty('deck_resume_add', { fromMutationEvent: true });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_add', makeResolution({ fingerprint: 'fp_add' }), {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(1);
    const addPeek = peekPendingKnowledgeDelta('deck_resume_add', { userId: 'u1', projectKey: 'repo/app' });
    expect(addPeek.requiresReconcile).toBe(false);
    expect(addPeek.deliveredSeqs).toHaveLength(1);
    ackPendingKnowledgeDelta('deck_resume_add', addPeek.deliveredSeqs);
    expect(applyKnowledgeL0UpdateForSession('deck_resume_add', makeResolution({ fingerprint: 'fp_add' }), {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(0);

    // 3. Cold resume WITH a mount mutation (remove -> empty) before first turn -> 1 sanitized removal notice, no repeat.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_rm',
      userId: 'u1',
      projectKey: 'repo/app',
    });
    markAllKnowledgeSessionsDirty('u1', { fromMutationEvent: true });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_rm', makeResolution({
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
      fingerprint: 'fp_empty',
    }), {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(1);
    const rmPeek = peekPendingKnowledgeDelta('deck_resume_rm', { userId: 'u1', projectKey: 'repo/app' });
    expect(rmPeek.text).toContain('[refresh]');
    expect(rmPeek.text).not.toContain('mounted-knowledge');
    expect(rmPeek.deliveredSeqs).toHaveLength(1);
    ackPendingKnowledgeDelta('deck_resume_rm', rmPeek.deliveredSeqs);
    expect(peekPendingKnowledgeDelta('deck_resume_rm', { userId: 'u1', projectKey: 'repo/app' }).text).toBe('');

    // 4. SHARED cold resume WITH NO event -> silent baseline (NO spurious added deltas!).
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_shared_clean',
      userId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
    });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_shared_clean', makeResolution({
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_1',
      fingerprint: 'fp_sh_1',
      entries: [
        {
          kind: 'doc',
          docId: 'cdoc_s1',
          name: 'Shared1.md',
          folderPath: null,
          summary: '',
          scopeType: 'project',
          scopeId: 'repo/app',
          scopeLabel: 'repo/app',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 1,
        },
        {
          kind: 'doc',
          docId: 'cdoc_s2',
          name: 'Shared2.md',
          folderPath: null,
          summary: '',
          scopeType: 'project',
          scopeId: 'repo/app',
          scopeLabel: 'repo/app',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 2,
        },
      ],
      effectiveDocIds: ['cdoc_s1', 'cdoc_s2'],
      effectiveDocCount: 2,
    }), {
      ownerUserId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
    })).toBe(0);
    expect(peekPendingKnowledgeDelta('deck_resume_shared_clean', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_1',
      projectKey: 'repo/app',
    }).text).toBe('');

    // 5. SHARED cold resume WITH remove-to-empty event before first turn -> 1 bounded [refresh] hint, ACK clears cleanly.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_shared_rm',
      userId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
    });
    markKnowledgeSessionDirty('deck_resume_shared_rm', { fromMutationEvent: true });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_shared_rm', makeResolution({
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_1',
      fingerprint: 'fp_sh_empty',
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
    }), {
      ownerUserId: 'u1',
      sharedSession: true,
      projectKey: 'repo/app',
    })).toBe(1);
    const shRmPeek = peekPendingKnowledgeDelta('deck_resume_shared_rm', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_1',
      projectKey: 'repo/app',
    });
    expect(shRmPeek.requiresReconcile).toBe(false);
    expect(shRmPeek.text).toContain('[refresh]');
    expect(shRmPeek.text).not.toContain('mounted-knowledge');
    expect(shRmPeek.deliveredSeqs).toHaveLength(1);
    ackPendingKnowledgeDelta('deck_resume_shared_rm', shRmPeek.deliveredSeqs);
    expect(peekPendingKnowledgeDelta('deck_resume_shared_rm', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_1',
      projectKey: 'repo/app',
    }).text).toBe('');
  });

  it('rejects a late fresh prefix response when an invalidation event arrives before the session is registered', async () => {
    const credsSpy = vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
      workerUrl: 'https://im.test',
      serverId: 'srv_1',
      token: 'tok_1',
    } as never);
    try {
      let releaseFirst!: (res: Response) => void;
      const firstPromise = new Promise<Response>((r) => { releaseFirst = r; });
      let callCount = 0;

      const fetchImpl: typeof fetch = async () => {
        callCount += 1;
        if (callCount === 1) return firstPromise;
        return new Response(JSON.stringify(makeResolution({
          entries: [{
            kind: 'doc',
            docId: 'cdoc_fresh',
            name: 'FreshAfterInvalidation.md',
            folderPath: null,
            summary: '',
            scopeType: 'project',
            scopeId: 'repo/app',
            scopeLabel: 'repo/app',
            shared: false,
            indexStatus: 'indexed',
            updatedAt: 2,
          }],
          effectiveDocIds: ['cdoc_fresh'],
          effectiveDocCount: 1,
          fingerprint: 'fp_fresh',
        })), { status: 200 });
      };

      const inFlight = resolveKnowledgeDocsPrefixForSession({
        sessionName: 'deck_race_fresh',
        serverId: 'srv_1',
        trustedOwnerId: 'u1',
        projectName: 'repo/app',
        fetchImpl,
      });

      // Allow credentials promise to resolve so the fetch starts, then fire invalidation BEFORE old fetch returns.
      await new Promise((r) => setTimeout(r, 15));
      handleKnowledgeMountsInvalidated({ type: 'knowledge_mounts.updated' });
      releaseFirst(new Response(JSON.stringify(makeResolution({
        entries: [{
          kind: 'doc',
          docId: 'cdoc_stale',
          name: 'StaleBeforeInvalidation.md',
          folderPath: null,
          summary: '',
          scopeType: 'project',
          scopeId: 'repo/app',
          scopeLabel: 'repo/app',
          shared: false,
          indexStatus: 'indexed',
          updatedAt: 1,
        }],
        effectiveDocIds: ['cdoc_stale'],
        effectiveDocCount: 1,
        fingerprint: 'fp_stale',
      })), { status: 200 }));

      const firstResult = await inFlight;
      expect(firstResult.ok).toBe(false);
      expect(firstResult.prefixText).toBe('');
      expect(needsKnowledgeSessionRefresh('deck_race_fresh')).toBe(true);

      const retryResult = await resolveKnowledgeDocsPrefixForSession({
        sessionName: 'deck_race_fresh',
        serverId: 'srv_1',
        trustedOwnerId: 'u1',
        projectName: 'repo/app',
        fetchImpl,
      });
      expect(retryResult.ok).toBe(true);
      expect(retryResult.prefixText).toContain('FreshAfterInvalidation.md');
      expect(needsKnowledgeSessionRefresh('deck_race_fresh')).toBe(false);
    } finally {
      credsSpy.mockRestore();
    }
  });

  it('handles server-confirmed shared_common and fail_closed recovery on cold resume without swallowing events or emitting spurious added deltas', () => {
    const sharedDocs = makeResolution({
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_srv',
      fingerprint: 'fp_sh_srv',
      entries: [
        {
          kind: 'doc',
          docId: 'cdoc_s_srv',
          name: 'ServerShared.md',
          folderPath: null,
          summary: '',
          scopeType: 'project',
          scopeId: 'repo/app',
          scopeLabel: 'repo/app',
          shared: true,
          indexStatus: 'indexed',
          updatedAt: 1,
        },
      ],
      effectiveDocIds: ['cdoc_s_srv'],
      effectiveDocCount: 1,
    });
    const sharedEmpty = makeResolution({
      visibility: 'shared_common',
      audienceDigest: 'shared:aud_srv',
      fingerprint: 'fp_sh_empty',
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
    });
    const failClosed = makeResolution({
      visibility: 'shared_common',
      audienceDigest: 'fail_closed',
      fingerprint: 'fail_closed',
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
    });

    // 1. Local registration guessed private, server FIRST confirms shared_common, NO mutation -> 0 deltas.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_priv_to_sh_clean',
      userId: 'u1',
      sharedSession: false,
      projectKey: 'repo/app',
    });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_priv_to_sh_clean', sharedDocs, {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(0);
    expect(peekPendingKnowledgeDelta('deck_resume_priv_to_sh_clean', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_srv',
      projectKey: 'repo/app',
    }).text).toBe('');

    // 2. Local registration guessed private, mutation arrives, server FIRST confirms shared_common (remove-to-empty) -> 1 [refresh] hint, ACK clears cleanly.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_priv_to_sh_rm',
      userId: 'u1',
      sharedSession: false,
      projectKey: 'repo/app',
    });
    markKnowledgeSessionDirty('deck_resume_priv_to_sh_rm', { fromMutationEvent: true });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_priv_to_sh_rm', sharedEmpty, {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(1);
    const rmHint = peekPendingKnowledgeDelta('deck_resume_priv_to_sh_rm', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_srv',
      projectKey: 'repo/app',
    });
    expect(rmHint.requiresReconcile).toBe(false);
    expect(rmHint.text).toContain('[refresh]');
    expect(rmHint.deliveredSeqs).toHaveLength(1);
    ackPendingKnowledgeDelta('deck_resume_priv_to_sh_rm', rmHint.deliveredSeqs);
    expect(peekPendingKnowledgeDelta('deck_resume_priv_to_sh_rm', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_srv',
      projectKey: 'repo/app',
    }).text).toBe('');

    // 3. First reconcile returns fail_closed, NO mutation, second reconcile succeeds -> 0 deltas.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_fc_clean',
      userId: 'u1',
      sharedSession: false,
      projectKey: 'repo/app',
    });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_fc_clean', failClosed, {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(0);
    expect(needsKnowledgeSessionRefresh('deck_resume_fc_clean')).toBe(true);
    expect(applyKnowledgeL0UpdateForSession('deck_resume_fc_clean', sharedDocs, {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(0);

    // 4. First reconcile returns fail_closed after mutation event, second reconcile succeeds (empty) -> preserves mutation count & emits 1 [refresh] hint, ACK clears cleanly.
    registerResumedKnowledgeSession({
      sessionId: 'deck_resume_fc_rm',
      userId: 'u1',
      sharedSession: false,
      projectKey: 'repo/app',
    });
    markKnowledgeSessionDirty('deck_resume_fc_rm', { fromMutationEvent: true });
    expect(applyKnowledgeL0UpdateForSession('deck_resume_fc_rm', failClosed, {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(0);
    expect(applyKnowledgeL0UpdateForSession('deck_resume_fc_rm', sharedEmpty, {
      ownerUserId: 'u1',
      projectKey: 'repo/app',
    })).toBe(1);
    const fcHint = peekPendingKnowledgeDelta('deck_resume_fc_rm', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_srv',
      projectKey: 'repo/app',
    });
    expect(fcHint.requiresReconcile).toBe(false);
    expect(fcHint.text).toContain('[refresh]');
    expect(fcHint.deliveredSeqs).toHaveLength(1);
    ackPendingKnowledgeDelta('deck_resume_fc_rm', fcHint.deliveredSeqs);
    expect(peekPendingKnowledgeDelta('deck_resume_fc_rm', {
      userId: 'u1',
      sharedSession: true,
      audienceDigest: 'shared:aud_srv',
      projectKey: 'repo/app',
    }).text).toBe('');
  });
});
