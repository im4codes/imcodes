/**
 * Tests for hook server /send endpoint.
 * Covers: target resolution, queue-when-busy, circuit breakers, Content-Type, body size.
 */
import { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } from '../../shared/chat-message-origin.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import { HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── Mocks ──────────────────────────────────────────────────────────────────

const getSessionMock = vi.hoisted(() => vi.fn());
const upsertSessionMock = vi.hoisted(() => vi.fn());
const listSessionsMock = vi.hoisted(() => vi.fn(() => []));
const timelineEmitMock = vi.hoisted(() => vi.fn(() => ({})));
const sendKeysMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const sendProcessSessionMessageForAutomationMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const stopSessionNowMock = vi.hoisted(() => vi.fn(() => true));
const capturePane = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const getTransportRuntimeMock = vi.hoisted(() => vi.fn());
const ensureTransportRuntimeAvailableMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const refreshSessionWatcherMock = vi.hoisted(() => vi.fn().mockResolvedValue(false));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
  upsertSession: upsertSessionMock,
  listSessions: listSessionsMock,
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: timelineEmitMock, on: vi.fn() },
}));

vi.mock('../../src/daemon/command-handler.js', () => ({
  sendProcessSessionMessageForAutomation: sendProcessSessionMessageForAutomationMock,
  stopSessionNow: stopSessionNowMock,
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/agent/tmux.js', () => ({
  sendKeys: sendKeysMock,
  capturePane: capturePane,
}));

vi.mock('../../src/agent/detect.js', () => ({
  detectStatus: vi.fn(() => 'idle'),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  getTransportRuntime: getTransportRuntimeMock,
  ensureTransportRuntimeAvailable: ensureTransportRuntimeAvailableMock,
}));

vi.mock('../../src/daemon/watcher-controls.js', () => ({
  refreshSessionWatcher: refreshSessionWatcherMock,
}));

import { startHookServer, clearQueues, getQueue, resolveTarget } from '../../src/daemon/hook-server.js';
import { detectStatus } from '../../src/agent/detect.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import {
  clearPeerAuditReplyIngressRateLimits,
  registerPeerAuditReplyIngressHandler,
} from '../../src/daemon/peer-audit-reply-ingress.js';
import { PEER_AUDIT_REPLY_TOTAL_BYTES, PEER_AUDIT_REPLY_VERSION } from '../../shared/peer-audit.js';
import { AGENT_DELEGATION_PURPOSES, buildAgentDelegationSenderLine } from '../../shared/agent-delegation.js';
import { getDelegationReplyStore } from '../../src/daemon/delegation-reply-store.js';
import { getSupervisionTaskRegistry, resetSupervisionTaskRegistryForTests } from '../../src/daemon/supervision-state-store.js';
import { resolveSupervisionAssignmentWorktree } from '../../src/daemon/supervision-worktree-inspector.js';
import { postToHookServer } from '../../src/cli/hook-client.js';
import {
  CLI_CONTROL_POSITIVE_CACHE_TTL_MS,
  resetDaemonCliControlState,
  setDaemonCliControlEnabled,
  type CliControlVerifyResult,
} from '../../src/daemon/cli-control-state.js';
import { closeHookServer } from '../../src/daemon/hook-server.js';
import {
  bindProcessSharedMachineActivity,
  clearProcessSharedMachineAuthoritiesForTests,
} from '../../src/daemon/shared-machine-authority-context.js';
import { SHARED_MACHINE_ACTIVITY_KIND } from '../../shared/shared-machine-authority.js';
import { SEND_COMMAND_HOOK_PATH } from '../../shared/send-command-mode.js';
import { HOOK_SESSION_CREDENTIAL_ERROR } from '../../shared/hook-session-credential.js';

// ── Helpers ────────────────────────────────────────────────────────────────

