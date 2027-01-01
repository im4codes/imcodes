import {
  MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
  MCP_TOOL_DISCOVERY_NAME,
  MCP_TOOL_GROUP_QUERY_PREFIX,
  MCP_TOOL_GROUPS,
} from '../../shared/mcp-tool-discovery.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  MEMORY_MCP_CAPS,
  MEMORY_MCP_TOOL_NAME_LIST,
  MEMORY_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import { ALIAS_MCP_TOOLS } from '../../shared/alias-types.js';
import { MESSAGE_PIN_MCP_TOOLS } from '../../shared/message-pins.js';
import { MEMORY_FEATURE_FLAGS_BY_NAME, memoryFeatureFlagEnvKey } from '../../shared/feature-flags.js';
import { MEMORY_MCP_ENV_KEYS, buildMemoryMcpServerEnv } from '../../shared/memory-mcp-env.js';
import {
  PROJECT_PREFERENCES_BLOCK_END,
  PROJECT_PREFERENCES_BLOCK_START,
  extractProjectPreferencesBlock,
} from '../../shared/preference-identity-sync.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentityProjectKey } from '../../shared/session-identity.js';
import { makeMemoryShortRef } from '../../src/context/memory-short-ref.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import { resolveMemoryMcpMaxRssBytes } from '../../src/daemon/memory-mcp-server.js';
import {
  getLocalSessionIdentityProfile,
  resetIdentityStoreCacheForTests,
} from '../../src/daemon/session-identity-local-store.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import {
  archiveEventsForMaterialization,
  ensureContextNamespace,
  listContextObservations,
  recordContextEvent,
  resetContextStoreForTests,
  upsertMemoryShortRefs,
  writeContextObservation,
  writeProcessedProjection,
} from '../../src/store/context-store.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

const USER_ID = 'memory-mcp-e2e-user';
const PROJECT_NAME = 'e2e-memory-mcp';
const SERVER_ID = 'srv-memory-mcp-e2e';
const SESSION_NAME = 'deck_sub_e2e_memory_mcp';
const namespace = { scope: 'user_private' as const, userId: USER_ID, projectId: PROJECT_NAME };

