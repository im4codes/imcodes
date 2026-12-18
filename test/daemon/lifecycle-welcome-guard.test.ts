import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agentAvailability from '../../src/agent/agent-availability.js';
import * as providerRegistry from '../../src/agent/provider-registry.js';
import * as sessionManager from '../../src/agent/session-manager.js';
import {
  WELCOME_RETRY_DELAY_MS,
  __resetWelcomeBootstrapRetryForTests,
  reconcileRuntimesAfterWorkerSessionSync,
  runWelcomeBootstrapNonBlocking,
} from '../../src/daemon/lifecycle.js';
import {
  WELCOME_SENTINEL_FILENAME,
  maybeBootstrapWelcomeSession,
} from '../../src/daemon/welcome-session-bootstrap.js';
import { AGENT_AVAILABILITY_MSG } from '../../shared/agent-availability.js';
import { WORKER_SESSION_SYNC_STATUS } from '../../shared/worker-session-snapshot.js';

let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'imcodes-lifecycle-welcome-guard-'));
  vi.stubEnv('HOME', tempDir);
  vi.stubEnv('USERPROFILE', tempDir);
  vi.stubEnv('IMCODES_HOME', join(tempDir, '.imcodes'));
});

afterEach(() => {
  __resetWelcomeBootstrapRetryForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
});