function postSend(port: number, body: Record<string, unknown>, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const claimedFrom = typeof body.from === 'string' ? getSessionMock(body.from) as { hookCredential?: string } | null | undefined : null;
  const authHeaders: Record<string, string> = claimedFrom?.hookCredential && headers?.[HOOK_SESSION_CREDENTIAL_HEADER] === undefined
    ? { [HOOK_SESSION_CREDENTIAL_HEADER]: claimedFrom.hookCredential }
    : {};
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/send', method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(data)),
        Connection: 'close',
        ...authHeaders,
        ...headers,
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(body) }); }
        catch { resolve({ status: res.statusCode!, body: { raw: body } }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function postRaw(port: number, path: string, body: string, contentType?: string, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'Content-Length': String(Buffer.byteLength(body)), Connection: 'close' };
    if (contentType) headers['Content-Type'] = contentType;
    Object.assign(headers, extraHeaders);
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'POST', headers, agent: false }, (res) => {
      let respBody = '';
      res.on('data', (chunk) => { respBody += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: respBody }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Fixtures ───────────────────────────────────────────────────────────────

function makeSession(overrides: Record<string, unknown>) {
  return {
    name: 'deck_proj_brain',
    projectName: 'proj',
    role: 'brain',
    agentType: 'claude-code',
    projectDir: '/proj',
    state: 'running',
    hookCredential: 'test-hook-cred',
    restarts: 0,
    restartTimestamps: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

// ── Test Suite ─────────────────────────────────────────────────────────────

describe('Hook server /send endpoint', () => {
  let server: http.Server;
  let port: number;
  const hookCallback = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    clearQueues();
    clearPeerAuditReplyIngressRateLimits();
    registerPeerAuditReplyIngressHandler(null);
    resetTransportQueueStoreForTests();
    resetSupervisionTaskRegistryForTests();
    clearProcessSharedMachineAuthoritiesForTests();
    resetDaemonCliControlState();
    refreshSessionWatcherMock.mockReset();
    refreshSessionWatcherMock.mockResolvedValue(false);
    const result = await startHookServer(hookCallback);
    server = result.server;
    port = result.port;
  });

  afterEach(async () => {
    registerPeerAuditReplyIngressHandler(null);
    resetSupervisionTaskRegistryForTests();
    clearProcessSharedMachineAuthoritiesForTests();
    resetDaemonCliControlState();
    await closeHookServer(server).catch(() => {});
  });

  // ── Content-Type validation ──────────────────────────────────────────────

  describe('Content-Type validation', () => {
    it('rejects /send with non-JSON content type', async () => {
      const res = await postRaw(port, '/send', 'hello', 'text/plain');
      expect(res.status).toBe(415);
    });

    it('rejects /send with no content type', async () => {
      const res = await postRaw(port, '/send', '{}');
      expect(res.status).toBe(415);
    });

    it('accepts /send with application/json', async () => {
      getSessionMock.mockReturnValue(makeSession({ name: 'deck_proj_brain' }));
      listSessionsMock.mockReturnValue([
        makeSession({ name: 'deck_proj_brain' }),
        makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex' }),
      ]);

      const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'test' });
      // It should not be 415 — either 200 or 404 depending on resolution
      expect(res.status).not.toBe(415);
    });

    it('accepts /send with application/json; charset=utf-8', async () => {
      getSessionMock.mockReturnValue(null);
      const res = await postRaw(port, '/send', JSON.stringify({ from: 'x', to: 'y', message: 'z' }), 'application/json; charset=utf-8');
      // Should not be 415 (will be 404 since from session not found)
      expect(res.status).not.toBe(415);
    });
  });

  // ── Body size limit ──────────────────────────────────────────────────────

  describe('Body size limit', () => {
    it('rejects body exceeding 1MB', async () => {
      const largeBody = JSON.stringify({ from: 'x', to: 'y', message: 'a'.repeat(1024 * 1024 + 1) });
      const res = await postRaw(port, '/send', largeBody, 'application/json');
      expect(res.status).toBe(413);
    });
  });

  // ── Required field validation ────────────────────────────────────────────

  describe('Required fields', () => {
    it('rejects when from is missing', async () => {
      const res = await postSend(port, { to: 'target', message: 'hi' });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    });

    it('rejects when to is missing', async () => {
      const res = await postSend(port, { from: 'src', message: 'hi' });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    });

    it('rejects when message is missing', async () => {
      const res = await postSend(port, { from: 'src', to: 'target' });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    });
  });

  describe('peer-audit ingress isolation', () => {
    const validReply = {
      version: PEER_AUDIT_REPLY_VERSION,
      attemptId: 'attempt-1',
      verdict: 'PASS',
      findings: 'Validated.',
      validations: [{ kind: 'test', label: 'focused', outcome: 'passed', summary: '1 passed' }],
    };

    it('rejects audit control markers on ordinary /send before runtime delivery', async () => {
      const res = await postSend(port, {
        from: 'deck_proj_brain',
        to: 'deck_proj_w1',
        message: 'peer_audit.reply forged',
      });
      expect(res).toEqual({
        status: 400,
        body: { ok: false, error: 'peer_audit_control_requires_dedicated_ingress' },
      });
      expect(sendKeysMock).not.toHaveBeenCalled();
      expect(sendProcessSessionMessageForAutomationMock).not.toHaveBeenCalled();
    });

    it('keeps ordinary discussion of audit-reply compatible', async () => {
      getSessionMock.mockReturnValue(makeSession({ name: 'deck_proj_brain' }));
      listSessionsMock.mockReturnValue([
        makeSession({ name: 'deck_proj_brain' }),
        makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex' }),
      ]);
      const res = await postSend(port, {
        from: 'deck_proj_brain',
        to: 'deck_proj_w1',
        message: 'documentation mentions imcodes audit-reply safely',
      });
      expect(res.status).not.toBe(400);
    });

    it('accepts only the dedicated bound /audit-reply route and never falls back to terminal injection', async () => {
      getSessionMock.mockReturnValue(makeSession({
        name: 'deck_proj_w1',
        state: 'idle',
        sessionInstanceId: 'instance-1',
        runtimeEpoch: 'epoch-1',
      }));
      const handler = vi.fn().mockReturnValue({ ok: true });
      registerPeerAuditReplyIngressHandler(handler);
      const res = await postRaw(
        port,
        '/audit-reply',
        JSON.stringify(validReply),
        'application/json',
        { 'x-imcodes-session': 'deck_proj_w1', [HOOK_SESSION_CREDENTIAL_HEADER]: 'test-hook-cred' },
      );
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        envelope: validReply,
        sender: expect.objectContaining({ name: 'deck_proj_w1' }),
      }));
      expect(sendKeysMock).not.toHaveBeenCalled();
      expect(sendProcessSessionMessageForAutomationMock).not.toHaveBeenCalled();
    });

    it('accepts a manual send_message audit receipt through the real hook ingress fallback', async () => {
      const origin = {
        sessionName: 'deck_proj_brain',
        sessionInstanceId: 'brain-instance',
        runtimeEpoch: 'brain-epoch',
      };
      const target = {
        sessionName: 'deck_proj_w1',
        sessionInstanceId: 'auditor-instance',
        runtimeEpoch: 'auditor-epoch',
      };
      getSessionMock.mockImplementation((name: string) => name === target.sessionName
        ? makeSession({ name: target.sessionName, sessionInstanceId: target.sessionInstanceId, runtimeEpoch: target.runtimeEpoch })
        : name === origin.sessionName
          ? makeSession({ name: origin.sessionName, sessionInstanceId: origin.sessionInstanceId, runtimeEpoch: origin.runtimeEpoch })
          : undefined);
      const taskId = 'manual-audit-hook-task';
      const assignmentId = 'manual-audit-hook-assignment';
      const revision = 'manual-audit-hook-r1';
      const registry = getSupervisionTaskRegistry();
      expect(registry.createOrGet({
        taskId,
        projectName: 'proj',
        classification: 'integration_task',
        objective: 'exercise the tokenless manual audit hook',
        currentRevision: revision,
      }).ok).toBe(true);
      expect(registry.createAssignment({
        assignmentId,
        taskId,
        role: 'auditor',
        identity: {
          sessionName: target.sessionName,
          sessionInstanceId: target.sessionInstanceId,
          runtimeEpoch: target.runtimeEpoch,
          agentType: 'claude-code',
          providerFamily: 'anthropic',
        },
        auditAttemptId: 'manual-audit-hook-attempt',
        auditRevision: revision,
      }).ok).toBe(true);
      const created = getDelegationReplyStore().create({
        origin,
        target,
        dispatchId: 'manual-audit-dispatch',
        messageId: 'manual-audit-message',
        purpose: AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT,
        auditAttemptId: 'manual-audit-hook-attempt',
        auditRevision: revision,
        auditedSessionName: origin.sessionName,
        taskId,
        assignmentId,
        now: Date.now(),
      });

      const res = await postRaw(
        port,
        '/audit-reply',
        JSON.stringify({
          ...validReply,
          attemptId: 'manual-audit-hook-attempt',
          taskId,
          assignmentId,
          revision,
          receiptKind: 'final',
        }),
        'application/json',
        { 'x-imcodes-session': target.sessionName, [HOOK_SESSION_CREDENTIAL_HEADER]: 'test-hook-cred' },
      );

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });
      expect(getDelegationReplyStore().listReceived()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          delegationId: created.record.delegationId,
          result: expect.stringContaining('"verdict":"PASS"'),
        }),
      ]));
      expect(timelineEmitMock).toHaveBeenCalledWith(
        origin.sessionName,
        'delegation.reply',
        expect.objectContaining({
          result: 'Validated.',
          verdict: 'PASS',
          supervisionTask: expect.objectContaining({
            attemptId: 'manual-audit-hook-attempt',
          }),
        }),
        expect.any(Object),
      );
      expect(sendKeysMock).not.toHaveBeenCalled();
      expect(sendProcessSessionMessageForAutomationMock).not.toHaveBeenCalled();
    });

    it('fails closed for missing sender, unknown keys, and oversized Unicode', async () => {
      getSessionMock.mockReturnValue(makeSession({ name: 'deck_proj_w1', state: 'idle' }));
      registerPeerAuditReplyIngressHandler(() => ({ ok: true }));
      const missingSender = await postRaw(port, '/audit-reply', JSON.stringify(validReply), 'application/json');
      expect(missingSender.status).toBe(400);
      const unknown = await postRaw(
        port,
        '/audit-reply',
        JSON.stringify({ ...validReply, extra: true }),
        'application/json',
        { 'x-imcodes-session': 'deck_proj_w1', [HOOK_SESSION_CREDENTIAL_HEADER]: 'test-hook-cred' },
      );
      expect(unknown.status).toBe(400);
      const oversized = await postRaw(
        port,
        '/audit-reply',
        JSON.stringify({ ...validReply, findings: '你'.repeat(PEER_AUDIT_REPLY_TOTAL_BYTES) }),
        'application/json',
        { 'x-imcodes-session': 'deck_proj_w1', [HOOK_SESSION_CREDENTIAL_HEADER]: 'test-hook-cred' },
      );
      expect(oversized.status).toBe(413);
      expect(sendKeysMock).not.toHaveBeenCalled();
    });
  });

  // ── Target resolution ────────────────────────────────────────────────────

  describe('Target resolution', () => {
    const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code', label: 'Brain' });
    const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex', label: 'Coder' });
    const w2 = makeSession({ name: 'deck_proj_w2', role: 'w2', agentType: 'gemini', label: 'Reviewer' });
    const w3 = makeSession({ name: 'deck_proj_w3', role: 'w1', agentType: 'codex', label: 'Coder2' });

    // A sub-session belongs to exactly ONE owning main. Scoping a main's
    // siblings by shared projectName let a DIFFERENT main in the same project
    // address and control it -- live shape: project `cd` has 94 unparented
    // mains and 20 subs, so every main was a sibling of every main's subs.
    const otherMain = makeSession({ name: 'deck_proj_other', role: 'brain', agentType: 'claude-code', label: 'Other' });
    const foreignSub = makeSession({
      name: 'deck_sub_foreign', role: 'w1', agentType: 'codex', label: 'Foreign',
      parentSession: 'deck_proj_other',
    });

    it('refuses a main addressing a sub-session owned by a DIFFERENT main', () => {
      getSessionMock.mockImplementation((n: string) => [brain, otherMain, foreignSub].find((s) => s.name === n));
      listSessionsMock.mockReturnValue([brain, otherMain, foreignSub]);
      expect(resolveTarget('deck_proj_brain', 'deck_sub_foreign').ok).toBe(false);
    });

    it('refuses that foreign sub-session by LABEL too', () => {
      getSessionMock.mockImplementation((n: string) => [brain, otherMain, foreignSub].find((s) => s.name === n));
      listSessionsMock.mockReturnValue([brain, otherMain, foreignSub]);
      expect(resolveTarget('deck_proj_brain', 'Foreign').ok).toBe(false);
    });

    it('still lets the OWNING main address its own sub-session', () => {
      getSessionMock.mockImplementation((n: string) => [brain, otherMain, foreignSub].find((s) => s.name === n));
      listSessionsMock.mockReturnValue([brain, otherMain, foreignSub]);
      const result = resolveTarget('deck_proj_other', 'deck_sub_foreign');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets[0].name).toBe('deck_sub_foreign');
    });

    it('resolves by label (case-insensitive)', () => {
      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, w1, w2]);

      const result = resolveTarget('deck_proj_brain', 'coder');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets[0].name).toBe('deck_proj_w1');
    });

    it('resolves by session name (exact)', () => {
      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, w1, w2]);

      const result = resolveTarget('deck_proj_brain', 'deck_proj_w2');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets[0].name).toBe('deck_proj_w2');
    });

    it('resolves by agent type (single match)', () => {
      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, w1, w2]);

      const result = resolveTarget('deck_proj_brain', 'gemini');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets[0].name).toBe('deck_proj_w2');
    });

    it('returns error on ambiguous agent type match', () => {
      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, w1, w3]);

      const result = resolveTarget('deck_proj_brain', 'codex');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('ambiguous');
    });

    it('returns error when target not found', () => {
      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, w1]);

      const result = resolveTarget('deck_proj_brain', 'nonexistent');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('not found');
        expect(result.available).toBeDefined();
      }
    });

    it('resolves --all to all siblings (up to 8)', () => {
      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, w1, w2]);

      const result = resolveTarget('deck_proj_brain', '--all');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets.length).toBe(2); // w1 and w2 (brain excluded)
    });

    it('resolves a unique sender label for SDK/transport sessions before applying sibling target scope', () => {
      const sdk = makeSession({ name: 'deck_proj_sdk', role: 'w4', agentType: 'claude-code-sdk', label: 'CC1', runtimeType: 'transport' });
      getSessionMock.mockReturnValue(null);
      listSessionsMock.mockReturnValue([brain, w1, w2, sdk]);

      const result = resolveTarget('CC1', 'Reviewer');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets[0].name).toBe('deck_proj_w2');
    });

    it('rejects ambiguous sender labels instead of guessing the SDK caller', () => {
      const sdk1 = makeSession({ name: 'deck_proj_sdk1', role: 'w4', agentType: 'claude-code-sdk', label: 'CC1', runtimeType: 'transport' });
      const sdk2 = makeSession({ name: 'deck_proj_sdk2', role: 'w5', agentType: 'claude-code-sdk', label: 'CC1', runtimeType: 'transport' });
      getSessionMock.mockReturnValue(null);
      listSessionsMock.mockReturnValue([brain, w1, sdk1, sdk2]);

      const result = resolveTarget('CC1', 'Coder');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('ambiguous');
    });

    it('allows external CLI senders to resolve an exact active session name globally', () => {
      getSessionMock.mockReturnValue(null);
      listSessionsMock.mockReturnValue([brain, w1, w2]);

      const result = resolveTarget(IMCODES_EXTERNAL_CLI_SENDER, 'deck_proj_w2');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets[0].name).toBe('deck_proj_w2');
    });

    it('does not allow external CLI senders to resolve labels, agent types, broadcast, or stopped sessions', () => {
      const stopped = makeSession({ name: 'deck_proj_stopped', role: 'w4', agentType: 'codex', state: 'stopped', label: 'Stopped' });
      getSessionMock.mockReturnValue(null);
      listSessionsMock.mockReturnValue([brain, w1, w2, stopped]);

      for (const target of ['coder', 'codex', '--all', '*', 'deck_proj_stopped']) {
        const result = resolveTarget(IMCODES_EXTERNAL_CLI_SENDER, target);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error).toContain('sender session not found');
          expect(result.available).toContain('deck_proj_brain');
          expect(result.available).not.toContain('deck_proj_stopped');
        }
      }
    });

    it('returns error when sender not found in store and target is not an exact active session name', () => {
      getSessionMock.mockReturnValue(null);
      listSessionsMock.mockReturnValue([brain, w1]);

      const result = resolveTarget('nonexistent', 'target');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('sender session not found');
    });
  });

  describe('/notify idle refresh', () => {
    it('refreshes the registered watcher before emitting idle for claude-code', async () => {
      getSessionMock.mockReturnValue(makeSession({ name: 'deck_proj_brain', agentType: 'claude-code' }));
      refreshSessionWatcherMock.mockResolvedValue(true);

      const res = await postRaw(port, '/notify', JSON.stringify({ event: 'idle', session: 'deck_proj_brain', agentType: 'claude-code' }), 'application/json');

      expect(res.status).toBe(200);
      expect(refreshSessionWatcherMock).toHaveBeenCalledWith('deck_proj_brain');
      expect(timelineEmitMock).toHaveBeenCalledWith('deck_proj_brain', 'session.state', { state: 'idle' }, { source: 'hook', activityEpoch: null });
    });
  });

  // ── Successful delivery ──────────────────────────────────────────────────

  describe('Successful delivery', () => {
    /**
     * Builds the exact-auditor production shape: a task whose revision is owned
     * by an implementer, an auditor bound to that revision by an exact attempt,
     * and three sibling implementer assignments on OTHER tasks that share the
     * same target session and have no worktree on disk. Those siblings are what
     * made the compatibility scan report an ambiguity for the whole target.
     */
    function setupExactAuditorScenario(opts: { role?: string; status?: string } = {}) {

      // DEADLOCK A. An auditor identified by exact task+assignment+attempt+
      // revision+identity could not be continued once it left `delegated`:
      // the explicit binding was judged non-matching, the caller fell into the
      // compatibility scan, and unrelated sibling assignments with missing
      // worktrees made that scan report
      // "ambiguous missing assignment worktrees for target (N)".
      const temp = mkdtempSync(join(tmpdir(), 'imcodes-hook-exact-auditor-'));
      const source = join(temp, 'source');
      const worktrees = join(temp, 'worktrees');
      mkdirSync(source, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: source });
      writeFileSync(join(source, 'fixture.txt'), 'base\n');
      execFileSync('git', ['add', 'fixture.txt'], { cwd: source });
      execFileSync('git', ['-c', 'user.name=IM.codes Test', '-c', 'user.email=test@im.codes', 'commit', '-qm', 'base'], { cwd: source });
      const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
      const priorRoot = process.env.IMCODES_WORKTREES_ROOT;
      process.env.IMCODES_WORKTREES_ROOT = worktrees;

      const brain = makeSession({
        name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code', projectDir: source,
        sessionInstanceId: 'brain-instance', runtimeEpoch: 'brain-epoch',
      });
      const auditorSession = makeSession({
        name: 'deck_proj_w1', role: 'w1', label: 'Auditor', agentType: 'codex', projectDir: source,
        sessionInstanceId: 'auditor-instance', runtimeEpoch: 'auditor-epoch',
      });
      getSessionMock.mockImplementation((name: string) => name === brain.name ? brain : name === auditorSession.name ? auditorSession : null);
      listSessionsMock.mockReturnValue([brain, auditorSession]);

      const taskId = 'exact-auditor-task';
      const auditorId = 'exact-auditor-assignment';
      const revision = 'candidate-cc8-r1-abcdef01';
      const attemptId = 'attempt-exact-1';
      const registry = getSupervisionTaskRegistry();
      const auditorIdentity = {
        sessionName: auditorSession.name,
        sessionInstanceId: auditorSession.sessionInstanceId,
        runtimeEpoch: auditorSession.runtimeEpoch,
        agentType: auditorSession.agentType,
        providerFamily: 'openai',
      };
      expect(registry.createOrGet({
        taskId, projectName: 'proj', classification: 'independent_top_level', objective: 'exact auditor continuation', baseRevision,
      }).ok).toBe(true);
      // The implementer owns the task revision; the auditor is bound to it.
      const implId = `${taskId}-impl`;
      const implIdentity = {
        sessionName: brain.name,
        sessionInstanceId: brain.sessionInstanceId,
        runtimeEpoch: brain.runtimeEpoch,
        agentType: brain.agentType,
        providerFamily: 'anthropic',
      };
      expect(registry.createAssignment({
        assignmentId: implId, taskId, role: 'implementer', scopeFiles: [], identity: implIdentity,
      }).ok).toBe(true);
      expect(registry.createAssignment({
        assignmentId: auditorId, taskId, role: opts.role ?? 'auditor', scopeFiles: [],
        identity: auditorIdentity, auditAttemptId: attemptId, auditRevision: revision,
      }).ok).toBe(true);
      // Sibling assignments on the SAME target session but OTHER tasks, whose
      // worktrees are absent. This is the production shape: the compatibility
      // scan lists by project + owner session across tasks, so these made it
      // report "ambiguous missing assignment worktrees for target (4)".
      for (const sibling of ['sibling-a', 'sibling-b', 'sibling-c']) {
        const siblingTask = `${taskId}-${sibling}`;
        expect(registry.createOrGet({
          taskId: siblingTask, projectName: 'proj', objective: `sibling ${sibling}`, baseRevision,
        }).ok).toBe(true);
        expect(registry.createAssignment({
          assignmentId: `${siblingTask}-impl`, taskId: siblingTask, role: 'implementer', scopeFiles: [],
          identity: auditorIdentity,
        }).ok).toBe(true);
      }
      expect(registry.updateTask({ taskId, status: 'delegated' }).ok).toBe(true);
      expect(registry.updateTask({ taskId, status: 'implementing' }).ok).toBe(true);
      expect(registry.updateAssignment({
        assignmentId: implId, identity: implIdentity, revision, auditRevision: revision,
      }).ok).toBe(true);
      expect(registry.updateAssignment({
        assignmentId: auditorId, identity: auditorIdentity,
        status: opts.status ?? 'auditing', auditAttemptId: attemptId, auditRevision: revision, revision,
      }).ok).toBe(true);
      // The auditor is past `delegated`, and the task revision matches exactly.
      expect(registry.getAssignment(auditorId)!.status).not.toBe('delegated');
      expect(registry.getTaskRecord(taskId)!.currentRevision).toBe(revision);

      return {
        brain, auditorSession, taskId, auditorId, revision, attemptId,
        restore: () => {
          if (priorRoot === undefined) delete process.env.IMCODES_WORKTREES_ROOT;
          else process.env.IMCODES_WORKTREES_ROOT = priorRoot;
          rmSync(temp, { recursive: true, force: true });
        },
      };
    }

    it('routes an exact auditor continuation past delegated instead of the ambiguity scan', async () => {
      // DEADLOCK A1. An auditor identified by exact task+assignment+attempt+
      // revision+identity could not be continued once it left `delegated`: the
      // explicit binding was judged non-matching, the caller fell into the
      // compatibility scan, and unrelated sibling assignments with missing
      // worktrees made that scan report
      // "ambiguous missing assignment worktrees for target (N)".
      const scenario = setupExactAuditorScenario();
      try {
        const res = await postSend(port, {
          from: scenario.brain.name, to: scenario.auditorSession.name, message: 'continue the audit',
          supervision: {
            taskId: scenario.taskId, assignmentId: scenario.auditorId,
            auditAttemptId: scenario.attemptId, auditRevision: scenario.revision,
          },
        });
        expect(res).toMatchObject({ status: 200, body: { ok: true, delivered: true } });
        // Routed to the exact assignment, never through the ambiguity scan.
        expect(existsSync(resolveSupervisionAssignmentWorktree({
          sessionName: scenario.auditorSession.name, assignmentId: scenario.auditorId,
        }))).toBe(true);
      } finally {
        scenario.restore();
      }
    });

    it('routes an exact integration_owner continuation instead of rejecting it as a non-implementer', async () => {
      // DEFECT 1 (reproduced live): the exact-binding predicate sent only
      // `implementer` down the reuse path and its fallback hard-required
      // `role === 'auditor'`. An integration_owner holding a valid
      // task+assignment+identity+revision+attempt could therefore never be
      // continued, and the caller fell into the ambiguity scan instead.
      // `ready_for_integration` is TERMINAL for an auditor but is the WORKING
      // state for an integration owner, so the two roles cannot share a set.
      const scenario = setupExactAuditorScenario({ role: 'integration_owner', status: 'ready_for_integration' });
      try {
        const res = await postSend(port, {
          from: scenario.brain.name, to: scenario.auditorSession.name, message: 'finalize the integration',
          supervision: {
            taskId: scenario.taskId, assignmentId: scenario.auditorId,
            auditAttemptId: scenario.attemptId, auditRevision: scenario.revision,
          },
        });
        expect(res).toMatchObject({ status: 200, body: { ok: true, delivered: true } });
        expect(existsSync(resolveSupervisionAssignmentWorktree({
          sessionName: scenario.auditorSession.name, assignmentId: scenario.auditorId,
        }))).toBe(true);
      } finally {
        scenario.restore();
      }
    });

    it('still refuses an exact continuation for a terminal integration_owner', async () => {
      // Fail-closed boundary for DEFECT 1: widening the role set must not
      // resurrect a terminal owner. `cancelled` is the exact state the stale
      // integration owner was left in by the live coordination failure.
      const scenario = setupExactAuditorScenario({ role: 'integration_owner', status: 'cancelled' });
      try {
        const res = await postSend(port, {
          from: scenario.brain.name, to: scenario.auditorSession.name, message: 'finalize again',
          supervision: {
            taskId: scenario.taskId, assignmentId: scenario.auditorId,
            auditAttemptId: scenario.attemptId, auditRevision: scenario.revision,
          },
        });
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('delivered\":true');
      } finally {
        scenario.restore();
      }
    });

    it('continues an exact auditor that already has non-final audit progress (tsk_4d0 shape)', async () => {
      // tsk_4d0/asg_4dw: the auditor had recorded PROGRESS and had moved past
      // `delegated`, so exact redelivery was refused, the assignment sat in
      // `implementing` with an idle session, and Brain had no continue, cancel
      // or replace path. Progress is precisely why the SAME auditor must stay
      // reachable -- it owns this attempt. Only a FINAL verdict closes it.
      const scenario = setupExactAuditorScenario();
      const registry = getSupervisionTaskRegistry();
      const progressReceipt = registry.appendMatchingAuditReceipt({
        taskId: scenario.taskId, auditorAssignmentId: scenario.auditorId,
        attemptId: scenario.attemptId, revision: scenario.revision,
        receiptKind: 'progress', findings: 'still reviewing',
        // Use the assignment's OWN persisted identity rather than
        // reconstructing it, so the receipt cannot fail on owner_mismatch.
        auditorIdentity: registry.getAssignment(scenario.auditorId)!.identity,
        auditorSessionName: scenario.auditorSession.name,
        validations: [],
      });
      // Load-bearing: without this the append can fail silently and the test
      // would prove nothing about progress at all (a mutant survived exactly
      // this way before the assertion was added).
      expect(progressReceipt).toMatchObject({ ok: true });
      expect(registry.listAuditReceipts(scenario.taskId).some((r) => (
        r.assignmentId === scenario.auditorId && r.receiptKind === 'progress'
      ))).toBe(true);
      try {
        const res = await postSend(port, {
          from: scenario.brain.name, to: scenario.auditorSession.name, message: 'continue the audit',
          supervision: {
            taskId: scenario.taskId, assignmentId: scenario.auditorId,
            auditAttemptId: scenario.attemptId, auditRevision: scenario.revision,
          },
        });
        expect(res).toMatchObject({ status: 200, body: { ok: true, delivered: true } });
      } finally {
        scenario.restore();
      }
    });

    it('rejects a stale audit revision with a safe detail instead of delivering or scanning', async () => {
      // DEADLOCK A2. A binding whose revision no longer matches the current
      // attempt must be named as stale immediately. It must not be delivered,
      // must not create a worktree, and must not fall through to the
      // compatibility scan, which would blame an unrelated ambiguity.
      const scenario = setupExactAuditorScenario();
      try {
        const res = await postSend(port, {
          from: scenario.brain.name, to: scenario.auditorSession.name, message: 'continue the audit',
          supervision: {
            taskId: scenario.taskId, assignmentId: scenario.auditorId,
            auditAttemptId: scenario.attemptId, auditRevision: 'candidate-cc8-r2-99887766',
          },
        });
        // 500 is the established status for a fully-failed send gate, the same
        // one the ambiguity refusal above uses. What must change is the REASON.
        expect(res.status).toBe(500);
        const error = JSON.stringify(res.body);
        expect(error).toContain('stale_audit_revision');
        // Safe detail: control-plane state only, enough to see which side is stale.
        expect(error).toContain('taskStatus=implementing');
        expect(error).toContain('assignmentStatus=auditing');
        expect(error).toContain(`expectedRevision=${scenario.revision}`);
        expect(error).toContain('actualRevision=candidate-cc8-r2-99887766');
        expect(error).toContain(`expectedAttemptId=${scenario.attemptId}`);
        // Never reported as an ambiguity, and nothing was provisioned or sent.
        expect(error).not.toContain('ambiguous');
        expect(existsSync(resolveSupervisionAssignmentWorktree({
          sessionName: scenario.auditorSession.name, assignmentId: scenario.auditorId,
        }))).toBe(false);
        expect(res.body).not.toMatchObject({ delivered: true });
      } finally {
        scenario.restore();
      }
    });

    it('provisions the unique missing implementer worktree at the live /send boundary before delivery', async () => {
      const temp = mkdtempSync(join(tmpdir(), 'imcodes-hook-worktree-'));
      const source = join(temp, 'source');
      const worktrees = join(temp, 'worktrees');
      mkdirSync(source, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: source });
      writeFileSync(join(source, 'fixture.txt'), 'base\n');
      execFileSync('git', ['add', 'fixture.txt'], { cwd: source });
      execFileSync('git', ['-c', 'user.name=IM.codes Test', '-c', 'user.email=test@im.codes', 'commit', '-qm', 'base'], { cwd: source });
      const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
      const priorRoot = process.env.IMCODES_WORKTREES_ROOT;
      process.env.IMCODES_WORKTREES_ROOT = worktrees;

      const brain = makeSession({
        name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code', projectDir: source,
        sessionInstanceId: 'brain-instance', runtimeEpoch: 'brain-epoch',
      });
      const worker = makeSession({
        name: 'deck_proj_w1', role: 'w1', label: 'Coder', agentType: 'codex', projectDir: source,
        sessionInstanceId: 'worker-instance', runtimeEpoch: 'worker-epoch',
      });
      getSessionMock.mockImplementation((name: string) => name === brain.name ? brain : name === worker.name ? worker : null);
      listSessionsMock.mockReturnValue([brain, worker]);

      const taskId = 'live-hook-missing-worktree-task';
      const assignmentId = 'live-hook-missing-worktree-assignment';
      const registry = getSupervisionTaskRegistry();
      expect(registry.createOrGet({
        taskId, projectName: 'proj', objective: 'production missing-before-manual-recovery regression', baseRevision,
      }).ok).toBe(true);
      expect(registry.createAssignment({
        assignmentId, taskId, role: 'implementer', scopeFiles: [],
        identity: {
          sessionName: worker.name,
          sessionInstanceId: worker.sessionInstanceId,
          runtimeEpoch: worker.runtimeEpoch,
          agentType: worker.agentType,
          providerFamily: 'openai',
        },
      }).ok).toBe(true);
      const expectedRepo = resolveSupervisionAssignmentWorktree({ sessionName: worker.name, assignmentId });
      expect(existsSync(expectedRepo)).toBe(false);
      sendProcessSessionMessageForAutomationMock.mockImplementationOnce(async () => {
        expect(existsSync(expectedRepo)).toBe(true);
        expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: expectedRepo, encoding: 'utf8' }).trim()).toBe(baseRevision);
      });

      try {
        // No supervision envelope: this is the production shape from an
        // already-running MCP bridge that bypassed the newer caller-side helper.
        const res = await postSend(port, { from: brain.name, to: worker.name, message: 'start assigned work' });
        expect(res).toMatchObject({ status: 200, body: { ok: true, delivered: true, target: worker.name } });
        expect(sendProcessSessionMessageForAutomationMock).toHaveBeenCalledWith(
          worker.name,
          `${buildAgentDelegationSenderLine(brain.name)}\n\nstart assigned work`,
          // Another session's delivery: incoming, not the human's input.
          { userMessageMetadata: { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT } },
        );
      } finally {
        if (priorRoot === undefined) delete process.env.IMCODES_WORKTREES_ROOT;
        else process.env.IMCODES_WORKTREES_ROOT = priorRoot;
        rmSync(temp, { recursive: true, force: true });
      }
    });

    it('fails closed without delivery when more than one missing assignment could match a stale bridge send', async () => {
      const brain = makeSession({
        name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code',
        sessionInstanceId: 'brain-instance', runtimeEpoch: 'brain-epoch',
      });
      const worker = makeSession({
        name: 'deck_proj_w1', role: 'w1', label: 'Coder', agentType: 'codex',
        sessionInstanceId: 'worker-instance', runtimeEpoch: 'worker-epoch',
      });
      getSessionMock.mockImplementation((name: string) => name === brain.name ? brain : name === worker.name ? worker : null);
      listSessionsMock.mockReturnValue([brain, worker]);
      const registry = getSupervisionTaskRegistry();
      for (const suffix of ['one', 'two']) {
        const taskId = `ambiguous-missing-${suffix}`;
        expect(registry.createOrGet({ taskId, projectName: 'proj', objective: suffix }).ok).toBe(true);
        expect(registry.createAssignment({
          assignmentId: `${taskId}-assignment`, taskId, role: 'implementer', scopeFiles: [],
          identity: {
            sessionName: worker.name,
            sessionInstanceId: worker.sessionInstanceId,
            runtimeEpoch: worker.runtimeEpoch,
            agentType: worker.agentType,
            providerFamily: 'openai',
          },
        }).ok).toBe(true);
      }

      const res = await postSend(port, { from: brain.name, to: worker.name, message: 'must not guess' });
      expect(res).toEqual({
        status: 500,
        body: { ok: false, error: `${worker.name}: ambiguous missing assignment worktrees for target (2)` },
      });
      expect(sendProcessSessionMessageForAutomationMock).not.toHaveBeenCalled();
    });

    it('uses an exact pending auditor binding and ignores two unrelated missing implementer worktrees', async () => {
      const temp = mkdtempSync(join(tmpdir(), 'imcodes-hook-audit-worktree-'));
      const source = join(temp, 'source');
      const worktrees = join(temp, 'worktrees');
      mkdirSync(source, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: source });
      writeFileSync(join(source, 'fixture.txt'), 'base\n');
      execFileSync('git', ['add', 'fixture.txt'], { cwd: source });
      execFileSync('git', ['-c', 'user.name=IM.codes Test', '-c', 'user.email=test@im.codes', 'commit', '-qm', 'base'], { cwd: source });
      const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
      const priorRoot = process.env.IMCODES_WORKTREES_ROOT;
      process.env.IMCODES_WORKTREES_ROOT = worktrees;
      const brain = makeSession({
        name: 'deck_proj_brain', role: 'brain', agentType: 'codex-sdk', projectDir: source,
        sessionInstanceId: 'brain-instance', runtimeEpoch: 'brain-epoch',
      });
      const auditor = makeSession({
        name: 'deck_proj_auditor', role: 'w1', agentType: 'claude-code', projectDir: source,
        sessionInstanceId: 'auditor-instance', runtimeEpoch: 'auditor-epoch',
      });
      getSessionMock.mockImplementation((name: string) => name === brain.name ? brain : name === auditor.name ? auditor : null);
      listSessionsMock.mockReturnValue([brain, auditor]);
      const registry = getSupervisionTaskRegistry();
      const taskId = 'tsk_3ft';
      const assignmentId = 'asg_3gm';
      const attemptId = 'supervision-auto-audit-live-transport-audit-20260901-cx1-r1-6994afa1';
      const revision = 'supervision-auto-audit-live-transport-cx3-r1-6994afa1';
      const messageId = 'send_message_6994afa1-0000-4000-8000-000000000001';
      expect(registry.createOrGet({
        taskId, projectName: 'proj', classification: 'integration_task', objective: 'exact auditor worktree',
        baseRevision, currentRevision: revision,
      }).ok).toBe(true);
      expect(registry.createAssignment({
        taskId, assignmentId, role: 'auditor',
        identity: {
          sessionName: auditor.name,
          sessionInstanceId: auditor.sessionInstanceId,
          runtimeEpoch: auditor.runtimeEpoch,
          agentType: auditor.agentType,
          providerFamily: 'anthropic',
        },
        auditAttemptId: attemptId,
        auditRevision: revision,
      }).ok).toBe(true);
      const interfererAssignmentIds: string[] = [];
      for (const suffix of ['one', 'two']) {
        const interfererTaskId = `audit-worktree-interferer-${suffix}`;
        const interfererAssignmentId = `${interfererTaskId}-assignment`;
        interfererAssignmentIds.push(interfererAssignmentId);
        expect(registry.createOrGet({
          taskId: interfererTaskId, projectName: 'proj', objective: suffix, baseRevision,
        }).ok).toBe(true);
        expect(registry.createAssignment({
          taskId: interfererTaskId, assignmentId: interfererAssignmentId, role: 'implementer',
          identity: {
            sessionName: auditor.name,
            sessionInstanceId: auditor.sessionInstanceId,
            runtimeEpoch: auditor.runtimeEpoch,
            agentType: auditor.agentType,
            providerFamily: 'anthropic',
          },
        }).ok).toBe(true);
      }
      const expectedRepo = resolveSupervisionAssignmentWorktree({ sessionName: auditor.name, assignmentId });
      expect(existsSync(expectedRepo)).toBe(false);

      try {
        const missingBinding = await postSend(port, {
          from: brain.name,
          to: auditor.name,
          message: 'must not accept a detached supervised message id',
          messageId,
        });
        expect(missingBinding).toEqual({
          status: 400,
          body: { ok: false, error: 'invalid supervised message id' },
        });
        expect(sendProcessSessionMessageForAutomationMock).not.toHaveBeenCalled();
        expect(existsSync(expectedRepo)).toBe(false);

        const res = await postSend(port, {
          from: brain.name,
          to: auditor.name,
          message: 'deliver exact existing audit',
          supervision: { taskId, assignmentId },
          messageId,
        });
        expect(res).toMatchObject({
          status: 200,
          body: { ok: true, delivered: true, target: auditor.name, messageId },
        });
        expect(existsSync(expectedRepo)).toBe(true);
        for (const interfererAssignmentId of interfererAssignmentIds) {
          expect(existsSync(resolveSupervisionAssignmentWorktree({
            sessionName: auditor.name,
            assignmentId: interfererAssignmentId,
          }))).toBe(false);
        }
        expect(sendProcessSessionMessageForAutomationMock).toHaveBeenCalledWith(
          auditor.name,
          `${buildAgentDelegationSenderLine(brain.name)}\n\ndeliver exact existing audit`,
          // Another session's delivery: incoming, not the human's input.
          { userMessageMetadata: { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT } },
        );
        expect(registry.get(taskId)?.assignments.filter((assignment) => assignment.role === 'auditor'))
          .toEqual([expect.objectContaining({ assignmentId, auditAttemptId: attemptId, auditRevision: revision })]);
      } finally {
        if (priorRoot === undefined) delete process.env.IMCODES_WORKTREES_ROOT;
        else process.env.IMCODES_WORKTREES_ROOT = priorRoot;
        rmSync(temp, { recursive: true, force: true });
      }
    });

    it('uses an explicit binding without reprovisioning an existing dirty assignment worktree', async () => {
      const temp = mkdtempSync(join(tmpdir(), 'imcodes-hook-explicit-continuation-'));
      const previousRoot = process.env.IMCODES_WORKTREES_ROOT;
      process.env.IMCODES_WORKTREES_ROOT = temp;
      const brain = makeSession({
        name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code', projectDir: '/unused/project',
        sessionInstanceId: 'brain-instance', runtimeEpoch: 'brain-epoch',
      });
      const worker = makeSession({
        name: 'deck_proj_w1', role: 'w1', label: 'Coder', agentType: 'codex',
        sessionInstanceId: 'worker-instance', runtimeEpoch: 'worker-epoch',
      });
      getSessionMock.mockImplementation((name: string) => name === brain.name ? brain : name === worker.name ? worker : null);
      listSessionsMock.mockReturnValue([brain, worker]);
      const registry = getSupervisionTaskRegistry();
      const taskId = 'explicit-bypass-one';
      const assignmentId = `${taskId}-assignment`;
      expect(registry.createOrGet({ taskId, projectName: 'proj', objective: 'continuation' }).ok).toBe(true);
      expect(registry.createAssignment({
        assignmentId, taskId, role: 'implementer', scopeFiles: [],
        identity: {
          sessionName: worker.name,
          sessionInstanceId: worker.sessionInstanceId,
          runtimeEpoch: worker.runtimeEpoch,
          agentType: worker.agentType,
          providerFamily: 'openai',
        },
      }).ok).toBe(true);
      const worktree = resolveSupervisionAssignmentWorktree({ sessionName: worker.name, assignmentId });
      mkdirSync(worktree, { recursive: true });
      writeFileSync(join(worktree, 'dirty.ts'), 'implementation bytes\n');

      try {
        const delivered = await postSend(port, {
          from: brain.name,
          to: worker.name,
          message: 'continue exact assignment',
          supervision: { taskId, assignmentId },
        });
        expect(delivered).toMatchObject({
          status: 200,
          body: { ok: true, delivered: true, target: worker.name },
        });
        expect(sendProcessSessionMessageForAutomationMock).toHaveBeenCalledWith(
          worker.name,
          `${buildAgentDelegationSenderLine(brain.name)}\n\ncontinue exact assignment`,
          // Another session's delivery: incoming, not the human's input.
          { userMessageMetadata: { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT } },
        );
      } finally {
        if (previousRoot === undefined) delete process.env.IMCODES_WORKTREES_ROOT;
        else process.env.IMCODES_WORKTREES_ROOT = previousRoot;
        rmSync(temp, { recursive: true, force: true });
      }
    });

    it('delivers shell-originated callback sends when the target is an exact active session name', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex', label: 'Coder' });

      getSessionMock.mockReturnValue(null);
      listSessionsMock.mockReturnValue([brain, w1]);

      const res = await postSend(port, { from: IMCODES_EXTERNAL_CLI_SENDER, to: 'deck_proj_brain', message: 'Task: UI polish\nResult: done' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.delivered).toBe(true);
      expect(res.body.target).toBe('deck_proj_brain');
      // A shell/script callback, not typed in the chat.
      expect(sendProcessSessionMessageForAutomationMock).toHaveBeenCalledWith('deck_proj_brain', 'Task: UI polish\nResult: done', { userMessageMetadata: { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM } });
    });

    it('REGRESSION GUARD: CLI /send to process sessions must route through session.send recall pipeline and this test must not be deleted', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex', label: 'Coder' });

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') return brain;
        if (name === 'deck_proj_w1') return w1;
        return null;
      });
      listSessionsMock.mockReturnValue([brain, w1]);
      vi.mocked(detectStatus).mockReturnValue('idle');

      const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'hello' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.delivered).toBe(true);
      expect(res.body.target).toBe('deck_proj_w1');
      expect(sendProcessSessionMessageForAutomationMock).toHaveBeenCalledWith(
        'deck_proj_w1',
        `${buildAgentDelegationSenderLine('deck_proj_brain')}\n\nhello`,
        { userMessageMetadata: { [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT } },
      );
      expect(sendKeysMock).not.toHaveBeenCalled();
    });

    it('defaults CLI /send to direct append for a compatible busy transport', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const transport = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'openclaw', runtimeType: 'transport', label: 'OpenClaw' });

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') return brain;
        if (name === 'deck_proj_w1') return transport;
        return null;
      });
      listSessionsMock.mockReturnValue([brain, transport]);

      const mockRuntime = {
        providerSessionId: 'transport-provider-session',
        send: vi.fn().mockReturnValue('sent'),
        appendExternalMessageToActiveTurn: vi.fn().mockResolvedValue('appended'),
        getStatus: vi.fn().mockReturnValue('idle'),
      };
      getTransportRuntimeMock.mockReturnValue(mockRuntime);

      const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'hello transport' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.delivered).toBe(true);
      const messageId = res.body.messageId;
      expect(typeof messageId).toBe('string');
      expect(mockRuntime.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
        `${buildAgentDelegationSenderLine('deck_proj_brain')}\n\nhello transport`,
        messageId,
        undefined,
        undefined,
        { timelineCommitted: false, messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT },
      );
      expect(mockRuntime.send).not.toHaveBeenCalled();
      expect(timelineEmitMock).toHaveBeenCalledWith(
        'deck_proj_w1',
        'user.message',
        {
          text: `${buildAgentDelegationSenderLine('deck_proj_brain')}\n\nhello transport`,
          allowDuplicate: true,
          commandId: messageId,
          clientMessageId: messageId,
          [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.AGENT,
        },
        { source: 'daemon', confidence: 'high', eventId: `transport-user:${messageId}` },
      );
    });

    it('keeps a native pre-acceptance durable append owned by the runtime without a second send or premature timeline', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain' });
      const transport = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'openclaw', runtimeType: 'transport', label: 'OpenClaw' });
      getSessionMock.mockImplementation((name: string) => [brain, transport].find((session) => session.name === name) ?? null);
      listSessionsMock.mockReturnValue([brain, transport]);
      const runtime = {
        providerSessionId: 'transport-provider-session',
        appendExternalMessageToActiveTurn: vi.fn(async (text: string, clientMessageId: string) => {
          getTransportQueueStore().enqueue({ sessionName: transport.name, clientMessageId, commandId: clientMessageId, text, now: Date.now() });
          return 'queued';
        }),
        send: vi.fn(),
        getStatus: vi.fn().mockReturnValue('running'),
      };
      getTransportRuntimeMock.mockReturnValue(runtime);
      const res = await postSend(port, { from: brain.name, to: transport.name, message: '接受后追加\n保持来源' });
      expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, queued: true, target: transport.name });
      expect(res.body.delivered).not.toBe(true);
      expect(runtime.appendExternalMessageToActiveTurn).toHaveBeenCalledTimes(1);
      expect(runtime.send).not.toHaveBeenCalled();
      expect(timelineEmitMock).not.toHaveBeenCalledWith(transport.name, 'user.message', expect.anything(), expect.anything());
      expect(timelineEmitMock).toHaveBeenCalledWith(transport.name, 'session.state', expect.objectContaining({
        state: 'queued',
        pendingMessageEntries: [expect.objectContaining({ clientMessageId: res.body.messageId })],
      }), { source: 'daemon', confidence: 'high' });
    });

    it('records queued transport sends as queue state until runtime drain emits the user message', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const transport = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'openclaw', runtimeType: 'transport', label: 'OpenClaw' });

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') return brain;
        if (name === 'deck_proj_w1') return transport;
        return null;
      });
      listSessionsMock.mockReturnValue([brain, transport]);

      const mockRuntime = {
        providerSessionId: 'transport-provider-session',
        appendExternalMessageToActiveTurn: vi.fn().mockResolvedValue('unsupported'),
        send: vi.fn((text: string, clientMessageId: string) => {
          getTransportQueueStore().enqueue({
            sessionName: 'deck_proj_w1',
            clientMessageId,
            commandId: clientMessageId,
            text,
            now: Date.now(),
          });
          return 'queued';
        }),
        getStatus: vi.fn().mockReturnValue('running'),
      };
      getTransportRuntimeMock.mockReturnValue(mockRuntime);

      const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'queued transport' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.queued).toBe(true);
      const expectedQueuedText = `${buildAgentDelegationSenderLine('deck_proj_brain')}\n\nqueued transport`;
      expect(mockRuntime.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
        expectedQueuedText, res.body.messageId, undefined, undefined,
        { timelineCommitted: false, messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT },
      );
      // The queued copy carries the agent origin its drained row will render with.
      expect(mockRuntime.send).toHaveBeenCalledWith(
        expectedQueuedText,
        res.body.messageId,
        undefined,
        undefined,
        expect.objectContaining({
          deliveryMode: 'append',
          messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
        }),
      );
      expect(timelineEmitMock).not.toHaveBeenCalledWith(
        'deck_proj_w1',
        'user.message',
        expect.anything(),
        expect.anything(),
      );
      expect(timelineEmitMock).toHaveBeenCalledWith(
        'deck_proj_w1',
        'session.state',
        expect.objectContaining({
          state: 'queued',
          pendingMessageEntries: [
            expect.objectContaining({
              clientMessageId: res.body.messageId,
              commandId: res.body.messageId,
              text: expectedQueuedText,
            }),
          ],
          failedMessageEntries: [],
          pendingMessageVersion: expect.any(Number),
          queueEpoch: expect.any(String),
          queueAuthorityId: expect.any(String),
          queueSnapshot: expect.objectContaining({
            type: 'transport.queue.snapshot',
            source: 'send_tool_append_fallback',
          }),
        }),
        { source: 'daemon', confidence: 'high' },
      );
    });
  });

  // ── Queue-when-busy (disabled — messages always delivered immediately) ───

  describe.skip('Queue-when-busy', () => {
    it('queues message when target is busy', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex', label: 'Coder' });

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') return brain;
        if (name === 'deck_proj_w1') return w1;
        return null;
      });
      listSessionsMock.mockReturnValue([brain, w1]);
      vi.mocked(detectStatus).mockReturnValue('thinking');

      const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'queued msg' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.queued).toBe(true);
      expect(sendKeysMock).not.toHaveBeenCalled();

      // Verify it's in the queue
      const queue = getQueue('deck_proj_w1');
      expect(queue).toHaveLength(1);
      expect(queue[0].message).toBe('queued msg');
    });

    it('rejects when queue is full (10 messages)', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex' });
      // Use multiple different sources to avoid rate limit
      const sources = Array.from({ length: 11 }, (_, i) =>
        makeSession({ name: `deck_proj_src${i}`, role: 'brain', agentType: 'claude-code' }),
      );

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_w1') return w1;
        return sources.find((s) => s.name === name) ?? brain;
      });
      listSessionsMock.mockReturnValue([brain, w1, ...sources]);
      vi.mocked(detectStatus).mockReturnValue('thinking');

      // Fill queue with messages from different senders (avoids rate limit)
      for (let i = 0; i < 10; i++) {
        const res = await postSend(port, { from: `deck_proj_src${i}`, to: 'deck_proj_w1', message: `msg ${i}` });
        expect(res.body.queued).toBe(true);
      }

      expect(getQueue('deck_proj_w1')).toHaveLength(10);

      // 11th message from a new sender should fail because queue is full
      const res = await postSend(port, { from: 'deck_proj_src10', to: 'deck_proj_w1', message: 'overflow' });
      expect(res.status).toBe(500);
      expect(res.body.ok).toBe(false);
    });
  });

  // ── Queue drain (disabled — no queue) ───────────────────────────────────

  describe.skip('Queue drain', () => {
    it('drains queued messages when session becomes idle via /notify', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'claude-code' });

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') return brain;
        if (name === 'deck_proj_w1') return w1;
        return null;
      });
      listSessionsMock.mockReturnValue([brain, w1]);

      // Queue a message (target busy)
      vi.mocked(detectStatus).mockReturnValue('thinking');
      await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'drain me' });

      expect(getQueue('deck_proj_w1')).toHaveLength(1);
      expect(sendKeysMock).not.toHaveBeenCalled();

      // Trigger idle notification for w1
      const notifyData = JSON.stringify({ event: 'idle', session: 'deck_proj_w1' });
      await new Promise<void>((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port, path: '/notify', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(notifyData.length) },
        }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.write(notifyData);
        req.end();
      });

      // Give async drain a moment
      await new Promise((r) => setTimeout(r, 50));

      // Queue should be drained and message sent
      expect(getQueue('deck_proj_w1')).toHaveLength(0);
      expect(sendKeysMock).toHaveBeenCalledWith('deck_proj_w1', 'drain me');
    });
  });

  // ── Circuit breakers ─────────────────────────────────────────────────────

  describe('Circuit breakers', () => {
    it('rejects when depth >= 3', async () => {
      const res = await postSend(port, { from: 'src', to: 'dst', message: 'hi', depth: 3 });
      expect(res.status).toBe(429);
      expect(res.body.error).toContain('depth limit');
    });

    it('rejects when rate limit exceeded (> 10 per minute)', async () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      const w1 = makeSession({ name: 'deck_proj_w1', role: 'w1', agentType: 'codex', label: 'Coder' });

      getSessionMock.mockImplementation((name: string) => {
        if (name === 'deck_proj_brain') return brain;
        if (name === 'deck_proj_w1') return w1;
        return null;
      });
      listSessionsMock.mockReturnValue([brain, w1]);
      vi.mocked(detectStatus).mockReturnValue('idle');

      // Send 10 messages (should all succeed)
      for (let i = 0; i < 10; i++) {
        const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: `msg ${i}` });
        expect(res.body.ok).toBe(true);
      }

      // 11th should be rate limited
      const res = await postSend(port, { from: 'deck_proj_brain', to: 'deck_proj_w1', message: 'overflow' });
      expect(res.status).toBe(429);
      expect(res.body.error).toContain('rate limit');
    });

    it('broadcast caps at 8 recipients', () => {
      const brain = makeSession({ name: 'deck_proj_brain', role: 'brain', agentType: 'claude-code' });
      // Create 10 siblings
      const siblings = Array.from({ length: 10 }, (_, i) =>
        makeSession({ name: `deck_proj_w${i + 1}`, role: `w${i + 1}`, agentType: 'codex', label: `Worker ${i + 1}` }),
      );

      getSessionMock.mockReturnValue(brain);
      listSessionsMock.mockReturnValue([brain, ...siblings]);

      const result = resolveTarget('deck_proj_brain', '--all');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.targets.length).toBe(8);
    });
  });

  // ── /notify backward compatibility ───────────────────────────────────────

  describe('/notify backward compat', () => {
    it('existing /notify idle hook still works', async () => {
      getSessionMock.mockReturnValue(makeSession({ name: 'deck_cd_brain', agentType: 'claude-code' }));

      const data = JSON.stringify({ event: 'idle', session: 'deck_cd_brain' });
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port, path: '/notify', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(data)) },
        }, (resp) => {
          let body = '';
          resp.on('data', (chunk) => { body += chunk; });
          resp.on('end', () => resolve({ status: resp.statusCode!, body }));
        });
        req.on('error', reject);
        req.write(data);
        req.end();
      });

      expect(res.status).toBe(200);
      expect(res.body).toBe('ok');
      expect(hookCallback).toHaveBeenCalledWith(expect.objectContaining({ event: 'idle' }));
    });

    it('/notify works without Content-Type header', async () => {
      getSessionMock.mockReturnValue(makeSession({ name: 'deck_cd_brain', agentType: 'claude-code' }));

      const data = JSON.stringify({ event: 'tool_start', session: 'deck_cd_brain', tool: 'Read' });
      const res = await postRaw(port, '/notify', data); // No Content-Type
      // /notify should still work without Content-Type
      expect(res.status).toBe(200);
    });
  });

  // ── External local bridge delivery during unrelated participant turns (tsk_e7cb17693f) ──

  describe('external CLI ordinary delivery during unrelated shared participant turns', () => {
    it('delivers external alerts to idle and queued busy targets on confirmed unshared host while blocking shared/unknown hosts', async () => {
      const lunaDispatches: Array<{ message: string; options: Record<string, unknown> }> = [];
      let nextSendDisposition: 'sent' | 'queued' = 'sent';
      const luna = makeSession({
        name: 'deck_alerts_luna',
        projectName: 'alerts',
        role: 'brain',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        label: 'Luna',
        state: 'idle',
        sessionInstanceId: 'inst-luna',
        runtimeEpoch: 'epoch-luna',
      });
      const busyProcessLuna = makeSession({
        name: 'deck_alerts_proc_luna',
        projectName: 'alerts',
        role: 'w1',
        agentType: 'claude-code',
        label: 'ProcLuna',
        state: 'running',
        sessionInstanceId: 'inst-proc-luna',
        runtimeEpoch: 'epoch-proc-luna',
      });
      const sharedOther = makeSession({
        name: 'deck_collab_main',
        projectName: 'collab',
        role: 'brain',
        agentType: 'claude-code',
        state: 'running',
        sessionInstanceId: 'inst-collab',
        runtimeEpoch: 'epoch-collab',
        hookCredential: 'cred-collab',
      });
      getSessionMock.mockImplementation((name: string) => {
        if (name === luna.name) return luna;
        if (name === busyProcessLuna.name) return busyProcessLuna;
        if (name === sharedOther.name) return sharedOther;
        return null;
      });
      listSessionsMock.mockReturnValue([luna, busyProcessLuna, sharedOther]);
      const lunaRuntime = {
        providerSessionId: 'luna-provider-session',
        getStatus: vi.fn(() => (luna.state === 'running' ? 'running' : 'idle')),
        appendExternalMessageToActiveTurn: vi.fn().mockResolvedValue('unsupported'),
        clearPendingMessages: vi.fn(),
        send: vi.fn((message: string, clientMessageId?: string, _files?: unknown, _reply?: unknown, options?: Record<string, unknown>) => {
          lunaDispatches.push({ message, options: options ?? {} });
          if (nextSendDisposition === 'queued' && clientMessageId) {
            getTransportQueueStore().enqueue({
              sessionName: luna.name,
              clientMessageId,
              commandId: clientMessageId,
              text: message,
              now: Date.now(),
            });
          }
          return nextSendDisposition;
        }),
      };
      getTransportRuntimeMock.mockImplementation((name: string) => (name === luna.name ? lunaRuntime : undefined));

      bindProcessSharedMachineActivity(
        sharedOther.name,
        { sessionInstanceId: 'inst-collab', runtimeEpoch: 'epoch-collab' },
        { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-other', authority: 'sma.other.1' },
      );

      // 1. Default unknown/shared host still blocks external CLI sends during another session's participant turn.
      const blockedOnShared = await postToHookServer(port, '/send', {
        from: IMCODES_EXTERNAL_CLI_SENDER,
        to: luna.name,
        message: '微信告警：主机未确认',
        depth: 0,
      });
      expect(blockedOnShared).toEqual({
        ok: false,
        error: 'external_send_blocked_during_participant_turn',
      });
      expect(lunaDispatches).toHaveLength(0);

      // 2. Confirmed personal unshared host (`sharedHost: false`) delivers ordinary alert to idle Luna with external provenance.
      setDaemonCliControlEnabled(false, { sharedHost: false });
      const deliveredRes = await postToHookServer(port, '/send', {
        from: IMCODES_EXTERNAL_CLI_SENDER,
        to: luna.name,
        message: '微信告警：请处理异常节点',
        depth: 0,
      });
      expect(deliveredRes).toMatchObject({
        ok: true,
        delivered: true,
        target: luna.name,
      });
      expect(typeof deliveredRes.dispatchId).toBe('string');
      expect(typeof deliveredRes.messageId).toBe('string');
      expect(lunaDispatches).toHaveLength(1);
      expect(lunaDispatches[0]?.message).toContain('微信告警：请处理异常节点');
      expect(lunaDispatches[0]?.options).toMatchObject({
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
        sharedActor: {
          actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
          effectiveActorRole: 'participant',
        },
      });

      // 3. Busy transport Luna follows non-destructive FIFO queuing: preserves existing pending work with ZERO stop/clear side effects.
      luna.state = 'running';
      nextSendDisposition = 'queued';
      getTransportQueueStore().enqueue({
        sessionName: luna.name,
        clientMessageId: 'existing-pending-1',
        commandId: 'existing-pending-1',
        text: 'prior pending user task',
        now: Date.now() - 1000,
      });
      const queuedRes = await postToHookServer(port, '/send', {
        from: IMCODES_EXTERNAL_CLI_SENDER,
        to: luna.name,
        message: '微信告警：第二条排队告警',
        depth: 0,
      });
      expect(queuedRes).toMatchObject({
        ok: true,
        queued: true,
        target: luna.name,
      });
      expect(lunaRuntime.appendExternalMessageToActiveTurn).not.toHaveBeenCalled();
      expect(lunaRuntime.clearPendingMessages).not.toHaveBeenCalled();
      expect(stopSessionNowMock).not.toHaveBeenCalled();
      const snap = getTransportQueueStore().readSnapshot(luna.name);
      expect(snap.pendingMessageEntries.map((e) => e.clientMessageId)).toEqual(['existing-pending-1', String(queuedRes.messageId)]);
      expect(lunaDispatches).toHaveLength(2);
      expect(lunaDispatches[1]?.options).toMatchObject({
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
        sharedActor: {
          actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
          effectiveActorRole: 'participant',
        },
      });

      // 4. Busy process Luna (`state: 'running'`) queues with deliveryMode=queue and NEVER cancels/stops the active process turn.
      sendProcessSessionMessageForAutomationMock.mockResolvedValueOnce('queued');
      const procQueuedRes = await postToHookServer(port, '/send', {
        from: IMCODES_EXTERNAL_CLI_SENDER,
        to: busyProcessLuna.name,
        message: '微信告警：进程会话忙时排队',
        depth: 0,
      });
      expect(procQueuedRes).toMatchObject({
        ok: true,
        queued: true,
        target: busyProcessLuna.name,
      });
      expect(stopSessionNowMock).not.toHaveBeenCalled();
      expect(sendProcessSessionMessageForAutomationMock).toHaveBeenCalledWith(
        busyProcessLuna.name,
        expect.stringContaining('微信告警：进程会话忙时排队'),
        expect.objectContaining({ deliveryMode: 'queue' }),
      );
    });

    it('enforces target resolution, sensitive commands, credentials, stale-lease refresh, and dynamic sharedHost revocation', async () => {
      let verifyResult: CliControlVerifyResult = { enabled: false, sharedHost: false };
      const custom = await startHookServer(hookCallback, {
        verifyCliControl: async () => verifyResult,
      });
      const customPort = custom.port;
      try {
        const luna = makeSession({
          name: 'deck_alerts_luna',
          projectName: 'alerts',
          role: 'brain',
          agentType: 'claude-code',
          label: 'Luna',
          state: 'idle',
          hookCredential: 'cred-luna',
        });
        const sibling = makeSession({
          name: 'deck_alerts_w1',
          projectName: 'alerts',
          role: 'w1',
          agentType: 'codex',
          label: 'Worker1',
          state: 'idle',
          hookCredential: 'cred-w1',
        });
        const sharedOther = makeSession({
          name: 'deck_collab_main',
          projectName: 'collab',
          role: 'brain',
          agentType: 'claude-code',
          state: 'running',
          sessionInstanceId: 'inst-collab',
          runtimeEpoch: 'epoch-collab',
          hookCredential: 'cred-collab',
        });
        getSessionMock.mockImplementation((name: string) => {
          if (name === luna.name) return luna;
          if (name === sibling.name) return sibling;
          if (name === sharedOther.name) return sharedOther;
          return null;
        });
        listSessionsMock.mockReturnValue([luna, sibling, sharedOther]);
        vi.mocked(detectStatus).mockReturnValue('idle');

        bindProcessSharedMachineActivity(
          sharedOther.name,
          { sessionInstanceId: 'inst-collab', runtimeEpoch: 'epoch-collab' },
          { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-other', authority: 'sma.other.1' },
        );

        // Stale unshared lease (>15s old) recovers via live verifyCliControl confirmation.
        setDaemonCliControlEnabled(false, {
          sharedHost: false,
          now: Date.now() - CLI_CONTROL_POSITIVE_CACHE_TTL_MS - 5_000,
        });
        const staleRecovered = await postSend(customPort, {
          from: IMCODES_EXTERNAL_CLI_SENDER,
          to: luna.name,
          message: 'stale lease alert',
        });
        expect(staleRecovered.status).toBe(200);
        expect(staleRecovered.body).toMatchObject({ ok: true, delivered: true, target: luna.name });

        // Label / broadcast / missing targets stay blocked with 403 (never leak available list).
        for (const badTarget of ['Luna', '*', 'deck_missing']) {
          const badRes = await postSend(customPort, {
            from: IMCODES_EXTERNAL_CLI_SENDER,
            to: badTarget,
            message: 'probe',
          });
          expect(badRes, badTarget).toEqual({
            status: 403,
            body: { ok: false, error: 'external_send_blocked_during_participant_turn' },
          });
        }

        // Control commands stay blocked even on confirmed personal host (`sharedHost=false`).
        for (const [path, body] of [
          [SEND_COMMAND_HOOK_PATH, { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: '/status' }],
          ['/send', { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: '/stop' }],
          ['/send', { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: '/clear' }],
          ['/send', { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: '/handoff' }],
          ['/send', { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: '/model sonnet' }],
          ['/stop', { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name }],
        ] as const) {
          const ctrlRaw = await postRaw(customPort, path, JSON.stringify(body), 'application/json');
          expect(ctrlRaw.status, `${path}:${'message' in body ? body.message : ''}`).toBe(403);
          expect(JSON.parse(ctrlRaw.body)).toEqual({ ok: false, error: 'external_send_blocked_during_participant_turn' });
        }

        // Destructive or privileged delivery options stay blocked even on confirmed personal host (`sharedHost=false`).
        for (const destructiveBody of [
          { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: 'preempt', emergency: true },
          { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: 'preempt', enmergency: true },
          { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: 'preempt', enmergacy: true },
          { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: 'append', deliveryMode: 'append' },
          { from: IMCODES_EXTERNAL_CLI_SENDER, to: luna.name, message: 'reply', reply: true },
          {
            from: IMCODES_EXTERNAL_CLI_SENDER,
            to: luna.name,
            message: 'sup',
            supervision: { taskId: 'tsk_ext', assignmentId: 'asg_ext' },
          },
        ]) {
          const blockedOpt = await postSend(customPort, destructiveBody);
          expect(blockedOpt).toEqual({
            status: 403,
            body: { ok: false, error: 'external_send_blocked_during_participant_turn' },
          });
        }
        expect(stopSessionNowMock).not.toHaveBeenCalled();

        // Invalid hookCredential is always rejected with HOOK_SESSION_CREDENTIAL_ERROR.
        const badCred = await postSend(customPort, {
          from: sibling.name,
          to: luna.name,
          message: 'spoofed',
        }, { 'x-imcodes-hook-credential': 'wrong-cred' });
        expect(badCred).toEqual({
          status: 403,
          body: { ok: false, error: HOOK_SESSION_CREDENTIAL_ERROR },
        });

        // Verified sibling session with valid credential keeps sibling-label resolution.
        const goodSibling = await postSend(customPort, {
          from: sibling.name,
          to: 'Luna',
          message: 'sibling ok',
        }, { 'x-imcodes-hook-credential': 'cred-w1' });
        expect(goodSibling.status).toBe(200);
        expect(goodSibling.body).toMatchObject({ ok: true, delivered: true, target: luna.name });

        // Dynamic server flip to sharedHost=true (even with cli_control_enabled=true) immediately re-blocks external sends.
        verifyResult = { enabled: true, sharedHost: true };
        const tightened = await postSend(customPort, {
          from: IMCODES_EXTERNAL_CLI_SENDER,
          to: luna.name,
          message: 'blocked after share',
        });
        expect(tightened).toEqual({
          status: 403,
          body: { ok: false, error: 'external_send_blocked_during_participant_turn' },
        });
      } finally {
        await closeHookServer(custom.server).catch(() => {});
      }
    });

    it('re-verifies logical target instance after async authorization wait and rejects deleted/stopped/replaced targets', async () => {
      let releaseAuth: ((value: CliControlVerifyResult) => void) | null = null;
      const custom = await startHookServer(hookCallback, {
        verifyCliControl: () => new Promise<CliControlVerifyResult>((resolve) => {
          releaseAuth = resolve;
        }),
      });
      const customPort = custom.port;
      try {
        let currentLuna: ReturnType<typeof makeSession> | null = makeSession({
          name: 'deck_alerts_luna',
          projectName: 'alerts',
          role: 'brain',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Luna',
          state: 'idle',
          createdAt: 1_000,
          sessionInstanceId: 'inst-luna-1',
          runtimeEpoch: 'epoch-luna-1',
          hookCredential: 'cred-luna-1',
        });
        const sharedOther = makeSession({
          name: 'deck_collab_main',
          projectName: 'collab',
          role: 'brain',
          agentType: 'claude-code',
          state: 'running',
          sessionInstanceId: 'inst-collab',
          runtimeEpoch: 'epoch-collab',
          hookCredential: 'cred-collab',
        });
        getSessionMock.mockImplementation((name: string) => {
          if (name === 'deck_alerts_luna') return currentLuna;
          if (name === sharedOther.name) return sharedOther;
          return null;
        });
        listSessionsMock.mockImplementation(() => [currentLuna, sharedOther].filter(Boolean));
        const dispatched: string[] = [];
        const lunaRuntime = {
          providerSessionId: 'luna-provider-session',
          getStatus: vi.fn(() => (currentLuna?.state === 'running' ? 'running' : 'idle')),
          appendExternalMessageToActiveTurn: vi.fn().mockResolvedValue('unsupported'),
          send: vi.fn((message: string, clientMessageId?: string) => {
            dispatched.push(message);
            if (currentLuna?.state === 'running' && clientMessageId) {
              getTransportQueueStore().enqueue({
                sessionName: 'deck_alerts_luna',
                clientMessageId,
                commandId: clientMessageId,
                text: message,
                now: Date.now(),
              });
              return 'queued';
            }
            return 'sent';
          }),
        };
        getTransportRuntimeMock.mockImplementation((name: string) => (name === 'deck_alerts_luna' ? lunaRuntime : undefined));

        bindProcessSharedMachineActivity(
          sharedOther.name,
          { sessionInstanceId: 'inst-collab', runtimeEpoch: 'epoch-collab' },
          { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'human-part-other', authority: 'sma.other.1' },
        );

        // 1. Target replaced with a new logical instance under the same name during async auth -> must reject 409 with zero side effects.
        setDaemonCliControlEnabled(false, { sharedHost: false });
        releaseAuth = null;
        const replacedPromise = postSend(customPort, {
          from: IMCODES_EXTERNAL_CLI_SENDER,
          to: 'deck_alerts_luna',
          message: 'stale instance alert',
        });
        await vi.waitFor(() => expect(releaseAuth).not.toBeNull());
        currentLuna = makeSession({
          name: 'deck_alerts_luna',
          projectName: 'alerts',
          role: 'brain',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Luna',
          state: 'idle',
          createdAt: 2_000,
          sessionInstanceId: 'inst-luna-2',
          runtimeEpoch: 'epoch-luna-2',
          hookCredential: 'cred-luna-2',
        });
        releaseAuth!({ enabled: false, sharedHost: false });
        const replacedRes = await replacedPromise;
        expect(replacedRes).toEqual({
          status: 409,
          body: { ok: false, error: 'target_session_identity_changed' },
        });
        expect(dispatched).toHaveLength(0);
        expect(stopSessionNowMock).not.toHaveBeenCalled();

        // 2. Target deleted/stopped during async auth -> must reject 404 with zero side effects.
        currentLuna = makeSession({
          name: 'deck_alerts_luna',
          projectName: 'alerts',
          role: 'brain',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Luna',
          state: 'idle',
          createdAt: 2_000,
          sessionInstanceId: 'inst-luna-2',
          runtimeEpoch: 'epoch-luna-2',
          hookCredential: 'cred-luna-2',
        });
        releaseAuth = null;
        const deletedPromise = postSend(customPort, {
          from: IMCODES_EXTERNAL_CLI_SENDER,
          to: 'deck_alerts_luna',
          message: 'deleted instance alert',
        });
        await vi.waitFor(() => expect(releaseAuth).not.toBeNull());
        currentLuna = null;
        releaseAuth!({ enabled: false, sharedHost: false });
        const deletedRes = await deletedPromise;
        expect(deletedRes).toEqual({
          status: 404,
          body: { ok: false, error: 'target session is no longer active' },
        });
        expect(dispatched).toHaveLength(0);

        // 3. Same logical instance transitions idle -> running during async auth -> delivers non-destructively (queued, zero stop).
        currentLuna = makeSession({
          name: 'deck_alerts_luna',
          projectName: 'alerts',
          role: 'brain',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          label: 'Luna',
          state: 'idle',
          createdAt: 3_000,
          sessionInstanceId: 'inst-luna-3',
          runtimeEpoch: 'epoch-luna-3',
          hookCredential: 'cred-luna-3',
        });
        releaseAuth = null;
        const busyTransitionPromise = postSend(customPort, {
          from: IMCODES_EXTERNAL_CLI_SENDER,
          to: 'deck_alerts_luna',
          message: 'same instance became busy',
        });
        await vi.waitFor(() => expect(releaseAuth).not.toBeNull());
        currentLuna.state = 'running';
        releaseAuth!({ enabled: false, sharedHost: false });
        const busyTransitionRes = await busyTransitionPromise;
        expect(busyTransitionRes.status).toBe(200);
        expect(busyTransitionRes.body).toMatchObject({ ok: true, queued: true, target: 'deck_alerts_luna' });
        expect(dispatched).toHaveLength(1);
        expect(stopSessionNowMock).not.toHaveBeenCalled();
      } finally {
        await closeHookServer(custom.server).catch(() => {});
      }
    });
  });
});