function structured(result: unknown): Record<string, unknown> {
  const record = result as { structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
  if (record.structuredContent) return record.structuredContent;
  const text = record.content?.find((entry) => typeof entry.text === 'string')?.text;
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

async function withStdioClient(
  env: Record<string, string>,
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const client = new Client({ name: 'memory-mcp-interface-e2e', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
    cwd: process.cwd(),
    env,
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    await fn(client);
  } finally {
    await client.close();
  }
}

async function activateToolGroup(client: Client, toolName: string): Promise<Record<string, unknown>> {
  const group = MCP_TOOL_GROUPS.find((candidate) => candidate.tools.includes(toolName));
  if (!group) throw new Error(`no MCP tool group contains ${toolName}`);
  return structured(await client.callTool({
    name: MCP_TOOL_DISCOVERY_NAME,
    arguments: { query: `${MCP_TOOL_GROUP_QUERY_PREFIX}${group.id}` },
  }));
}

describe('memory MCP interface e2e', () => {
  let tempDbDir: string;
  let projectRoot: string;
  let serverConfigDir: string;
  let serverConfigPath: string;

  let testHome: string;
  const previousHome = process.env.HOME;

  beforeEach(async () => {
    // The session store and the MCP child resolve ~/.imcodes from HOME; never
    // let them reach the real one (the store refuses it under vitest).
    testHome = await mkdtemp(join(tmpdir(), 'e2e-memory-mcp-home-'));
    process.env.HOME = testHome;
    tempDbDir = await createIsolatedSharedContextDb('memory-mcp-interface-e2e');
    projectRoot = await mkdtemp(join(tmpdir(), 'e2e-memory-mcp-project-'));
    serverConfigDir = await mkdtemp(join(tmpdir(), 'e2e-memory-mcp-server-'));
    serverConfigPath = join(serverConfigDir, 'server.json');
    process.env.IMCODES_SERVER_CONFIG_PATH = serverConfigPath;
    await writeFile(serverConfigPath, JSON.stringify({ userId: USER_ID }), 'utf8');
  });

  afterEach(async () => {
    delete process.env.IMCODES_SERVER_CONFIG_PATH;
    delete process.env.IMCODES_SESSION_IDENTITIES_DB_PATH;
    resetIdentityStoreCacheForTests();
    resetContextStoreForTests();
    await cleanupIsolatedSharedContextDb(tempDbDir);
    await rm(projectRoot, { recursive: true, force: true });
    await rm(serverConfigDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(testHome, { recursive: true, force: true });
  });

  function identityDbPath(): string {
    return join(testHome, '.imcodes', 'identities.sqlite');
  }

  function childEnv(): Record<string, string> {
    return {
      ...buildMemoryMcpServerEnv({
        [MEMORY_MCP_ENV_KEYS.USER_ID]: USER_ID,
        [MEMORY_MCP_ENV_KEYS.NAMESPACE]: JSON.stringify(namespace),
        [MEMORY_MCP_ENV_KEYS.SESSION_NAME]: SESSION_NAME,
        [MEMORY_MCP_ENV_KEYS.PROJECT_NAME]: PROJECT_NAME,
        [MEMORY_MCP_ENV_KEYS.PROJECT_ROOT]: projectRoot,
        [MEMORY_MCP_ENV_KEYS.SERVER_ID]: SERVER_ID,
      }, {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        IMCODES_SERVER_TOKEN: 'must-not-leak',
        OPENAI_API_KEY: 'must-not-leak',
      }),
      IMCODES_CONTEXT_DB_PATH: process.env.IMCODES_CONTEXT_DB_PATH!,
      IMCODES_SESSION_IDENTITIES_DB_PATH: identityDbPath(),
      IMCODES_SERVER_CONFIG_PATH: serverConfigPath,
      [memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.namespaceRegistry)]: 'true',
      [memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.observationStore)]: 'true',
      [memoryFeatureFlagEnvKey(MEMORY_FEATURE_FLAGS_BY_NAME.preferences)]: 'true',
    };
  }

  it('budgets semantic-search RSS growth relative to the stdio process baseline', () => {
    const mib = 1024 * 1024;
    expect(resolveMemoryMcpMaxRssBytes({}, 300 * mib)).toBe(1580 * mib);
  });

  it('runs the real stdio server, exposes the registered shared tools, and persists runtime-derived preference provenance', async () => {
    await withStdioClient(childEnv(), async (client) => {
      const listed = await client.listTools();
      const listedNames = listed.tools.map((tool) => tool.name);
      // The MCP process hosts memory plus exact server-backed alias and pin
      // stores; assert each independent surface is present
      // (order-independent). Mirrors test/daemon/memory-mcp-server.test.ts.
      // Core tools are listed without a discovery round-trip; only the heavy
      // pins, controlled-machine, file-transfer and computer-use surfaces stay lazy, so
      // assert both directions rather than the whole catalog.
      expect(listedNames).toEqual(expect.arrayContaining([...MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE]));
      expect(listedNames).not.toContain(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE);
      expect(listedNames).not.toContain(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL);
      expect(listedNames).toEqual(expect.arrayContaining([
        ALIAS_MCP_TOOLS.RESOLVE,
        ALIAS_MCP_TOOLS.LIST,
        ALIAS_MCP_TOOLS.SAVE,
        ALIAS_MCP_TOOLS.DELETE,
      ]));
      expect(listedNames).not.toContain(MESSAGE_PIN_MCP_TOOLS.LIST);

      const activated = await activateToolGroup(client, MESSAGE_PIN_MCP_TOOLS.LIST);
      expect(activated).toMatchObject({
        status: 'ok',
        activated: expect.arrayContaining([
          MESSAGE_PIN_MCP_TOOLS.LIST,
          MESSAGE_PIN_MCP_TOOLS.GET,
          MESSAGE_PIN_MCP_TOOLS.SAVE,
          MESSAGE_PIN_MCP_TOOLS.DELETE,
        ]),
      });
      const expandedNames = (await client.listTools()).tools.map((tool) => tool.name);
      expect(expandedNames).toEqual(expect.arrayContaining([
        ...MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
        MESSAGE_PIN_MCP_TOOLS.LIST,
        MESSAGE_PIN_MCP_TOOLS.GET,
        MESSAGE_PIN_MCP_TOOLS.SAVE,
        MESSAGE_PIN_MCP_TOOLS.DELETE,
      ]));

      const expectedProjectKey = sessionIdentityProjectKey({
        contextNamespace: namespace,
        project: PROJECT_NAME,
      });
      const saved = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
        arguments: {
          text: 'Prefer compact MCP answers in e2e verification.',
          sourceSessionName: 'deck_sub_forged',
          sourceProjectName: 'evil-project',
          sourceServerId: 'evil-server',
          projectRoot: '/tmp/evil-root',
        },
      }));

      expect(saved).toMatchObject({
        status: 'ok',
        state: 'active',
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
        projectKey: expectedProjectKey,
        action: 'added',
        deduplicated: false,
      });
      const savedSerialized = JSON.stringify(saved);
      expect(savedSerialized).not.toContain('forged');
      expect(savedSerialized).not.toContain('evil-project');
      expect(savedSerialized).not.toContain('evil-server');
      expect(savedSerialized).not.toContain('evil-root');
      expect(savedSerialized).not.toContain('must-not-leak');
      expect(JSON.stringify(listed)).not.toContain('must-not-leak');
    });

    const expectedProjectKey = sessionIdentityProjectKey({
      contextNamespace: namespace,
      project: PROJECT_NAME,
    });
    process.env.IMCODES_SESSION_IDENTITIES_DB_PATH = identityDbPath();
    resetIdentityStoreCacheForTests();
    const profile = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, expectedProjectKey);
    expect(profile).not.toBeNull();
    expect(profile?.content).toContain(PROJECT_PREFERENCES_BLOCK_START);
    expect(profile?.content).toContain(PROJECT_PREFERENCES_BLOCK_END);
    expect(extractProjectPreferencesBlock(profile?.content).items).toContain(
      'Prefer compact MCP answers in e2e verification.',
    );
    const serialized = profile?.content ?? '';
    expect(serialized).not.toContain('forged');
    expect(serialized).not.toContain('evil-project');
    expect(serialized).not.toContain('evil-server');
    expect(serialized).not.toContain('evil-root');
    expect(serialized).not.toContain('must-not-leak');

    // `save_preference` writes exclusively to project identity with no dual-write to legacy SQLite observations.
    resetContextStoreForTests();
    expect(listContextObservations({ class: 'preference' })).toHaveLength(0);
  });

  it('rejects oversized stdio observation writes before persistence', async () => {
    await withStdioClient(childEnv(), async (client) => {
      const rejected = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: 'x'.repeat(MEMORY_MCP_CAPS.OBSERVATION_CONTENT_MAX_BYTES + 1),
          tags: ['e2e'],
        },
      }));

      expect(rejected).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.WRITE_QUOTA_EXCEEDED,
      });
    });

    resetContextStoreForTests();
    expect(listContextObservations()).toHaveLength(0);
  });

  it('saves an observation, finds it by exact MCP search, and expands source text by observationId or short ref', async () => {
    const text = 'mock server alpha lives at alpha.test.im.codes for MCP observation recall e2e';
    await withStdioClient(childEnv(), async (client) => {
      const saved = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
        arguments: {
          content: text,
          tags: ['e2e'],
          turnId: 'turn-observation-e2e',
        },
      }));
      expect(saved).toMatchObject({ status: 'ok', state: 'active' });
      const observationId = String(saved.observationId);

      const search = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
        arguments: {
          query: 'alpha.test.im.codes',
          limit: 5,
        },
      }));
      expect(search).toMatchObject({ status: 'ok' });
      const items = search.items as Array<Record<string, unknown>>;
      const expectedRef = makeMemoryShortRef('observation', observationId);
      expect(items[0]).toMatchObject({
        observationId,
        ref: expectedRef,
        recordKind: 'observation',
        matchKind: 'exact',
        sourceLookup: {
          tool: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
          kind: 'observation',
          observationId,
        },
      });
      expect(items[0].ref).not.toBe(observationId);

      const sources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: items[0].sourceLookup as Record<string, unknown>,
      }));
      expect(sources).toMatchObject({
        status: 'ok',
        observationId,
        sourceEventCount: 1,
        sources: [
          expect.objectContaining({
            eventId: 'turn-observation-e2e',
            status: 'observation',
            content: text,
          }),
        ],
      });

      const shortRefSources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: {
          ref: expectedRef,
          kind: 'observation',
        },
      }));
      expect(shortRefSources).toMatchObject({
        status: 'ok',
        observationId,
        sourceEventCount: 1,
        sources: [
          expect.objectContaining({
            eventId: 'turn-observation-e2e',
            status: 'observation',
            content: text,
          }),
        ],
      });
    });
  });

  it('redeems and mutates refs persisted after the independent MCP process starts', async () => {
    // The MCP project scoping layer intentionally maps user_private to the
    // project-local personal namespace before resolving refs.
    const lateRefNamespace = {
      scope: 'personal' as const,
      userId: USER_ID,
      projectId: PROJECT_NAME,
    };
    const readable = writeProcessedProjection({
      namespace: lateRefNamespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-late-ref-readable'],
      summary: 'projection persisted after MCP startup remains directly redeemable',
      content: { ownerUserId: USER_ID, eventCount: 1 },
      origin: 'chat_compacted',
      createdAt: 1_100,
      updatedAt: 1_100,
    });
    const manageable = writeProcessedProjection({
      namespace: lateRefNamespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-late-ref-manageable'],
      summary: 'projection persisted after MCP startup remains manageable by ref',
      content: { ownerUserId: USER_ID, eventCount: 1 },
      origin: 'chat_compacted',
      createdAt: 1_200,
      updatedAt: 1_200,
    });
    const observationNamespace = ensureContextNamespace(lateRefNamespace, 1_250);
    const observation = writeContextObservation({
      namespaceId: observationNamespace.id,
      scope: lateRefNamespace.scope,
      class: 'note',
      origin: 'agent_learned',
      fingerprint: 'late-cross-process-observation-ref',
      content: { text: 'observation persisted after MCP startup remains directly redeemable' },
      text: 'observation persisted after MCP startup remains directly redeemable',
      sourceEventIds: ['evt-late-ref-observation'],
      state: 'active',
      now: 1_250,
    });
    const readableRef = makeMemoryShortRef('projection', readable.id);
    const manageableRef = makeMemoryShortRef('projection', manageable.id);
    const observationRef = makeMemoryShortRef('observation', observation.id);

    await withStdioClient(childEnv(), async (client) => {
      // Ensure the child is fully started before another process writes these
      // rows. No search/list call is allowed to register them in the child Map.
      await client.listTools();
      upsertMemoryShortRefs([
        { ref: readableRef, kind: 'projection', id: readable.id },
        { ref: manageableRef, kind: 'projection', id: manageable.id },
        { ref: observationRef, kind: 'observation', id: observation.id },
      ].map((entry, index) => ({
        ...entry,
        namespaceKey: JSON.stringify([
          lateRefNamespace.scope,
          lateRefNamespace.userId,
          lateRefNamespace.projectId,
          '',
          '',
        ]),
        namespaceJson: JSON.stringify(lateRefNamespace),
        lastSeenAt: Date.now() + index,
      })));

      const sources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: { ref: readableRef, kind: 'projection' },
      }));
      expect(sources).toMatchObject({
        status: 'ok',
        projectionId: readable.id,
        sourceEventCount: 1,
        projectionSource: expect.objectContaining({
          eventId: 'evt-late-ref-readable',
          content: readable.summary,
        }),
      });

      const observationSources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: { ref: observationRef, kind: 'observation' },
      }));
      expect(observationSources).toMatchObject({
        status: 'ok',
        observationId: observation.id,
        sourceEventCount: 1,
        sources: [
          expect.objectContaining({
            eventId: 'evt-late-ref-observation',
            status: 'observation',
            content: 'observation persisted after MCP startup remains directly redeemable',
          }),
        ],
      });

      const activated = await activateToolGroup(client, MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY);
      expect(activated).toMatchObject({
        status: 'ok',
        activated: expect.arrayContaining([MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY]),
      });
      const archived = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY,
        arguments: { ref: manageableRef },
      }));
      expect(archived).toMatchObject({
        status: 'ok',
        projectionId: manageable.id,
        changed: true,
      });
    });
  });

  it('finds a projection by MCP search and expands summary fallback by projectionId or short ref', async () => {
    const projection = writeProcessedProjection({
      namespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-missing-projection-e2e'],
      summary: 'mock projection fallback source mentions alpha.test.im.codes for MCP expansion',
      content: { ownerUserId: USER_ID, eventCount: 2 },
      origin: 'chat_compacted',
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    await withStdioClient(childEnv(), async (client) => {
      const activated = await activateToolGroup(client, MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES);
      expect(activated).toMatchObject({
        status: 'ok',
        activated: expect.arrayContaining([MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES]),
      });
      const listed = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES,
        arguments: {
          limit: 5,
        },
      }));
      expect(listed).toMatchObject({ status: 'ok' });
      const listedItems = listed.items as Array<Record<string, unknown>>;
      expect(listedItems.find((item) => item.projectionId === projection.id)).toMatchObject({
        projectionId: projection.id,
        ref: makeMemoryShortRef('projection', projection.id),
        recordKind: 'projection',
        projectionClass: 'recent_summary',
        sourceLookup: {
          tool: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
          kind: 'projection',
          projectionId: projection.id,
        },
      });

      const search = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
        arguments: {
          query: 'alpha.test.im.codes MCP expansion',
          limit: 5,
        },
      }));
      expect(search).toMatchObject({ status: 'ok' });
      const items = search.items as Array<Record<string, unknown>>;
      const hit = items.find((item) => item.projectionId === projection.id);
      expect(hit).toMatchObject({
        projectionId: projection.id,
        recordKind: 'projection',
        sourceLookup: {
          tool: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
          kind: 'projection',
          projectionId: projection.id,
        },
      });
      expect(['exact', 'semantic', 'trigram']).toContain(hit?.matchKind);
      const expectedRef = makeMemoryShortRef('projection', projection.id);
      expect(hit?.ref).toBe(expectedRef);

      const sources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: hit?.sourceLookup as Record<string, unknown>,
      }));
      expect(sources).toMatchObject({
        status: 'ok',
        projectionId: projection.id,
        sourceEventCount: 1,
        partial: false,
        projectionSource: expect.objectContaining({
          eventId: 'evt-missing-projection-e2e',
          status: 'projection',
          content: projection.summary,
        }),
        sources: [
          expect.objectContaining({
            eventId: 'evt-missing-projection-e2e',
            status: 'projection',
            content: projection.summary,
          }),
        ],
      });
      expect(JSON.stringify(sources)).not.toContain('ownerUserId');

      const shortRefSources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: {
          ref: expectedRef,
          kind: 'projection',
        },
      }));
      expect(shortRefSources).toMatchObject({
        status: 'ok',
        projectionId: projection.id,
        sourceEventCount: 1,
        projectionSource: expect.objectContaining({
          eventId: 'evt-missing-projection-e2e',
          status: 'projection',
          content: projection.summary,
        }),
        sources: [
          expect.objectContaining({
            eventId: 'evt-missing-projection-e2e',
            status: 'projection',
            content: projection.summary,
          }),
        ],
      });
    });
  });

  it('expands legacy personal projection raw sources after MCP search', async () => {
    const legacyNamespace = { scope: 'personal' as const, projectId: PROJECT_NAME };
    const event = recordContextEvent({
      id: 'evt-legacy-projection-e2e',
      target: { namespace: legacyNamespace, kind: 'session' as const, sessionName: SESSION_NAME },
      eventType: 'assistant.turn',
      content: 'legacy personal MCP source content for alpha.test.im.codes',
      createdAt: 2_000,
    });
    archiveEventsForMaterialization([event], 2_100);
    const projection = writeProcessedProjection({
      namespace: legacyNamespace,
      class: 'recent_summary',
      sourceEventIds: ['evt-legacy-projection-e2e'],
      summary: 'legacy personal MCP summary alpha.test.im.codes',
      content: {},
      origin: 'chat_compacted',
      createdAt: 2_000,
      updatedAt: 2_000,
    });

    await withStdioClient({
      ...childEnv(),
      [MEMORY_MCP_ENV_KEYS.NAMESPACE]: JSON.stringify({ scope: 'personal', userId: USER_ID, projectId: PROJECT_NAME }),
    }, async (client) => {
      const search = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
        arguments: {
          query: 'legacy personal MCP summary',
          limit: 5,
        },
      }));
      const items = search.items as Array<Record<string, unknown>>;
      const hit = items.find((item) => item.projectionId === projection.id);
      expect(hit).toMatchObject({
        projectionId: projection.id,
        recordKind: 'projection',
      });

      const sources = structured(await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        arguments: hit?.sourceLookup as Record<string, unknown>,
      }));
      expect(sources).toMatchObject({
        status: 'ok',
        projectionId: projection.id,
        sourceEventCount: 1,
        projectionSource: expect.objectContaining({
          eventId: 'evt-legacy-projection-e2e',
          status: 'projection',
          content: 'legacy personal MCP summary alpha.test.im.codes',
        }),
        partial: false,
        sources: [
          expect.objectContaining({
            eventId: 'evt-legacy-projection-e2e',
            status: 'archived',
            content: 'legacy personal MCP source content for alpha.test.im.codes',
          }),
        ],
      });
    });
  });

  it('covers sub-session send and cron scope through the MCP handlers', async () => {
    const runId = Math.random().toString(36).slice(2, 8);
    const mainSession = `deck_e2emcp_${runId}_brain`;
    const subSession = `deck_sub_e2e_mcp_${runId}`;
    const targetOne = `deck_e2emcp_${runId}_w1`;
    const targetTwo = `deck_e2emcp_${runId}_w2`;
    const otherProject = `deck_e2eother_${runId}_w1`;
    const targetFile = join(projectRoot, 'docs', 'plan.md');
    await mkdir(join(projectRoot, 'docs'), { recursive: true });
    await writeFile(targetFile, 'DO_NOT_SEND_FILE_BYTES', 'utf8');

    const sessions = [
      sessionRecord(mainSession, PROJECT_NAME, 'brain', projectRoot),
      sessionRecord(subSession, subSession, 'w1', projectRoot, { parentSession: mainSession, label: 'MCP Worker' }),
      sessionRecord(targetOne, PROJECT_NAME, 'w1', projectRoot, { label: 'Friendly Worker' }),
      sessionRecord(targetTwo, PROJECT_NAME, 'w2', projectRoot, { label: 'Second Worker' }),
      sessionRecord(otherProject, 'e2e-other-project', 'w1', projectRoot),
    ];
    const deliveries: Array<{ target: string; message: string }> = [];
    const fetches: Array<{ url: string; init: RequestInit; body: Record<string, unknown> | null }> = [];
    const dispatchMessage = vi.fn(async (target: (typeof sessions)[number], message: string) => {
      if (target.name === targetTwo) throw new Error('failed with Bearer secret-token\n    at stack line');
      deliveries.push({ target: target.name, message });
    });
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
      fetches.push({ url: String(url), init: init ?? {}, body });
      return new Response(JSON.stringify({ ok: true, body }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    const caller: McpRuntimeCaller = {
      userId: USER_ID,
      namespace,
      sessionName: subSession,
      projectName: null,
      projectRoot,
      serverId: SERVER_ID,
      transport: 'in_process',
    };
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: {
        listSessions: () => sessions,
        getSession: (name) => sessions.find((session) => session.name === name),
        dispatchMessage,
      },
      cronOptions: {
        endpoint: {
          serverId: SERVER_ID,
          workerUrl: 'https://worker.invalid/root/',
          token: 'daemon-server-token',
        },
        fetchImpl,
        nowMs: () => Date.now(),
      },
    });

    const targets = await handlers[MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS]({});
    expect(targets).toMatchObject({ status: 'ok' });
    expect((targets.items as Array<Record<string, unknown>>).map((item) => item.target)).toEqual([mainSession, targetOne, targetTwo]);
    expect(JSON.stringify(targets)).not.toContain(otherProject);
    expect(JSON.stringify(targets)).not.toContain(projectRoot);

    const labelRejected = await handlers[MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]({
      target: 'Friendly Worker',
      message: 'label should not resolve on MCP path',
    });
    expect(labelRejected).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    expect(dispatchMessage).not.toHaveBeenCalled();

    const sent = await handlers[MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]({
      target: targetOne,
      message: 'Please inspect the referenced plan.',
      files: ['docs/plan.md'],
      reply: true,
      idempotencyKey: `send-${runId}`,
    });
    expect(sent).toMatchObject({ status: 'accepted' });
    expect(deliveries.at(-1)).toMatchObject({ target: targetOne });
    expect(deliveries.at(-1)?.message).toContain('Referenced files:\n- docs/plan.md');
    expect(deliveries.at(-1)?.message).toContain(JSON.stringify(subSession));
    expect(deliveries.at(-1)?.message).not.toContain('DO_NOT_SEND_FILE_BYTES');

    const partial = await handlers[MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]({
      broadcast: true,
      message: 'Broadcast partial delivery check.',
      idempotencyKey: `partial-${runId}`,
    });
    expect(partial).toMatchObject({
      status: 'accepted',
      partial: true,
      deliveries: expect.arrayContaining([
        expect.objectContaining({ target: mainSession, status: 'delivered' }),
        expect.objectContaining({ target: targetOne, status: 'delivered' }),
        expect.objectContaining({ target: targetTwo, status: 'failed' }),
      ]),
    });
    expect(JSON.stringify(partial)).not.toContain('secret-token');
    expect(JSON.stringify(partial)).not.toContain('stack line');

    const cronCreated = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_CREATE]({
      name: 'MCP e2e scheduled send',
      cronExpr: '*/30 * * * *',
      projectName: PROJECT_NAME,
      targetSessionName: targetOne,
      action: {
        type: 'send',
        target: targetOne,
        message: 'Scheduled MCP e2e send',
        sourceSessionName: 'deck_sub_forged',
        sourceProjectName: 'evil-project',
        sourceServerId: 'evil-server',
      },
      sourceSessionName: 'deck_sub_top_level_forged',
      serverId: 'evil-server',
      token: 'evil-token',
    });
    expect(cronCreated).toMatchObject({ status: 'ok' });
    expect(fetches.at(-1)?.url).toBe(`https://worker.invalid/root/api/server/${SERVER_ID}/cron`);
    // The cron API acts as the server owner: it needs the daemon's own server token, never the caller-supplied one.
    expect(fetches.at(-1)?.init.headers).toMatchObject({ 'X-Server-Id': SERVER_ID, Authorization: 'Bearer daemon-server-token' });
    expect(JSON.stringify(fetches.at(-1)?.init.headers)).not.toContain('evil-token');
    expect(fetches.at(-1)?.body).toMatchObject({
      serverId: SERVER_ID,
      projectName: PROJECT_NAME,
      // Main session targets normalize to targetRole + targetSessionName: null
      // to match server cron-api.ts (which only allows deck_sub_* in targetSessionName).
      targetRole: 'w1',
      targetSessionName: null,
      action: {
        type: 'send',
        target: targetOne,
        message: 'Scheduled MCP e2e send',
        sourceSessionName: subSession,
        sourceProjectName: PROJECT_NAME,
        sourceServerId: SERVER_ID,
      },
    });
    expect(JSON.stringify(fetches.at(-1)?.body)).not.toContain('forged');
    expect(JSON.stringify(fetches.at(-1)?.body)).not.toContain('evil-project');
    expect(JSON.stringify(fetches.at(-1)?.body)).not.toContain('evil-token');

    const crossProjectCron = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_LIST]({
      projectName: 'e2e-other-project',
    });
    expect(crossProjectCron).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });

    const listedCron = await handlers[MEMORY_MCP_TOOL_NAMES.CRON_LIST]({ limit: 999 });
    expect(listedCron).toMatchObject({ status: 'ok', limit: 100 });
    expect(fetches.at(-1)?.url).toBe(`https://worker.invalid/root/api/server/${SERVER_ID}/cron?limit=100&projectName=${PROJECT_NAME}`);
  });
});

function sessionRecord(
  name: string,
  projectName: string,
  role: 'brain' | 'w1' | 'w2',
  projectDir: string,
  extra: Record<string, unknown> = {},
) {
  return {
    name,
    sessionInstanceId: `instance_${name}`,
    runtimeEpoch: `epoch_${name}`,
    projectName,
    role,
    agentType: 'codex-sdk',
    projectDir,
    state: 'running',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 2,
    ...extra,
  };
}