describe('lifecycle welcome bootstrap test-mode guard', () => {
  it('never probes installed agents, connects providers, or creates Welcome on startup or worker sync reconcile in Vitest', async () => {
    const detectSpy = vi.spyOn(agentAvailability, 'detectInstalledAgentsWithMetadata');
    const connectSpy = vi.spyOn(providerRegistry, 'ensureProviderConnected');
    const launchSpy = vi.spyOn(sessionManager, 'launchTransportSession');

    await runWelcomeBootstrapNonBlocking(null, false, null);
    await runWelcomeBootstrapNonBlocking(null, true, {
      status: WORKER_SESSION_SYNC_STATUS.APPLIED,
      remoteSessionCount: 0,
      remoteSubSessionCount: 0,
    });
    await reconcileRuntimesAfterWorkerSessionSync(null, {
      status: WORKER_SESSION_SYNC_STATUS.APPLIED,
      snapshotComplete: true,
      retryable: false,
      remoteSessionCount: 0,
      remoteSubSessionCount: 0,
      syncedCount: 0,
      pendingMissingCount: 0,
      issues: [],
      mainUpserts: [],
      remoteTestSessions: [],
      remoteTestSubSessions: [],
      remoteMainExistenceNames: [],
      remoteSubSessionNames: [],
      startupPushAllowedNames: [],
    });

    expect(detectSpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('passes serverId, broadcasts refreshed availability, and schedules one bounded delayed retry on transient no_available_sdk', async () => {
    expect(WELCOME_RETRY_DELAY_MS).toBe(30_000);
    const sentMessages: Array<Record<string, unknown>> = [];
    const fakeServerLink = {
      daemonVersion: '0.1.2',
      send: (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
      },
    } as unknown as Parameters<typeof runWelcomeBootstrapNonBlocking>[0];

    let attempt = 0;
    const bootstrapFn = vi.fn(async (deps) => {
      attempt += 1;
      expect(deps?.serverId).toBe('srv-retry-1');
      if (attempt === 1) {
        await deps?.onAgentsRefreshed?.({ 'opencode-sdk': { installed: true } }, 1_700_000_000_123);
        return { status: 'no_available_sdk' as const };
      }
      await deps?.onSessionCreated?.();
      return {
        status: 'created' as const,
        sessionName: 'deck_welcome_brain',
        agentType: 'opencode-sdk' as const,
        model: 'opencode/big-pickle',
        fallbackUsed: true,
      };
    });

    const first = await runWelcomeBootstrapNonBlocking(
      fakeServerLink,
      true,
      { status: WORKER_SESSION_SYNC_STATUS.APPLIED, remoteSessionCount: 0, remoteSubSessionCount: 0 },
      'srv-retry-1',
      {
        allowInTest: true,
        retryDelayMs: 15,
        bootstrapFn,
        listSessionsFn: () => [],
      },
    );
    expect(first).toEqual({ status: 'no_available_sdk' });
    expect(bootstrapFn).toHaveBeenCalledTimes(1);
    expect(sentMessages).toContainEqual({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      agents: { 'opencode-sdk': { installed: true } },
      checkedAt: 1_700_000_000_123,
    });

    // Wait for bounded delayed retry to execute once
    await new Promise((r) => setTimeout(r, 45));
    expect(bootstrapFn).toHaveBeenCalledTimes(2);
    expect(sentMessages.some((m) => m.type === 'session_list')).toBe(true);

    // Repeating retry after persistent no_available_sdk stays strictly bounded to 1 retry (no infinite loop)
    __resetWelcomeBootstrapRetryForTests();
    const persistentFailBootstrap = vi.fn(async () => ({ status: 'no_available_sdk' as const }));
    await runWelcomeBootstrapNonBlocking(null, false, null, 'srv-retry-2', {
      allowInTest: true,
      retryDelayMs: 15,
      bootstrapFn: persistentFailBootstrap,
      listSessionsFn: () => [],
    });
    await new Promise((r) => setTimeout(r, 70));
    expect(persistentFailBootstrap).toHaveBeenCalledTimes(2);

    // When backgroundInstallActive is true, lifecycle MUST NOT schedule an overlapping delayed retry
    __resetWelcomeBootstrapRetryForTests();
    let triggerBgDone!: (r: { status: 'created'; sessionName: string; agentType: 'opencode-sdk'; model: string; fallbackUsed: boolean } | { status: 'no_available_sdk' }) => void;
    const activeInstallBootstrap = vi.fn(async (deps) => {
      triggerBgDone = (res) => { void deps?.onBackgroundBootstrapResult?.(res); };
      return { status: 'no_available_sdk' as const, backgroundInstallActive: true as const };
    });
    const bgActiveRes = await runWelcomeBootstrapNonBlocking(null, false, null, 'srv-bg-active', {
      allowInTest: true,
      retryDelayMs: 15,
      bootstrapFn: activeInstallBootstrap,
      listSessionsFn: () => [],
    });
    expect(bgActiveRes).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(activeInstallBootstrap).toHaveBeenCalledTimes(1);

    // If background install eventually fails (no_available_sdk without backgroundInstallActive), delayed retry schedules once afterwards
    triggerBgDone({ status: 'no_available_sdk' });
    await new Promise((r) => setTimeout(r, 50));
    expect(activeInstallBootstrap).toHaveBeenCalledTimes(2);
  });

  it('recovers via single delayed retry in lifecycle when background install succeeds but initial OpenCode probe or refresh fails transiently', async () => {
    for (const mode of ['probe_transient_fail', 'refresh_transient_fail'] as const) {
      __resetWelcomeBootstrapRetryForTests();
      const stateDir = mkdtempSync(join(tmpdir(), `imcodes-lifecycle-bg-recovery-${mode}-`));
      try {
        let installed = false;
        let resolveInstall!: (v: { status: string; path?: string }) => void;
        const installGate = new Promise<{ status: string; path?: string }>((resolve) => {
          resolveInstall = resolve;
        });
        let detectAttempt = 0;
        let probeAttempt = 0;
        const createdSessions: Array<{ name: string }> = [];
        const sentMessages: Array<Record<string, unknown>> = [];
        const fakeLink = {
          daemonVersion: '0.1.2',
          send: (msg: Record<string, unknown>) => { sentMessages.push(msg); },
        } as unknown as Parameters<typeof runWelcomeBootstrapNonBlocking>[0];

        const launchSession = vi.fn(async () => {
          createdSessions.push({ name: 'deck_welcome_brain' });
        });

        // 1) Initial startup runs real maybeBootstrapWelcomeSession -> starts install and returns immediately while install is pending
        const initRes = await runWelcomeBootstrapNonBlocking(
          fakeLink,
          true,
          { status: WORKER_SESSION_SYNC_STATUS.APPLIED, remoteSessionCount: 0, remoteSubSessionCount: 0 },
          `srv-${mode}`,
          {
            allowInTest: true,
            retryDelayMs: 20,
            listSessionsFn: () => createdSessions,
            bootstrapFn: (deps) => maybeBootstrapWelcomeSession({
              ...deps,
              stateDir,
              env: {},
              cliInstallWaitMs: 0,
              listSessions: () => createdSessions,
              detectInstalledAgents: async () => {
                detectAttempt += 1;
                if (mode === 'refresh_transient_fail' && detectAttempt === 2) {
                  throw new Error('transient refresh error');
                }
                return { 'opencode-sdk': { installed } };
              },
              installOpenCodeCli: async () => await installGate,
              ensureProviderConnected: async () => {
                probeAttempt += 1;
                if (mode === 'probe_transient_fail' && probeAttempt === 1) {
                  throw new Error('transient catalog error');
                }
                return {
                  listModels: async () => ({
                    isAuthenticated: true,
                    models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }],
                  }),
                };
              },
              launchSession,
              emitTimelineNotice: vi.fn(),
            }),
          },
        );
        expect(initRes).toEqual({ status: 'no_available_sdk', backgroundInstallActive: true });
        expect(launchSession).not.toHaveBeenCalled();

        // Wait past retryDelayMs while install is STILL pending -> retry must NOT fire yet!
        await new Promise((r) => setTimeout(r, 40));
        expect(detectAttempt).toBe(1);
        expect(launchSession).not.toHaveBeenCalled();

        // Finish install -> hits transient error once -> hands off cleanly to schedule ONE delayed retry -> Welcome created once!
        installed = true;
        resolveInstall({ status: 'installed', path: '/home/u/.opencode/bin/opencode' });
        await vi.waitFor(() => {
          expect(launchSession).toHaveBeenCalledTimes(1);
        }, { timeout: 2_000 });
        expect(existsSync(join(stateDir, WELCOME_SENTINEL_FILENAME))).toBe(true);
        expect(JSON.parse(readFileSync(join(stateDir, WELCOME_SENTINEL_FILENAME), 'utf8')).serverId).toBe(`srv-${mode}`);
        expect(sentMessages.some((m) => m.type === 'session_list')).toBe(true);
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }
  });
});
