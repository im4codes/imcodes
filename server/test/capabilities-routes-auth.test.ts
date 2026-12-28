import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  CAPABILITY_CONFIRMATION_DECISION,
  CAPABILITY_KIND,
  CAPABILITY_MANAGE_ACTION,
  CAPABILITY_SCOPE,
  CAPABILITY_SOURCE_KIND,
  CAPABILITY_STATE,
} from '../../shared/capability-management.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../shared/auth-token-types.js';
import { API_KEY_SCOPE_BIND_ONLY } from '../../shared/api-key-bind.js';
import { COOKIE_SESSION } from '../../shared/cookie-names.js';
import { NODE_ROLE, NODE_ROLE_REFUSAL } from '../../shared/remote-exec.js';
import { SHARED_MACHINE_AUTHORITY_HEADER, SHARED_MACHINE_AUTHORITY_TYPE } from '../../shared/shared-machine-authority.js';
import type { Env } from '../src/env.js';
import type { CapabilityItemView, CapabilityOperationView } from '../src/db/capabilities.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';

const SIGNING_KEY = 'test-capabilities-auth-signing-key-32b!';
const OWNER_USER_ID = 'user-interactive-1';
const DISABLED_USER_ID = 'user-disabled-1';
const OTHER_USER_ID = 'user-other-2';
const OWNER_SERVER_ID = 'srv-owner-full-1';
const OWNER_OFFLINE_SERVER_ID = 'srv-owner-offline-1';
const CONTROLLED_SERVER_ID = 'srv-controlled-1';
const OTHER_SERVER_ID = 'srv-other-full-2';
const OWNER_DAEMON_TOKEN = 'daemon-token-owner-full-1';
const CONTROLLED_DAEMON_TOKEN = 'daemon-token-controlled-1';
const BIND_ONLY_KEY = 'deck_bind_only_test_key_123456';

const createOperationMock = vi.fn();
const confirmOperationMock = vi.fn();
const cancelOperationMock = vi.fn();
const manageCapabilityMock = vi.fn();
const resolveManageTargetMock = vi.fn();
const listCapabilitiesMock = vi.fn();
const listRecentOperationsMock = vi.fn();
const getCapabilityMock = vi.fn();
const getOperationMock = vi.fn();
const listAuditMock = vi.fn();
const broadcastCapabilitySyncMock = vi.fn();

const bridgeRegistry = new Map<string, {
  ownerUserId: string;
  nodeRole: string;
  dispatchInstall: ReturnType<typeof vi.fn>;
  dispatchConfirm: ReturnType<typeof vi.fn>;
  dispatchCancel: ReturnType<typeof vi.fn>;
  dispatchManage: ReturnType<typeof vi.fn>;
}>();

vi.mock('../src/db/capabilities.js', () => ({
  listCapabilities: (...args: unknown[]) => listCapabilitiesMock(...args),
  listRecentCapabilityOperations: (...args: unknown[]) => listRecentOperationsMock(...args),
  getCapability: (...args: unknown[]) => getCapabilityMock(...args),
  getCapabilityOperation: (...args: unknown[]) => getOperationMock(...args),
  createInstallOperation: (...args: unknown[]) => createOperationMock(...args),
  confirmCapabilityOperation: (...args: unknown[]) => confirmOperationMock(...args),
  cancelCapabilityOperation: (...args: unknown[]) => cancelOperationMock(...args),
  manageCapability: (...args: unknown[]) => manageCapabilityMock(...args),
  resolveCapabilityManagementTarget: (...args: unknown[]) => resolveManageTargetMock(...args),
  reserveLocalCapabilityManage: vi.fn(),
  releaseLocalCapabilityManage: vi.fn(),
  failCapabilityPendingActivationByVersion: vi.fn(),
  listCapabilityAuditEvidence: (...args: unknown[]) => listAuditMock(...args),
  getCapabilitySyncSnapshot: vi.fn(),
  acknowledgeCapabilityReadiness: vi.fn(),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    broadcastCapabilitySync: (...args: unknown[]) => broadcastCapabilitySyncMock(...args),
    dispatchPendingCapabilityAuthorization: vi.fn(async () => false),
    get: (serverId: string) => {
      const entry = bridgeRegistry.get(serverId);
      return {
        canAcceptCapabilityOperation: (userId: string) =>
          Boolean(entry && entry.ownerUserId === userId && entry.nodeRole === NODE_ROLE.FULL),
        dispatchCapabilityInstall: (userId: string, frame: unknown) =>
          Boolean(entry && entry.ownerUserId === userId && entry.nodeRole === NODE_ROLE.FULL && (entry.dispatchInstall(userId, frame) ?? true)),
        dispatchCapabilityConfirmation: (userId: string, frame: unknown) =>
          Boolean(entry && entry.ownerUserId === userId && entry.nodeRole === NODE_ROLE.FULL && (entry.dispatchConfirm(userId, frame) ?? true)),
        dispatchCapabilityCancellation: (userId: string, frame: unknown) =>
          Boolean(entry && entry.ownerUserId === userId && entry.nodeRole === NODE_ROLE.FULL && (entry.dispatchCancel(userId, frame) ?? true)),
        dispatchCapabilityManage: (...args: unknown[]) => entry?.dispatchManage(...args) ?? Promise.resolve(null),
      };
    },
  },
}));

