import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  cloudDocCreateClient,
  fetchCloudSkillDocsIndex,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import {
  BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  __clearOriginUrlCacheForTests,
  buildTransportStartupMemory,
  resolveTransportContextBootstrap,
} from '../../src/agent/runtime-context-bootstrap.js';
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

  it('caches skill-index for 60s per server/owner and invalidates on writes', async () => {
    const creds = { serverUrl: baseUrl, serverId: 'srv-1', token: 'tok-1' };
    const first = await fetchCloudSkillDocsIndex(creds, { cacheScope: 'user-a' });
    const second = await fetchCloudSkillDocsIndex(creds, { cacheScope: 'user-a' });
    expect(first?.docs).toHaveLength(1);
    expect(second?.docs).toHaveLength(1);
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(1);

    // Isolated cache per owner scope
    await fetchCloudSkillDocsIndex(creds, { cacheScope: 'user-b' });
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(2);

    // Write invalidates cache
    await cloudDocCreateClient(creds, { kind: 'doc', type: 'md', name: 'New.md', content: 'hi' });
    await fetchCloudSkillDocsIndex(creds, { cacheScope: 'user-a' });
    expect(requestLog.filter((l) => l === 'GET /api/cloud-docs/skill-index')).toHaveLength(3);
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
