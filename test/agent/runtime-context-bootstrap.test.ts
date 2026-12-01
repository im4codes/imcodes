import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SKILL_REGISTRY_FILE_NAME, SKILL_REGISTRY_SCHEMA_VERSION, makeSkillUri } from '../../shared/skill-registry-types.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import { makeMemoryShortRef, resetMemoryShortRefsForTests, resolveMemoryShortRef } from '../../src/context/memory-short-ref.js';
import { ensureContextNamespace, writeContextObservation, writeProcessedProjection } from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';
import { projectionOwnerCache } from '../../src/daemon/memory-projection-owner-cache.js';
import { setMemoryInjectionEnabled } from '../../src/context/memory-injection-toggle.js';
import { getContextStoreClient } from '../../src/store/context-store-worker-client.js';
import { setMemoryDaemonEnabled } from '../../src/store/memory-daemon-switch.js';
import { MEMORY_FEATURE_FLAGS_BY_NAME, memoryFeatureFlagEnvKey } from '../../shared/feature-flags.js';
import { __clearSshEndpointCacheForTests } from '../../src/repo/detector.js';
import { setRepoExecFile } from '../../src/repo/repo-exec.js';
import { GitOriginRepositoryIdentityService } from '../../src/agent/repository-identity-service.js';

const detectRepoMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/repo/detector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/repo/detector.js')>();
  return {
    ...actual,
    detectRepo: detectRepoMock,
  };
});

import {
  BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  buildTransportStartupMemory,
  resolveTransportContextBootstrap,
  __clearOriginUrlCacheForTests,
} from '../../src/agent/runtime-context-bootstrap.js';