vi.mock('../src/services/capability-package-storage.js', () => ({
  issueCapabilityBlobAccess: vi.fn(),
  consumeCapabilityBlobAccess: vi.fn(),
  persistCapabilityBlobUpload: vi.fn(),
  readCapabilityBlobDownload: vi.fn(),
}));

// NOTE: authorization.js is NOT mocked — every test runs through real requireAuth(),
// real JWT/API-key/server-token resolution, and real resolveDaemonCallerAuthority().
const { capabilityRoutes } = await import('../src/routes/capabilities.js');

function makeMockDb() {
  const users = new Map<string, { id: string; status: string; sessions_valid_after: number; password_must_change: boolean }>([
    [OWNER_USER_ID, { id: OWNER_USER_ID, status: 'active', sessions_valid_after: 0, password_must_change: false }],
    [OTHER_USER_ID, { id: OTHER_USER_ID, status: 'active', sessions_valid_after: 0, password_must_change: false }],
    [DISABLED_USER_ID, { id: DISABLED_USER_ID, status: 'disabled', sessions_valid_after: 0, password_must_change: false }],
  ]);

  const servers = new Map<string, {
    id: string;
    user_id: string;
    token_hash: string;
    node_role: string;
    owner_status: string;
    sessions_valid_after: number;
    revoked_at: number | null;
  }>([
    [OWNER_SERVER_ID, {
      id: OWNER_SERVER_ID,
      user_id: OWNER_USER_ID,
      token_hash: sha256Hex(OWNER_DAEMON_TOKEN),
      node_role: NODE_ROLE.FULL,
      owner_status: 'active',
      sessions_valid_after: 0,
      revoked_at: null,
    }],
    [OWNER_OFFLINE_SERVER_ID, {
      id: OWNER_OFFLINE_SERVER_ID,
      user_id: OWNER_USER_ID,
      token_hash: sha256Hex('owner-offline-tok'),
      node_role: NODE_ROLE.FULL,
      owner_status: 'active',
      sessions_valid_after: 0,
      revoked_at: null,
    }],
    [CONTROLLED_SERVER_ID, {
      id: CONTROLLED_SERVER_ID,
      user_id: OWNER_USER_ID,
      token_hash: sha256Hex(CONTROLLED_DAEMON_TOKEN),
      node_role: NODE_ROLE.CONTROLLED,
      owner_status: 'active',
      sessions_valid_after: 0,
      revoked_at: null,
    }],
    [OTHER_SERVER_ID, {
      id: OTHER_SERVER_ID,
      user_id: OTHER_USER_ID,
      token_hash: sha256Hex('other-daemon-tok'),
      node_role: NODE_ROLE.FULL,
      owner_status: 'active',
      sessions_valid_after: 0,
      revoked_at: null,
    }],
  ]);

  const apiKeys = new Map<string, {
    id: string;
    user_id: string;
    scope: string;
    user_status: string;
    sessions_valid_after: number;
    password_must_change: boolean;
  }>([
    [sha256Hex(BIND_ONLY_KEY), {
      id: 'ak-bind-1',
      user_id: OWNER_USER_ID,
      scope: API_KEY_SCOPE_BIND_ONLY,
      user_status: 'active',
      sessions_valid_after: 0,
      password_must_change: false,
    }],
  ]);

  return {
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM servers') && sql.includes('WHERE id = $1')) {
        return servers.get(String(params[0])) ?? null;
      }
      if (sql.includes('FROM api_keys')) {
        return apiKeys.get(String(params[0])) ?? null;
      }
      if (sql.includes('FROM users') && sql.includes('WHERE id = $1')) {
        return users.get(String(params[0])) ?? null;
      }
      // Shared/group-contributed server checks return null (unshared personal host)
      return null;
    }),
    query: vi.fn(async () => []),
    execute: vi.fn(async () => ({ changes: 0 })),
  };
}

