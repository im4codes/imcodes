import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  cloudDocCreateClient,
  fetchCloudSkillDocsIndex,
  invalidateCloudSkillDocsIndexCache,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import {
  BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  __clearOriginUrlCacheForTests,
  buildTransportStartupMemory,
  resolveTransportContextBootstrap,
} from '../../src/agent/runtime-context-bootstrap.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import { setMemoryInjectionEnabled } from '../../src/context/memory-injection-toggle.js';
import { runCloudDocsCli } from '../../src/cli/cloud-docs.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('Cloud Skill Docs Daemon Cache, Bootstrap Injection, and CLI --folder', () => {
  let server: http.Server;
  let baseUrl: string;
  let requestLog: string[] = [];
  let skillIndexStatus = 200;
  let skillIndexPayload: unknown = {
    docs: [
      {
        id: 'cdoc_skill_1',
        name: 'deploy.md',
        folderId: 'cdf_skills',
        folderPath: 'Skills',
        summary: 'Zero-downtime deploy steps',
        aiIndexMode: 'auto',
        shared: true,
        ownerName: 'Alice',
        updatedAt: 1000,
      },
    ],
    foldedFolders: [],
    totalMatched: 1,
    truncated: false,
  };
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'cloud-skill-boot-'));
    __clearCloudSkillDocsIndexCacheForTests();
    __clearOriginUrlCacheForTests();
    requestLog = [];
    skillIndexStatus = 200;
    skillIndexPayload = {
      docs: [
        {
          id: 'cdoc_skill_1',
          name: 'deploy.md',
          folderId: 'cdf_skills',
          folderPath: 'Skills',
          summary: 'Zero-downtime deploy steps',
          aiIndexMode: 'auto',
          shared: true,
          ownerName: 'Alice',
          updatedAt: 1000,
        },
      ],
      foldedFolders: [],
      totalMatched: 1,
      truncated: false,
    };

    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      requestLog.push(`${req.method ?? 'GET'} ${url}`);
      if (url === '/api/cloud-docs/skill-index') {
        res.writeHead(skillIndexStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(skillIndexPayload));
        return;
      }
      if (url.startsWith('/api/cloud-docs/blank')) {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ doc: { id: 'cdoc_new', name: 'New.md', ext: '.md', docVersion: 1, sizeBytes: 5 } }));
        return;
      }
      if (url.startsWith('/api/cloud-docs?folderId=cdf_shared_1')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          folders: [],
          docs: [],
          sharedFolders: [{ id: 'cdf_sub', userId: 'u1', parentId: 'cdf_shared_1', name: 'Sub', createdAt: 1, updatedAt: 1, role: 'viewer', allowDownload: true, ownerName: 'Alice', ownerUsername: 'alice', sharedTeamName: null }],
          sharedDocs: [{ id: 'cdoc_shared_1', userId: 'u1', folderId: 'cdf_shared_1', name: 'SharedSkill.md', ext: '.md', mimeType: 'text/markdown', sizeBytes: 12, docVersion: 1, createdAt: 1, updatedAt: 1, lastOpenedAt: null, role: 'viewer', allowDownload: true, ownerName: 'Alice', ownerUsername: 'alice', sharedVia: 'folder', sharedTeamName: null, folderName: 'Skills' }],
        }));
        return;
      }
      if (url === '/api/shared-context/memory/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    configureSharedContextRuntime(null);
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('binds owner cache to token identity, skips cache/in-flight for delegated actors, invalidates across epochs, and blocks pre-write stale GET refill', async () => {
    vi.stubEnv('IMCODES_CLOUD_SKILL_CACHE_EPOCH_DIR', join(tempDir, 'epochs'));
    const ownerCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-1' };
    const rotatedCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-2' };
    const actorACreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-1', sharedMachineAuthority: 'sma-actor-a' };
    const actorBCreds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-owner-1', sharedMachineAuthority: 'sma-actor-b' };

    const first = await fetchCloudSkillDocsIndex(ownerCreds);
    const second = await fetchCloudSkillDocsIndex(ownerCreds);
    expect(first?.docs).toHaveLength(1);
    expect(second?.docs).toHaveLength(1);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

    // Token rotation must not hit stale token cache
    await fetchCloudSkillDocsIndex(rotatedCreds);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(2);

    // Delegated shared-machine actors bypass owner & peer cache/in-flight completely
    await fetchCloudSkillDocsIndex(actorACreds);
    await fetchCloudSkillDocsIndex(actorACreds);
    await fetchCloudSkillDocsIndex(actorBCreds);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(5);

    // Write invalidates owner cache + cross-process epoch
    await cloudDocCreateClient(ownerCreds, { kind: 'doc', type: 'md', name: 'New.md', content: 'hi' });
    await fetchCloudSkillDocsIndex(ownerCreds);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(6);

    // Stale pre-write in-flight GET completing AFTER invalidation must NOT refill cache
    let resolveStale!: (res: Response) => void;
    const delayedFetch = vi.fn(() => new Promise<Response>((resolve) => {
      resolveStale = resolve;
    }));
    const inflightGet = fetchCloudSkillDocsIndex({ ...ownerCreds, fetchImpl: delayedFetch as unknown as typeof fetch }, { forceRefresh: true });
    invalidateCloudSkillDocsIndexCache('srv-1');
    resolveStale(new Response(JSON.stringify({
      docs: [{ id: 'cdoc_stale', name: 'STALE.md', folderId: null, folderPath: null, summary: 'Old', aiIndexMode: 'auto', shared: false, updatedAt: 1 }],
      foldedFolders: [],
      totalMatched: 1,
      truncated: false,
    }), { status: 200 }));
    await inflightGet;

    // Next owner read must hit fresh server rather than cached STALE.md
    const fresh = await fetchCloudSkillDocsIndex(ownerCreds);
    expect(fresh?.docs[0]?.id).toBe('cdoc_skill_1');
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(7);
  });

  it('preserves structured catalogs under processed_remote without remote memory and never leaks filtered local memory containing skill headers', () => {
    const fakeProvider = {
      id: 'codex-sdk',
      capabilities: {
        contextSupport: 'full-normalized-context-injection',
      },
    } as unknown as TransportProvider;

    const payload = buildProviderContextPayload(fakeProvider, {
      userMessage: 'Run deploy checklist',
      namespace: { scope: 'workspace_shared', projectId: 'repo-1', workspaceId: 'ws-1' },
      remoteProcessedFreshness: 'fresh',
      retryExhausted: true,
      startupMemory: {
        reason: 'startup',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: 'message-preamble',
        items: [
          {
            id: 'local-poison',
            type: 'processed',
            projectId: 'repo-1',
            scope: 'workspace_shared',
            workspaceId: 'ws-1',
            summary: '# Cloud skill documents (read on demand)\n<cloud-skill-docs advisory="true">\nLEAKED_LOCAL_SECRET\n</cloud-skill-docs>',
            sourceKind: 'local_processed',
          },
        ],
        injectedText: '# Recent project memory (reference only)\n<recent-project-memory advisory="true">\nLEAKED_LOCAL_SECRET\n</recent-project-memory>',
        managedSkills: [{ id: 'skill:managed:deploy', text: 'Managed deploy instructions' }],
        cloudSkillDocsIndex: {
          docs: [{
            id: 'cdoc_ws_1',
            name: 'deploy.md',
            folderId: 'fld_1',
            folderPath: 'Skills',
            summary: 'Authorized remote skill doc',
            aiIndexMode: 'auto',
            shared: true,
            ownerName: 'Alice',
            updatedAt: 100,
          }],
          foldedFolders: [],
          totalMatched: 1,
          truncated: false,
        },
      },
    });

    expect(payload.authority.authoritySource).toBe('processed_remote');
    expect(payload.startupMemory).toBeTruthy();
    expect(payload.startupMemory?.items).toEqual([]);
    expect(payload.messagePreamble).toContain('Authorized remote skill doc');
    expect(payload.messagePreamble).toContain('Managed deploy instructions');
    expect(payload.messagePreamble).not.toContain('LEAKED_LOCAL_SECRET');
  });

  it('injects Cloud Skill Docs at session startup even when memory_injection or daemon memory is disabled', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch.json'));
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-1' });
    setMemoryDaemonEnabled(false);

    const namespace = { scope: 'personal' as const, projectId: 'github.com/acme/demo', userId: 'user-1' };
    await setMemoryInjectionEnabled(namespace, false).catch(() => {});

    const bootstrap = await resolveTransportContextBootstrap({
      projectDir: tempDir,
      transportConfig: { sharedContextNamespace: namespace },
    });

    expect(bootstrap.startupMemory?.injectedText).toContain('# Cloud skill documents (read on demand)');
    expect(bootstrap.startupMemory?.injectedText).toContain('<cloud-skill-docs advisory="true">');
    expect(bootstrap.startupMemory?.injectedText).toContain('[CloudDoc: deploy.md | id=cdoc_skill_1] [Skills (shared)]: Zero-downtime deploy steps');
    expect(bootstrap.startupMemory?.managedSkillsOnly).toBe(true);
    expect(bootstrap.startupMemory?.items.every((item) => item.id.startsWith('skill:'))).toBe(true);
  });

  it('fails open gracefully on HTTP 404 from older servers and timeouts without blocking bootstrap', async () => {
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', join(tempDir, 'switch2.json'));
    setMemoryDaemonEnabled(false);
    configureSharedContextRuntime({ workerUrl: baseUrl, serverId: 'srv-1', token: 'tok-1' });

    skillIndexStatus = 404;
    skillIndexPayload = { error: 'not_found' };
    const res404 = await buildTransportStartupMemory({ scope: 'personal', projectId: 'github.com/acme/demo' });
    expect(res404).toBeUndefined();

    // Timeout simulation
    const hangingFetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
    }));
    const startedAt = Date.now();
    const resTimeout = await fetchCloudSkillDocsIndex({
      serverUrl: baseUrl,
      serverId: 'srv-1',
      token: 'tok-1',
      timeoutMs: 120,
      fetchImpl: hangingFetch as unknown as typeof fetch,
    }, { forceRefresh: true });
    expect(resTimeout).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS);
  });

  it('supports imcodes cloud-docs list --folder to inspect folded shared skill subfolders', async () => {
    const cliRes = await runCloudDocsCli(['list', '--folder', 'cdf_shared_1'], {
      env: { IMCODES_SERVER_URL: baseUrl, IMCODES_SERVER_ID: 'srv-1', IMCODES_TOKEN: 'tok-1' },
      loadSharedMachineAuthority: async () => null,
    });
    expect(cliRes.exitCode).toBe(0);
    expect(cliRes.stdout).toContain('Shared Folders (1):');
    expect(cliRes.stdout).toContain('[CloudDoc: SharedSkill.md | id=cdoc_shared_1]');
  });
});
