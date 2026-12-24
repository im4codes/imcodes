/**
 * Owner rule: quick local/intranet static HTML previews ("内网部署/预览",
 * "代理给我", "起个 HTML 看看") should use an isolated temp/staging directory
 * and lightweight static HTTP server instead of over-triggering git worktrees,
 * tracked repo edits, backend changes, or audited task pairs.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TASK_PAIR_BRIEF_STRUCTURE_RULE,
  TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION,
  TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE,
  TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN,
  TASK_PAIR_MULTI_PHASE_CRON_RULE,
  buildTaskPairMarkerContract,
} from '../../shared/task-pair.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import {
  BRAIN_MANUAL_AUDITED_WORK,
  BRAIN_PAIRS_SUPERVISED_WORK,
  buildBrainManualOnlyDelegationContract,
  buildBrainSupervisedWorkDelegationContract,
} from '../../src/daemon/supervision-prompts.js';

const mockProvider = {
  id: 'mock',
  displayName: 'Mock',
  connectionMode: 'sdk',
  sessionOwnership: 'managed',
  capabilities: {
    streaming: true,
    reasoning: false,
    toolCalling: true,
    imageInput: false,
    fileInput: false,
    maxContextTokens: 128000,
    compact: { supported: false },
  },
  initialize: async () => { throw new Error('unused'); },
  createSession: async () => '',
  send: async () => {},
  endSession: async () => {},
  listModels: async () => [],
} as never;

describe('the "local/intranet static preview fast path" owner rule', () => {
  it('scopes the fast path strictly to throwaway temp/staging previews without weakening repo or prod discipline', () => {
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('Local/intranet static preview fast path (Brain):');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('throwaway staging preview');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('Do NOT edit tracked repository files');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('create git worktrees');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('launch audited task pairs');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('isolated temporary/staging directory');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('0.0.0.0:<port>');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('http://127.0.0.1:<port>/');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE).toContain('explicitly asks to apply/merge it into the repository or production');
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN).toBe(
      'local_intranet_static_preview_in_isolated_temp_dir_no_repo_edit_no_worktree_no_pair_audit_until_user_approves_merge_or_prod',
    );
    expect(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION).toBe(
      'lightweight_local_intranet_static_preview_in_temp_dir',
    );
  });

  it('lives inside task_pair_markers_v1 (default & nonDeveloperMode) and both Brain contracts', () => {
    for (const nonDeveloperMode of [false, true]) {
      const markerContract = buildTaskPairMarkerContract({ nonDeveloperMode });
      expect(markerContract).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE);
      expect(markerContract.indexOf(TASK_PAIR_MULTI_PHASE_CRON_RULE))
        .toBeLessThan(markerContract.indexOf(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE));
      expect(markerContract.indexOf(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE))
        .toBeLessThan(markerContract.indexOf(TASK_PAIR_BRIEF_STRUCTURE_RULE));
    }

    expect(BRAIN_PAIRS_SUPERVISED_WORK.localPreviewFastPath).toBe(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);
    expect(BRAIN_MANUAL_AUDITED_WORK.pairs.localPreviewFastPath).toBe(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);

    const supervisedJson = JSON.parse(
      buildBrainSupervisedWorkDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { pairs: { localPreviewFastPath: string }; exceptions: string[] };
    expect(supervisedJson.pairs.localPreviewFastPath).toBe(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);
    expect(supervisedJson.exceptions).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION);

    const supervisedDefaultJson = JSON.parse(
      buildBrainSupervisedWorkDelegationContract(undefined),
    ) as { exceptions: string[] };
    expect(supervisedDefaultJson.exceptions).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION);

    const manualJson = JSON.parse(
      buildBrainManualOnlyDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { manual: { auditedWork: { localPreviewFastPath: string } } };
    expect(manualJson.manual.auditedWork.localPreviewFastPath).toBe(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);
  });

  it('reaches transport Brain (supervised and manual) and pair participants on pairs engine, and stays out of off/legacy', () => {
    for (const automaticSupervisionEnabled of [true, false, undefined]) {
      const firstBrain = buildProviderContextPayload(mockProvider, {
        userMessage: '内网部署 代理给我',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled,
        brainContractRegistered: false,
        taskPairEngine: 'pairs',
      });
      expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE);
      expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);
      if (automaticSupervisionEnabled === true) {
        expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION);
      }

      const laterBrain = buildProviderContextPayload(mockProvider, {
        userMessage: '起个 html 看看',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled,
        brainContractRegistered: true,
        taskPairEngine: 'pairs',
      });
      expect(laterBrain.sessionSystemText).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE);
    }

    const worker = buildProviderContextPayload(mockProvider, {
      userMessage: 'do pair work',
      sessionIdentity: { sessionName: 'deck_sub_w1', label: 'W1', role: 'w1' },
      namespace: { scope: 'personal', projectId: 'repo-1' },
      taskPairEngine: 'pairs',
    });
    expect(worker.sessionSystemText).toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE);
    expect(worker.sessionSystemText).not.toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);

    for (const engine of ['off', 'legacy'] as const) {
      const inert = buildProviderContextPayload(mockProvider, {
        userMessage: '内网部署 代理给我',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled: true,
        brainContractRegistered: false,
        taskPairEngine: engine,
      });
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_RULE);
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN);
    }
  });

  it('has one SSOT definition in shared/task-pair.ts with no duplicate literals across source trees', () => {
    const roots = ['shared', 'src', 'web/src', 'server/src'];
    const repo = join(__dirname, '..', '..');
    const home = join(repo, 'shared', 'task-pair.ts');
    const fragments = [
      'Local/intranet static preview fast path (Brain):',
      'Do NOT edit tracked repository files, modify backend/server code',
      TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_TOKEN,
      TASK_PAIR_LOCAL_PREVIEW_FAST_PATH_EXCEPTION,
    ];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue;
        const path = join(dir, name);
        const info = statSync(path);
        if (info.isDirectory()) { walk(path); continue; }
        if (!/\.(ts|tsx|json)$/.test(name) || path === home) continue;
        const text = readFileSync(path, 'utf8');
        if (fragments.some((fragment) => text.includes(fragment))) {
          offenders.push(relative(repo, path).split(sep).join('/'));
        }
      }
    };
    for (const root of roots) {
      try { walk(join(repo, root)); } catch { /* directory optional */ }
    }
    expect(offenders).toEqual([]);
  });
});