function makeOperation(overrides: Partial<CapabilityOperationView> = {}): CapabilityOperationView {
  return {
    id: 'op-1',
    itemId: 'cap-1',
    kind: 'install',
    state: 'awaiting_confirmation',
    requestSummary: {
      kind: CAPABILITY_KIND.SKILL,
      sourceKind: CAPABILITY_SOURCE_KIND.INLINE,
      scope: CAPABILITY_SCOPE.ACCOUNT,
      providers: [],
      machines: [],
      targetServerId: OWNER_SERVER_ID,
    },
    artifactDigest: 'sha256:artifact',
    auditDigest: 'sha256:audit',
    evidence: [],
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  } as CapabilityOperationView;
}

function makeItem(overrides: Partial<CapabilityItemView> = {}): CapabilityItemView {
  return {
    id: 'cap-1',
    ownerUserId: OWNER_USER_ID,
    kind: CAPABILITY_KIND.SKILL,
    name: 'sample-skill',
    displayName: 'Sample Skill',
    lifecycleState: CAPABILITY_STATE.ENABLED,
    revision: 1,
    activeVersionId: 'ver-1',
    bindings: [
      {
        id: 'bnd-1',
        scope: CAPABILITY_SCOPE.ACCOUNT,
        serverId: null,
        projectKey: null,
        sessionKey: null,
        providerFilter: [],
        machineFilter: [],
        state: CAPABILITY_STATE.ENABLED,
      },
    ],
    versions: [],
    readiness: [],
    removedAt: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  } as CapabilityItemView;
}

function makeApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api', capabilityRoutes);
  const env = {
    DB: makeMockDb(),
    JWT_SIGNING_KEY: SIGNING_KEY,
  } as unknown as Env;
  return { app, env };
}

function interactiveJwt(userId = OWNER_USER_ID, extra: Record<string, unknown> = {}): string {
  // Mirrors issueUserAuthSession(): ACCOUNT_SESSION_JWT_TYPE with NO role claim (defaults to 'member')
  return signJwt(
    {
      sub: userId,
      type: ACCOUNT_SESSION_JWT_TYPE,
      iat: Math.floor(Date.now() / 1000),
      ...extra,
    },
    SIGNING_KEY,
    3600,
  );
}