describe('resolveTransportContextBootstrap', () => {
  let tempDir: string;
  let tempProjectDir: string | undefined;

  beforeEach(() => {
    detectRepoMock.mockReset();
    __clearOriginUrlCacheForTests();
    __clearSshEndpointCacheForTests();
    setRepoExecFile(null);
    resetMemoryShortRefsForTests();
    projectionOwnerCache.clear();
    configureSharedContextRuntime(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    tempDir = await createIsolatedSharedContextDb('runtime-context-bootstrap');
  });

  afterEach(async () => {
    setRepoExecFile(null);
    __clearSshEndpointCacheForTests();
    await cleanupIsolatedSharedContextDb(tempDir);
    if (tempProjectDir) await rm(tempProjectDir, { recursive: true, force: true });
    tempProjectDir = undefined;
  });

  it('uses canonical git-origin identity from projectDir when no explicit namespace is configured', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result).toEqual({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      diagnostics: ['namespace:git-origin'],
      localProcessedFreshness: 'missing',
    });
  });

  it('uses explicit shared namespace from transportConfig when present', async () => {
    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          enterpriseId: 'ent-1',
          workspaceId: 'ws-1',
        },
      },
    });

    expect(result).toEqual({
      namespace: {
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
      },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'missing',
    });
    expect(detectRepoMock).not.toHaveBeenCalled();
  });

  it('accepts explicit user_private namespace through the shared scope registry', async () => {
    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'user_private',
          projectId: 'github.com/acme/repo',
          userId: 'user-1',
        },
      },
    });

    expect(result).toEqual({
      namespace: {
        scope: 'user_private',
        projectId: 'github.com/acme/repo',
        userId: 'user-1',
      },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'missing',
    });
    expect(detectRepoMock).not.toHaveBeenCalled();
  });

  it('rejects unknown explicit namespace scopes and falls back to repo resolution', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'rogue_scope',
          projectId: 'github.com/rogue/repo',
        },
      },
    });

    expect(result.namespace).toEqual({
      scope: 'personal',
      projectId: 'github.com/acme/repo',
    });
    expect(result.diagnostics).toEqual(['namespace:git-origin']);
  });

  it('falls back deterministically when no repo remote is available', async () => {
    detectRepoMock.mockResolvedValue({ info: null });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result.namespace.scope).toBe('personal');
    expect(result.namespace.projectId).toMatch(/^local\//);
    expect(result.diagnostics).toEqual(['namespace:local-fallback']);
    expect(result.localProcessedFreshness).toBe('missing');
    expect(result.startupMemory).toBeUndefined();
  });

  it('promotes to a shared namespace from server control-plane resolution when runtime credentials are configured', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'https://github.com/acme/repo.git',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        namespace: {
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          enterpriseId: 'ent-1',
          workspaceId: 'ws-1',
        },
        canonicalRepoId: 'github.com/acme/repo',
        visibilityState: 'active',
        remoteProcessedFreshness: 'fresh',
        retryExhausted: true,
        diagnostics: ['visibility:active'],
      }),
    })));
    configureSharedContextRuntime({
      workerUrl: 'http://worker.test',
      serverId: 'srv-1',
      token: 'daemon-token',
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result).toEqual({
      namespace: {
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
      },
      diagnostics: ['namespace:server-control-plane', 'visibility:active'],
      remoteProcessedFreshness: 'fresh',
      localProcessedFreshness: 'missing',
      retryExhausted: true,
    });
  });

  it('keeps personal fallback remote freshness when server control-plane reports unenrolled personal continuity', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'https://github.com/acme/repo.git',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        namespace: null,
        canonicalRepoId: 'github.com/acme/repo',
        visibilityState: 'unenrolled',
        remoteProcessedFreshness: 'fresh',
        retryExhausted: true,
        diagnostics: ['server-no-enterprise', 'remote-processed:fresh', 'remote-source:personal'],
      }),
    })));
    configureSharedContextRuntime({
      workerUrl: 'http://worker.test',
      serverId: 'srv-1',
      token: 'daemon-token',
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result).toEqual({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      diagnostics: [
        'namespace:server-personal-fallback',
        'server-no-enterprise',
        'remote-processed:fresh',
        'remote-source:personal',
      ],
      remoteProcessedFreshness: 'fresh',
      localProcessedFreshness: 'missing',
      retryExhausted: true,
    });
  });

  it('keeps remote personal freshness when the server resolves no shared enrollment', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'https://github.com/acme/repo.git',
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        namespace: null,
        canonicalRepoId: 'github.com/acme/repo',
        visibilityState: 'unenrolled',
        remoteProcessedFreshness: 'fresh',
        retryExhausted: true,
        diagnostics: ['server-no-enterprise', 'remote-source:personal'],
      }),
    })));
    configureSharedContextRuntime({
      workerUrl: 'http://worker.test',
      serverId: 'srv-1',
      token: 'daemon-token',
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result).toEqual({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      diagnostics: ['namespace:server-personal-fallback', 'server-no-enterprise', 'remote-source:personal'],
      remoteProcessedFreshness: 'fresh',
      localProcessedFreshness: 'missing',
      retryExhausted: true,
    });
  });

  it('includes local processed freshness for the resolved namespace', async () => {
    const now = Date.now();
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-1'],
      summary: 'summary',
      content: { foo: 'bar' },
      createdAt: now - 10,
      updatedAt: now,
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result).toMatchObject({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      diagnostics: ['namespace:git-origin'],
      localProcessedFreshness: 'fresh',
    });
  });

  it('reports stale local processed freshness for old processed projections', async () => {
    const now = Date.now();
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-1'],
      summary: 'summary',
      content: { foo: 'bar' },
      createdAt: now - 8 * 60 * 60 * 1000,
      updatedAt: now - 7 * 60 * 60 * 1000,
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result).toMatchObject({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      diagnostics: ['namespace:git-origin'],
      localProcessedFreshness: 'stale',
    });
  });

  it('omits transport startup memory when the resolved namespace has no processed memory', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result.namespace).toEqual({
      scope: 'personal',
      projectId: 'github.com/acme/repo',
    });
    expect(result.localProcessedFreshness).toBe('missing');
    expect(result.startupMemory).toBeUndefined();
  });

  it('includes transport startup memory when the resolved namespace has processed memory', async () => {
    const now = Date.now();
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-startup'],
      summary: 'Startup memory should be available at launch',
      content: { kind: 'startup' },
      createdAt: now - 100,
      updatedAt: now - 50,
    });

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result.startupMemory).toEqual(expect.objectContaining({
      reason: 'startup',
      runtimeFamily: 'transport',
      items: expect.arrayContaining([
        expect.objectContaining({
          projectId: 'github.com/acme/repo',
          summary: 'Startup memory should be available at launch',
        }),
      ]),
    }));
  });

  it('omits durable/recent startup memory once memory_injection_set disables it for the namespace, even when processed memory exists', async () => {
    const now = Date.now();
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-toggle'],
      summary: 'Should be hidden once injection is disabled',
      content: { kind: 'startup' },
      createdAt: now - 100,
      updatedAt: now - 50,
    });
    await setMemoryInjectionEnabled({ scope: 'personal', projectId: 'github.com/acme/repo' }, false);

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result.startupMemory).toBeUndefined();
  });

  it('includes cloud startup memory for the resolved personal project when backend sync is available', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'git@github.com:acme/repo.git',
      },
    });
    configureSharedContextRuntime({
      workerUrl: 'https://worker.example',
      serverId: 'srv-1',
      token: 'token-1',
    });
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith('/api/server/srv-1/shared-context/resolve-namespace')) {
        return new Response(JSON.stringify({
          canonicalRepoId: 'github.com/acme/repo',
          namespace: null,
          visibilityState: 'unenrolled',
          remoteProcessedFreshness: 'fresh',
          retryExhausted: true,
          diagnostics: ['remote-personal-fresh'],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (href.endsWith('/api/shared-context/memory/search')) {
        expect(init?.headers).toEqual(expect.objectContaining({
          Authorization: 'Bearer token-1',
          'X-Server-Id': 'srv-1',
        }));
        expect(JSON.parse(String(init?.body))).toEqual({
          query: '',
          scope: 'personal',
          projectId: 'github.com/acme/repo',
          limit: 50,
        });
        return new Response(JSON.stringify({
          results: [
            {
              id: 'cloud-durable',
              scope: 'personal',
              class: 'durable_memory_candidate',
              preview: 'Cloud durable startup memory',
              projectId: 'github.com/acme/repo',
              updatedAt: 200,
            },
            {
              id: 'cloud-recent',
              scope: 'personal',
              class: 'recent_summary',
              preview: 'Cloud recent startup memory',
              projectId: 'github.com/acme/repo',
              updatedAt: 100,
            },
            {
              id: 'cloud-other-project',
              scope: 'personal',
              class: 'durable_memory_candidate',
              preview: 'Wrong project must not enter startup memory',
              projectId: 'github.com/acme/other',
              updatedAt: 300,
            },
            {
              id: 'cloud-other-scope',
              scope: 'project_shared',
              class: 'recent_summary',
              preview: 'Wrong scope must not enter startup memory',
              projectId: 'github.com/acme/repo',
              updatedAt: 250,
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: {},
    });

    expect(result.remoteProcessedFreshness).toBe('fresh');
    expect(result.startupMemory).toEqual(expect.objectContaining({
      authoritySource: 'processed_remote',
      sourceKind: 'remote_processed',
      items: expect.arrayContaining([
        expect.objectContaining({
          id: 'cloud-durable',
          projectionClass: 'durable_memory_candidate',
          sourceKind: 'remote_processed',
          summary: 'Cloud durable startup memory',
        }),
        expect.objectContaining({
          id: 'cloud-recent',
          projectionClass: 'recent_summary',
          sourceKind: 'remote_processed',
          summary: 'Cloud recent startup memory',
        }),
      ]),
    }));
    expect(result.startupMemory?.items.map((item) => item.id)).not.toContain('cloud-other-project');
    expect(result.startupMemory?.items.map((item) => item.id)).not.toContain('cloud-other-scope');
  });

  it('never surfaces proj:7326uk25z6pnx outside the target consumer namespace', async () => {
    const projectionId = '455678dc-ab00-4e94-b12c-cac37417a3b8';
    const remoteItem = {
      type: 'processed' as const,
      id: projectionId,
      projectId: 'github.com/acme/repo',
      scope: 'personal',
      userId: 'brain-user',
      projectionClass: 'recent_summary' as const,
      summary: 'Brain-only projection must not become a recoverable CC3 action',
      createdAt: 1,
      originServerId: 'server-brain',
    };
    const brain = await buildTransportStartupMemory({
      scope: 'personal', projectId: 'github.com/acme/repo', userId: 'brain-user',
    }, { remoteItems: [remoteItem] });
    expect(brain?.injectedText).toContain('proj:');
    expect(brain?.items.map((item) => item.id)).toContain(projectionId);
    expect(projectionOwnerCache.get(projectionId)).toBe('server-brain');

    const cc3 = await buildTransportStartupMemory({
      scope: 'personal', projectId: 'github.com/acme/repo', userId: 'cc3-user',
    }, { remoteItems: [remoteItem] });
    expect(cc3?.items.map((item) => item.id) ?? []).not.toContain(projectionId);
    expect(cc3?.injectedText ?? '').not.toContain('proj:7326uk25z6pnx');
  });

  it('buildTransportStartupMemory keeps up to 20 durable plus 30 recent memories', async () => {
    const now = Date.now();
    const namespace = {
      scope: 'personal' as const,
      projectId: 'github.com/acme/repo-limit',
    };
    for (let i = 0; i < 25; i++) {
      writeProcessedProjection({
        namespace,
        class: 'durable_memory_candidate',
        sourceEventIds: [`evt-durable-${i}`],
        summary: `Durable memory ${i}`,
        content: {},
        createdAt: now - (2000 + i),
        updatedAt: now - (1000 + i),
      });
    }
    for (let i = 0; i < 35; i++) {
      writeProcessedProjection({
        namespace,
        class: 'recent_summary',
        sourceEventIds: [`evt-recent-${i}`],
        summary: `Recent memory ${i}`,
        content: {},
        createdAt: now - (500 + i),
        updatedAt: now - i,
      });
    }

    const startup = await buildTransportStartupMemory(namespace);

    expect(startup?.items).toHaveLength(50);
    expect(startup?.items.filter((item) => item.projectionClass === 'durable_memory_candidate')).toHaveLength(20);
    expect(startup?.items.filter((item) => item.projectionClass === 'recent_summary')).toHaveLength(30);
    expect(startup?.items.slice(0, 20).every((item) => item.projectionClass === 'durable_memory_candidate')).toBe(true);
  });

  it('buildTransportStartupMemory returns no project memory for any caller once the project turned injection off', async () => {
    const now = Date.now();
    const namespace = { scope: 'personal' as const, projectId: 'github.com/acme/repo' };
    writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-toggle-off'],
      summary: 'Memory that must not be injected while the toggle is off',
      content: {},
      createdAt: now - 100,
      updatedAt: now - 50,
    });
    expect((await buildTransportStartupMemory(namespace))?.items.length).toBeGreaterThan(0);

    // Written the way memory_injection_set writes it: daemon-local owner filled in.
    await setMemoryInjectionEnabled({ ...namespace, userId: 'daemon-local' }, false);
    // The first-dispatch fallback calls the builder directly, without managedSkillsOnly.
    const startup = await buildTransportStartupMemory(namespace, { projectDir: '/tmp/project' });
    expect(startup?.items.some((item) => item.summary.includes('must not be injected')) ?? false).toBe(false);
  });

  it('buildTransportStartupMemory mixes important and recent startup memories with durable entries first', async () => {
    const now = Date.now();
    const namespace = {
      scope: 'personal' as const,
      projectId: 'github.com/acme/repo',
    };
    writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-recent'],
      summary: 'Recent startup memory',
      content: {},
      createdAt: now - 100,
      updatedAt: now - 80,
    });
    writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-durable'],
      summary: 'Important architecture memory',
      content: {},
      createdAt: now - 200,
      updatedAt: now - 50,
    });

    const startup = await buildTransportStartupMemory(namespace);

    expect(startup?.items.map((item) => ({ summary: item.summary, projectionClass: item.projectionClass }))).toEqual([
      { summary: 'Important architecture memory', projectionClass: 'durable_memory_candidate' },
      { summary: 'Recent startup memory', projectionClass: 'recent_summary' },
    ]);
    // Each injected line carries a redeemable handle between the label and the
    // summary, so the agent can call get_memory_sources when the summary alone
    // isn't enough. base32 handle alphabet is a-z2-7.
    expect(startup?.injectedText).toMatch(/\[important\] \(proj:[a-z2-7]{13}\) Important architecture memory/);
    expect(startup?.injectedText).toMatch(/\[recent\] \(proj:[a-z2-7]{13}\) Recent startup memory/);
  });

  it('injects only active or promoted observations as a lightweight startup index', async () => {
    const namespace = {
      scope: 'personal' as const,
      projectId: 'github.com/acme/repo',
      userId: 'user-1',
    };
    const observationNamespace = ensureContextNamespace({
      scope: 'user_private',
      projectId: 'github.com/acme/repo',
      userId: 'user-1',
    }, 100);
    const active = writeContextObservation({
      namespaceId: observationNamespace.id,
      scope: 'user_private',
      class: 'note',
      origin: 'agent_learned',
      fingerprint: 'startup-observation-active',
      content: { text: 'Active saved observation should appear in the startup index.' },
      text: 'Active saved observation should appear in the startup index.',
      state: 'active',
      now: 300,
    });
    const promoted = writeContextObservation({
      namespaceId: observationNamespace.id,
      scope: 'user_private',
      class: 'note',
      origin: 'user_note',
      fingerprint: 'startup-observation-promoted',
      content: { text: 'Promoted saved observation should appear in the startup index.' },
      text: 'Promoted saved observation should appear in the startup index.',
      state: 'promoted',
      now: 250,
    });
    writeContextObservation({
      namespaceId: observationNamespace.id,
      scope: 'user_private',
      class: 'note',
      origin: 'agent_learned',
      fingerprint: 'startup-observation-candidate',
      content: { text: 'Candidate saved observation should not be injected.' },
      text: 'Candidate saved observation should not be injected.',
      state: 'candidate',
      now: 400,
    });

    const startup = await buildTransportStartupMemory(namespace);

    expect(startup?.items).toEqual([
      expect.objectContaining({
        id: active.id,
        type: 'observation',
        summary: expect.stringContaining('Active saved observation'),
      }),
      expect.objectContaining({
        id: promoted.id,
        type: 'observation',
        summary: expect.stringContaining('Promoted saved observation'),
      }),
    ]);
    expect(startup?.injectedText).toContain('<persistent-memory-index advisory="true">');
    const activeRef = makeMemoryShortRef('observation', active.id);
    const promotedRef = makeMemoryShortRef('observation', promoted.id);
    expect(startup?.injectedText).toContain(`ref: ${activeRef}`);
    expect(startup?.injectedText).toContain(`ref: ${promotedRef}`);
    expect(startup?.injectedText).not.toContain(active.id);
    expect(startup?.injectedText).not.toContain(promoted.id);
    expect(startup?.injectedText).not.toContain('Candidate saved observation');
    expect(startup?.injectedText).toContain('available memory source-expansion tool with { "ref": "obs:..." }');
    expect(startup?.injectedText).toContain('exact callable names from the current tool list');
    expect(startup?.injectedText).not.toMatch(/\bcall (?:search_memory|get_memory_sources)\b/);
    expect(resolveMemoryShortRef(activeRef, {
      scope: 'user_private',
      projectId: 'github.com/acme/repo',
      userId: 'user-1',
    })).toMatchObject({ kind: 'observation', id: active.id });
  });

  it('buildTransportStartupMemory renders registry skill references without reading skill markdown bodies', async () => {
    tempProjectDir = await mkdtemp(join(tmpdir(), 'runtime-skill-project-'));
    const skillDir = join(tempProjectDir, '.imc', 'skills', 'testing');
    await mkdir(skillDir, { recursive: true });
    const missingSkillPath = join(skillDir, 'test-first.md');
    await writeFile(join(tempProjectDir, '.imc', 'skills', SKILL_REGISTRY_FILE_NAME), JSON.stringify({
      schemaVersion: SKILL_REGISTRY_SCHEMA_VERSION,
      generatedAt: 1000,
      entries: [{
        schemaVersion: SKILL_REGISTRY_SCHEMA_VERSION,
        key: 'testing/test-first',
        layer: 'project_escape_hatch',
        metadata: {
          schemaVersion: 1,
          name: 'test-first',
          category: 'testing',
          description: 'Run tests before handoff.',
        },
        path: missingSkillPath,
        displayPath: '.imc/skills/testing/test-first.md',
        uri: makeSkillUri('project_escape_hatch', 'testing/test-first'),
        fingerprint: 'registry-fingerprint',
        updatedAt: 1000,
      }],
    }, null, 2));

    const startup = await buildTransportStartupMemory({
      scope: 'personal',
      projectId: 'github.com/acme/repo',
    }, { projectDir: tempProjectDir, skillsFeatureEnabled: true });

    expect(startup?.items).toEqual([
      expect.objectContaining({
        id: 'skill:project_escape_hatch:testing/test-first',
        scope: 'personal',
      }),
    ]);
    expect(startup?.injectedText).toContain('# Available skills (read on demand)');
    expect(startup?.injectedText).toContain('<startup-skills-index advisory="true">');
    expect(startup?.injectedText).toContain('path: .imc/skills/testing/test-first.md');
    expect(startup?.injectedText).toContain('This is a registry hint only');
    expect(startup?.injectedText).not.toContain('<<<imcodes-skill v1>>>');
    expect(startup?.injectedText).not.toContain('Run tests before final handoff.');
  });

  it('buildTransportStartupMemory filters by full namespace instead of project id only', async () => {
    const now = Date.now();
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'github.com/acme/repo',
        userId: 'user-1',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-personal'],
      summary: 'Personal startup memory',
      content: {},
      createdAt: now - 100,
      updatedAt: now - 50,
    });
    writeProcessedProjection({
      namespace: {
        scope: 'project_shared',
        projectId: 'github.com/acme/repo',
        enterpriseId: 'ent-1',
        workspaceId: 'ws-1',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-shared'],
      summary: 'Shared startup memory',
      content: {},
      createdAt: now - 90,
      updatedAt: now - 40,
    });

    const personalStartup = await buildTransportStartupMemory({
      scope: 'personal',
      projectId: 'github.com/acme/repo',
      userId: 'user-1',
    });
    const unverifiedLocalSharedStartup = await buildTransportStartupMemory({
      scope: 'project_shared',
      projectId: 'github.com/acme/repo',
      enterpriseId: 'ent-1',
      workspaceId: 'ws-1',
    });
    const sharedStartup = await buildTransportStartupMemory({
      scope: 'project_shared',
      projectId: 'github.com/acme/repo',
      enterpriseId: 'ent-1',
      workspaceId: 'ws-1',
    }, {
      remoteItems: [
        {
          id: 'proj-shared-ws1',
          type: 'processed',
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          enterpriseId: 'ent-1',
          workspaceId: 'ws-1',
          projectionClass: 'recent_summary',
          summary: 'Shared startup memory',
          createdAt: now - 90,
          updatedAt: now - 40,
          hitCount: 0,
        },
        {
          id: 'proj-shared-other-ws',
          type: 'processed',
          scope: 'project_shared',
          projectId: 'github.com/acme/repo',
          enterpriseId: 'ent-1',
          workspaceId: 'ws-other',
          projectionClass: 'recent_summary',
          summary: 'Cross-workspace secret memory',
          createdAt: now - 80,
          updatedAt: now - 30,
          hitCount: 0,
        },
      ],
    });

    expect(personalStartup?.items).toHaveLength(1);
    expect(personalStartup?.items[0]?.summary).toContain('Personal');
    expect(personalStartup?.injectedText).toContain('reference only');
    // Unverified local SQLite project_shared rows must never be trusted offline.
    expect(unverifiedLocalSharedStartup?.items ?? []).toHaveLength(0);
    expect(sharedStartup?.items).toHaveLength(1);
    expect(sharedStartup?.items[0]?.summary).toContain('Shared');
    expect(sharedStartup?.injectedText).not.toContain('Cross-workspace secret memory');
  });
  describe('a backend that never answers cannot hold the bootstrap', () => {
    /** Accepts the request and never replies; only the caller's abort signal ends it. */
    const hangingBackendFetch = () => vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
    }));

    it('namespace resolution gives up at the bootstrap fetch cap and falls back to the personal namespace', async () => {
      detectRepoMock.mockResolvedValue({ info: { remoteUrl: 'https://github.com/acme/repo.git' } });
      const fetchMock = hangingBackendFetch();
      vi.stubGlobal('fetch', fetchMock);
      configureSharedContextRuntime({ workerUrl: 'http://worker.test', serverId: 'srv-1', token: 'daemon-token' });

      const startedAt = Date.now();
      const result = await resolveTransportContextBootstrap({ projectDir: '/tmp/project', transportConfig: {} });
      const elapsed = Date.now() - startedAt;

      expect(result.namespace).toEqual({ scope: 'personal', projectId: 'github.com/acme/repo' });
      expect(result.diagnostics).toContain('namespace:server-resolution-failed');
      // Two capped fetches in sequence (namespace, then remote startup memory); never an unbounded wait.
      expect(elapsed).toBeGreaterThanOrEqual(BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS - 100);
      expect(elapsed).toBeLessThan(2 * BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS + 2_000);
      expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    }, 15_000);

    it('remote startup memory gives up at the same cap and the bootstrap still returns', async () => {
      const fetchMock = hangingBackendFetch();
      vi.stubGlobal('fetch', fetchMock);
      configureSharedContextRuntime({ workerUrl: 'http://worker.test', serverId: 'srv-1', token: 'daemon-token' });

      const startedAt = Date.now();
      const result = await resolveTransportContextBootstrap({
        projectDir: '/tmp/project',
        transportConfig: { sharedContextNamespace: { scope: 'personal', projectId: 'github.com/acme/repo' } },
      });
      const elapsed = Date.now() - startedAt;

      expect(result.namespace).toEqual({ scope: 'personal', projectId: 'github.com/acme/repo' });
      expect(elapsed).toBeLessThan(BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS + 1_500);
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('/shared-context/memory/search'))).toBe(true);
    }, 15_000);
  });

  it('reports the namespace as soon as it is known, before any context-store work', async () => {
    const seen: Array<{ namespace: unknown; diagnostics: string[] }> = [];
    let resultReturned = false;
    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: { sharedContextNamespace: { scope: 'personal', projectId: 'github.com/acme/repo' } },
      onNamespaceResolved: (stage) => {
        expect(resultReturned).toBe(false);
        seen.push({ namespace: stage.namespace, diagnostics: stage.diagnostics });
      },
    });
    resultReturned = true;

    expect(seen).toEqual([{
      namespace: { scope: 'personal', projectId: 'github.com/acme/repo' },
      diagnostics: ['namespace:explicit'],
    }]);
    expect(result.namespace).toEqual(seen[0]?.namespace);
  });

  it('an observer that throws cannot break the bootstrap', async () => {
    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/project',
      transportConfig: { sharedContextNamespace: { scope: 'personal', projectId: 'github.com/acme/repo' } },
      onNamespaceResolved: () => { throw new Error('observer bug'); },
    });
    expect(result.namespace).toEqual({ scope: 'personal', projectId: 'github.com/acme/repo' });
  });

  it('short-circuits context-store RPCs when daemon memory is disabled while preserving Managed Skills and recovers when re-enabled', async () => {
    const switchPath = join(tempDir, 'memory-daemon-switch.json');
    vi.stubEnv('IMCODES_MEMORY_DAEMON_SWITCH_PATH', switchPath);
    vi.stubEnv(memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.skills), '1');

    tempProjectDir = await mkdtemp(join(tmpdir(), 'runtime-skill-disable-'));
    const skillDir = join(tempProjectDir, '.imc', 'skills', 'testing');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(tempProjectDir, '.imc', 'skills', SKILL_REGISTRY_FILE_NAME), JSON.stringify({
      schemaVersion: SKILL_REGISTRY_SCHEMA_VERSION,
      generatedAt: 1000,
      entries: [{
        schemaVersion: SKILL_REGISTRY_SCHEMA_VERSION,
        key: 'testing/managed-check',
        layer: 'project_escape_hatch',
        metadata: {
          schemaVersion: 1,
          name: 'managed-check',
          category: 'testing',
          description: 'Verify managed skill still injects when daemon memory is off.',
        },
        path: join(skillDir, 'managed-check.md'),
        displayPath: '.imc/skills/testing/managed-check.md',
        uri: makeSkillUri('project_escape_hatch', 'testing/managed-check'),
        fingerprint: 'managed-check-fp',
        updatedAt: 1000,
      }],
    }, null, 2));

    const namespace = {
      scope: 'personal' as const,
      projectId: 'github.com/acme/repo',
    };
    ensureContextNamespace(namespace);
    writeProcessedProjection({
      namespace,
      class: 'durable_memory_candidate',
      sourceEventIds: ['evt-disable-1'],
      summary: 'Stored startup memory that must stay skipped when memory daemon is off',
      content: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const runSpy = vi.spyOn(getContextStoreClient(), 'run');
    try {
      setMemoryDaemonEnabled(false);

      const disabledBootstrap = await resolveTransportContextBootstrap({
        projectDir: tempProjectDir,
        transportConfig: { sharedContextNamespace: namespace },
      });
      expect(runSpy).not.toHaveBeenCalled();
      expect(disabledBootstrap.localProcessedFreshness).toBeUndefined();
      expect(disabledBootstrap.diagnostics).toContain('daemon-memory:disabled');
      expect(disabledBootstrap.startupMemory?.injectedText).toContain('testing/managed-check');
      expect(disabledBootstrap.startupMemory?.injectedText).not.toContain('Stored startup memory');

      const directStartup = await buildTransportStartupMemory(namespace, {
        projectDir: tempProjectDir,
        skillsFeatureEnabled: true,
      });
      expect(runSpy).not.toHaveBeenCalled();
      expect(directStartup?.injectedText).toContain('testing/managed-check');
      expect(directStartup?.injectedText).not.toContain('Stored startup memory');

      // Re-enabling immediately restores full startup memory & context-store RPCs (no stale disable cache).
      setMemoryDaemonEnabled(true);
      const reenabledBootstrap = await resolveTransportContextBootstrap({
        projectDir: tempProjectDir,
        transportConfig: { sharedContextNamespace: namespace },
      });
      expect(runSpy).toHaveBeenCalled();
      expect(reenabledBootstrap.localProcessedFreshness).toBe('fresh');
      expect(reenabledBootstrap.startupMemory?.injectedText).toContain('Stored startup memory that must stay skipped when memory daemon is off');
    } finally {
      runSpy.mockRestore();
    }
  });

  it('when memory_injection_set is disabled: global user_private preferences and project memories disappear while Managed Skills remain injected', async () => {
    vi.stubEnv(memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.skills), '1');

    tempProjectDir = await mkdtemp(join(tmpdir(), 'runtime-skill-injection-toggle-'));
    const skillDir = join(tempProjectDir, '.imc', 'skills', 'testing');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(tempProjectDir, '.imc', 'skills', SKILL_REGISTRY_FILE_NAME), JSON.stringify({
      schemaVersion: SKILL_REGISTRY_SCHEMA_VERSION,
      generatedAt: 1000,
      entries: [{
        schemaVersion: SKILL_REGISTRY_SCHEMA_VERSION,
        key: 'testing/always-skill',
        layer: 'project_escape_hatch',
        metadata: {
          schemaVersion: 1,
          name: 'always-skill',
          category: 'testing',
          description: 'Skill that remains injected even when memory injection is disabled.',
        },
        path: join(skillDir, 'always-skill.md'),
        displayPath: '.imc/skills/testing/always-skill.md',
        uri: makeSkillUri('project_escape_hatch', 'testing/always-skill'),
        fingerprint: 'always-skill-fp',
        updatedAt: 1000,
      }],
    }, null, 2));

    const namespace = {
      scope: 'personal' as const,
      projectId: 'github.com/acme/repo',
      userId: 'owner-1',
    };
    const nsRow = ensureContextNamespace(namespace);

    // 1. Write project observation
    writeContextObservation({
      namespaceId: nsRow.id,
      scope: 'personal',
      class: 'fact',
      origin: 'agent_learned',
      fingerprint: 'fp-proj-obs',
      content: { text: 'Project fact that must disappear when injection is off' },
      state: 'active',
      now: Date.now(),
    });

    // 2. Write global user_private preference
    const globalNs = ensureContextNamespace({ scope: 'user_private', userId: 'owner-1' });
    writeContextObservation({
      namespaceId: globalNs.id,
      scope: 'user_private',
      class: 'note',
      origin: 'agent_learned',
      fingerprint: 'fp-global-pref',
      content: { text: 'Global user preference that must disappear when injection is off' },
      state: 'active',
      now: Date.now(),
    });

    // 3. Normal bootstrap with memory injection enabled (default)
    const enabledBootstrap = await resolveTransportContextBootstrap({
      projectDir: tempProjectDir,
      transportConfig: { sharedContextNamespace: namespace },
    });
    expect(enabledBootstrap.startupMemory?.injectedText).toContain('testing/always-skill');
    expect(enabledBootstrap.startupMemory?.injectedText).toContain('Project fact that must disappear');
    expect(enabledBootstrap.startupMemory?.injectedText).toContain('Global user preference that must disappear');

    // 4. Disable memory injection
    await setMemoryInjectionEnabled(namespace, false);

    const disabledBootstrap = await resolveTransportContextBootstrap({
      projectDir: tempProjectDir,
      transportConfig: { sharedContextNamespace: namespace },
    });
    // Managed Skills remain injected!
    expect(disabledBootstrap.startupMemory?.injectedText).toContain('testing/always-skill');
    // Global user preference & project fact have disappeared!
    expect(disabledBootstrap.startupMemory?.injectedText).not.toContain('Project fact that must disappear');
    expect(disabledBootstrap.startupMemory?.injectedText).not.toContain('Global user preference that must disappear');

    // 5. Re-enable memory injection restores memory
    await setMemoryInjectionEnabled(namespace, true);
    const reenabledBootstrap = await resolveTransportContextBootstrap({
      projectDir: tempProjectDir,
      transportConfig: { sharedContextNamespace: namespace },
    });
    expect(reenabledBootstrap.startupMemory?.injectedText).toContain('testing/always-skill');
    expect(reenabledBootstrap.startupMemory?.injectedText).toContain('Project fact that must disappear');
    expect(reenabledBootstrap.startupMemory?.injectedText).toContain('Global user preference that must disappear');
  });

  it('uses async non-blocking SSH alias resolution in production bootstrap when cold sync resolution cannot resolve aliases', async () => {
    const originUrl = 'git@gitlab-custom-bootstrap:org/sub/repo.git';
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: originUrl,
      },
    });

    // Counterexample: on a cold cache, sync resolve() stays non-blocking and isolates unverified aliases.
    const coldService = new GitOriginRepositoryIdentityService();
    const coldSync = coldService.resolve({ originUrl });
    expect(coldSync.sshVerified).toBe(false);
    expect(coldSync.key).not.toBe('gitlab-custom-bootstrap/org/sub/repo');
    expect(coldSync.key).not.toBe('10.20.30.211:2222/org/sub/repo');

    let timerTickedWhileSshPending = false;
    const sshMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { stdout: 'hostname 10.20.30.211\nport 2222\n', stderr: '' };
    });
    setRepoExecFile({
      offMain: sshMock as never,
      offMainIdempotent: sshMock as never,
    });

    const bootstrapPromise = resolveTransportContextBootstrap({
      projectDir: '/tmp/project-ssh-alias',
      transportConfig: {},
    });
    setTimeout(() => {
      timerTickedWhileSshPending = true;
    }, 5);

    const result = await bootstrapPromise;
    expect(timerTickedWhileSshPending).toBe(true);
    expect(sshMock).toHaveBeenCalledWith('ssh', ['-G', 'git@gitlab-custom-bootstrap'], { timeout: 3000 });
    expect(result.namespace).toEqual({
      scope: 'personal',
      projectId: '10.20.30.211:2222/org/sub/repo',
    });
  });

  it('falls back safely without throwing URIError when originUrl has malformed percent-encoding', async () => {
    detectRepoMock.mockResolvedValue({
      info: {
        remoteUrl: 'ssh://%ZZ@gitlab.corp.com/org/sub/repo.git',
      },
    });
    const result = await resolveTransportContextBootstrap({
      projectDir: '/tmp/malformed-ssh-bootstrap',
      transportConfig: {},
    });
    expect(result.namespace.scope).toBe('personal');
    expect(result.namespace.projectId).toMatch(/^local\/[0-9a-f]{12}$/);
    expect(result.diagnostics).toContain('namespace:local-fallback');
  });
});