describe('capabilities routes with real requireAuth & daemon authority middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridgeRegistry.clear();
    bridgeRegistry.set(OWNER_SERVER_ID, {
      ownerUserId: OWNER_USER_ID,
      nodeRole: NODE_ROLE.FULL,
      dispatchInstall: vi.fn(() => true),
      dispatchConfirm: vi.fn(() => true),
      dispatchCancel: vi.fn(() => true),
      dispatchManage: vi.fn(async () => ({ ok: true })),
    });
    bridgeRegistry.set(OTHER_SERVER_ID, {
      ownerUserId: OTHER_USER_ID,
      nodeRole: NODE_ROLE.FULL,
      dispatchInstall: vi.fn(() => true),
      dispatchConfirm: vi.fn(() => true),
      dispatchCancel: vi.fn(() => true),
      dispatchManage: vi.fn(async () => ({ ok: true })),
    });
    listCapabilitiesMock.mockResolvedValue({ items: [makeItem()] });
    listRecentOperationsMock.mockResolvedValue([makeOperation()]);
    getCapabilityMock.mockResolvedValue(makeItem());
    getOperationMock.mockResolvedValue(makeOperation());
    listAuditMock.mockResolvedValue([]);
    createOperationMock.mockResolvedValue({ created: true, operation: makeOperation({ state: 'queued' }) });
    confirmOperationMock.mockResolvedValue({ status: 'ok', operation: makeOperation({ revision: 2, state: 'activating' }) });
    cancelOperationMock.mockResolvedValue({ status: 'ok', operation: makeOperation({ revision: 2, state: 'cancelled' }) });
    resolveManageTargetMock.mockResolvedValue({ status: 'ok', binding: makeItem().bindings[0] });
    manageCapabilityMock.mockResolvedValue({ status: 'ok', item: makeItem({ revision: 2 }), accountRevision: 2 });
    broadcastCapabilitySyncMock.mockResolvedValue(1);
  });

  it('allows interactive member JWT / browser cookie sessions on all 8 /api/capabilities routes', async () => {
    const { app, env } = makeApp();
    const jwt = interactiveJwt(OWNER_USER_ID);
    const bearer = { Authorization: `Bearer ${jwt}` };
    const cookie = { Cookie: `${COOKIE_SESSION}=${jwt}` };

    expect((await app.request(`/api/capabilities?serverId=${OWNER_SERVER_ID}`, { headers: bearer }, env)).status).toBe(200);
    expect((await app.request(`/api/capabilities/operations/op-1?serverId=${OWNER_SERVER_ID}`, { headers: bearer }, env)).status).toBe(200);
    expect((await app.request(`/api/capabilities/cap-1?serverId=${OWNER_SERVER_ID}`, { headers: bearer }, env)).status).toBe(200);
    expect((await app.request(`/api/capabilities/cap-1/audit?serverId=${OWNER_SERVER_ID}`, { headers: bearer }, env)).status).toBe(200);

    const installRes = await app.request(
      `/api/capabilities/install?serverId=${OWNER_SERVER_ID}`,
      {
        method: 'POST',
        headers: { ...bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: CAPABILITY_KIND.SKILL,
          scope: CAPABILITY_SCOPE.ACCOUNT,
          displayName: 'Test Skill',
          idempotencyKey: 'install-auth-1',
          source: { kind: CAPABILITY_SOURCE_KIND.INLINE, inlineFiles: { 'SKILL.md': '# test' } },
        }),
      },
      env,
    );
    expect(installRes.status).toBe(202);

    // Confirmation requires browser cookie (rejects Authorization header even for valid interactive JWT)
    const confirmBearerRes = await app.request(
      '/api/capabilities/operations/op-1/confirmation',
      {
        method: 'POST',
        headers: { ...bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 1, decision: CAPABILITY_CONFIRMATION_DECISION.INSTALL }),
      },
      env,
    );
    expect(confirmBearerRes.status).toBe(403);

    const confirmCookieRes = await app.request(
      '/api/capabilities/operations/op-1/confirmation',
      {
        method: 'POST',
        headers: { ...cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 1, decision: CAPABILITY_CONFIRMATION_DECISION.INSTALL }),
      },
      env,
    );
    expect(confirmCookieRes.status).toBe(200);

    const cancelRes = await app.request(
      '/api/capabilities/operations/op-1/cancel',
      {
        method: 'POST',
        headers: { ...bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 1 }),
      },
      env,
    );
    expect(cancelRes.status).toBe(200);

    const manageRes = await app.request(
      `/api/capabilities/cap-1/manage?serverId=${OWNER_SERVER_ID}`,
      {
        method: 'POST',
        headers: { ...bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: CAPABILITY_MANAGE_ACTION.DISABLE,
          expectedRevision: 1,
        }),
      },
      env,
    );
    expect(manageRes.status).toBe(200);
  });

  it('keeps owner daemon access working while rejecting unauthenticated, disabled, doc_collaborator, bind_only, controlled, participant, and cross-user server calls', async () => {
    const { app, env } = makeApp();
    const ownerDaemonHeaders = {
      'X-Server-Id': OWNER_SERVER_ID,
      Authorization: `Bearer ${OWNER_DAEMON_TOKEN}`,
    };

    // Owner full daemon continues to succeed on list
    expect((await app.request(`/api/capabilities?serverId=${OWNER_SERVER_ID}`, { headers: ownerDaemonHeaders }, env)).status).toBe(200);

    // Unauthenticated -> 401
    expect((await app.request(`/api/capabilities?serverId=${OWNER_SERVER_ID}`, {}, env)).status).toBe(401);

    // Disabled user -> 401/403
    const disabledRes = await app.request(
      `/api/capabilities?serverId=${OWNER_SERVER_ID}`,
      { headers: { Authorization: `Bearer ${interactiveJwt(DISABLED_USER_ID)}` } },
      env,
    );
    expect([401, 403]).toContain(disabledRes.status);

    // doc_collaborator JWT -> 403
    const collabRes = await app.request(
      `/api/capabilities?serverId=${OWNER_SERVER_ID}`,
      { headers: { Authorization: `Bearer ${interactiveJwt(OWNER_USER_ID, { scope: 'doc_collaborator' })}` } },
      env,
    );
    expect(collabRes.status).toBe(403);
    expect((await collabRes.json()) as { reason?: string }).toMatchObject({ reason: 'doc_collaborator_scope_restricted' });

    // bind_only API key -> 403
    const bindOnlyRes = await app.request(
      `/api/capabilities?serverId=${OWNER_SERVER_ID}`,
      { headers: { Authorization: `Bearer ${BIND_ONLY_KEY}` } },
      env,
    );
    expect(bindOnlyRes.status).toBe(403);
    expect((await bindOnlyRes.json()) as { reason?: string }).toMatchObject({ reason: 'bind_only_key_scope' });

    // controlled node daemon -> 403
    const controlledRes = await app.request(
      `/api/capabilities?serverId=${CONTROLLED_SERVER_ID}`,
      { headers: { 'X-Server-Id': CONTROLLED_SERVER_ID, Authorization: `Bearer ${CONTROLLED_DAEMON_TOKEN}` } },
      env,
    );
    expect(controlledRes.status).toBe(403);
    expect((await controlledRes.json()) as { reason?: string }).toMatchObject({ reason: NODE_ROLE_REFUSAL.CONTROLLED_NODE });

    // participant delegated daemon -> 403
    const participantAuthority = signJwt(
      {
        type: SHARED_MACHINE_AUTHORITY_TYPE,
        sub: OTHER_USER_ID,
        sourceServerId: OWNER_SERVER_ID,
        sessionName: 'deck_proj_brain',
        projectName: 'proj',
        shareTarget: { kind: 'main', serverId: OWNER_SERVER_ID, sessionName: 'deck_proj_brain' },
        actionId: 'act-1',
        iat: Math.floor(Date.now() / 1000),
      },
      SIGNING_KEY,
      300,
    );
    const participantRes = await app.request(
      `/api/capabilities?serverId=${OWNER_SERVER_ID}`,
      {
        headers: {
          ...ownerDaemonHeaders,
          [SHARED_MACHINE_AUTHORITY_HEADER]: participantAuthority,
        },
      },
      env,
    );
    expect(participantRes.status).toBe(403);
    expect((await participantRes.json()) as { error?: string; reason?: string }).toMatchObject({ error: 'forbidden' });

    // Cross-user server target on POST /capabilities/install -> 403 before bridge check or DB write
    createOperationMock.mockClear();
    const otherBridge = bridgeRegistry.get(OTHER_SERVER_ID)!;
    const ownerBridge = bridgeRegistry.get(OWNER_SERVER_ID)!;
    const crossInstallRes = await app.request(
      `/api/capabilities/install?serverId=${OTHER_SERVER_ID}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${interactiveJwt(OWNER_USER_ID)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: CAPABILITY_KIND.SKILL,
          scope: CAPABILITY_SCOPE.ACCOUNT,
          displayName: 'Cross User Skill',
          idempotencyKey: 'install-cross-user-1',
          source: { kind: CAPABILITY_SOURCE_KIND.INLINE, inlineFiles: { 'SKILL.md': '# nope' } },
        }),
      },
      env,
    );
    expect(crossInstallRes.status).toBe(403);
    expect(createOperationMock).not.toHaveBeenCalled();
    expect(otherBridge.dispatchInstall).not.toHaveBeenCalled();

    // Cross-user machine inside body.machines on POST /capabilities/install -> 403 with zero side effects
    const crossMachinesRes = await app.request(
      `/api/capabilities/install?serverId=${OWNER_SERVER_ID}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${interactiveJwt(OWNER_USER_ID)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: CAPABILITY_KIND.SKILL,
          scope: CAPABILITY_SCOPE.ACCOUNT,
          displayName: 'Cross User Machines Skill',
          idempotencyKey: 'install-cross-machines-1',
          machines: [OWNER_SERVER_ID, OTHER_SERVER_ID],
          source: { kind: CAPABILITY_SOURCE_KIND.INLINE, inlineFiles: { 'SKILL.md': '# nope' } },
        }),
      },
      env,
    );
    expect(crossMachinesRes.status).toBe(403);
    expect(createOperationMock).not.toHaveBeenCalled();
    expect(ownerBridge.dispatchInstall).not.toHaveBeenCalled();

    // Owned machine inside body.machines -> succeeds (202)
    const ownedMachinesRes = await app.request(
      `/api/capabilities/install?serverId=${OWNER_SERVER_ID}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${interactiveJwt(OWNER_USER_ID)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: CAPABILITY_KIND.SKILL,
          scope: CAPABILITY_SCOPE.ACCOUNT,
          displayName: 'Owned Machine Skill',
          idempotencyKey: 'install-owned-machines-1',
          machines: [OWNER_SERVER_ID],
          source: { kind: CAPABILITY_SOURCE_KIND.INLINE, inlineFiles: { 'SKILL.md': '# ok' } },
        }),
      },
      env,
    );
    expect(ownedMachinesRes.status).toBe(202);

    // Owned but offline server on POST /capabilities/install -> preserves 503 runtime_pending
    createOperationMock.mockClear();
    const offlineOwnedRes = await app.request(
      `/api/capabilities/install?serverId=${OWNER_OFFLINE_SERVER_ID}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${interactiveJwt(OWNER_USER_ID)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: CAPABILITY_KIND.SKILL,
          scope: CAPABILITY_SCOPE.ACCOUNT,
          displayName: 'Offline Owned Skill',
          idempotencyKey: 'install-offline-owned-1',
          source: { kind: CAPABILITY_SOURCE_KIND.INLINE, inlineFiles: { 'SKILL.md': '# offline' } },
        }),
      },
      env,
    );
    expect(offlineOwnedRes.status).toBe(503);
    expect(createOperationMock).not.toHaveBeenCalled();

    // Cross-user server target on POST /capabilities/:id/manage -> 403 with zero side effects
    resolveManageTargetMock.mockClear();
    manageCapabilityMock.mockClear();
    const crossManageRes = await app.request(
      `/api/capabilities/cap-1/manage?serverId=${OTHER_SERVER_ID}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${interactiveJwt(OWNER_USER_ID)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: CAPABILITY_MANAGE_ACTION.DISABLE,
          expectedRevision: 1,
        }),
      },
      env,
    );
    expect(crossManageRes.status).toBe(403);
    expect(resolveManageTargetMock).not.toHaveBeenCalled();
    expect(manageCapabilityMock).not.toHaveBeenCalled();
    expect(otherBridge.dispatchManage).not.toHaveBeenCalled();
  });
});
