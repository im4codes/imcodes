/**
 * Owner requirement: "就是遇到这种需要等待的，需要等待上一个的东西的时候，你需要先创建相关的依赖任务。防止，就是忘记，然后这条规范你要写到项目的，pair合同里。" ("放到系统级合同里，不是放到你的规范身份")
 * Whenever follow-up work must wait for upstream pairs to finish/merge, Brain MUST immediately create the downstream pair(s)
 * via pair_create(dependsOn=[...]) so work is durably queued and never forgotten across compactions and restarts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TASK_PAIR_EAGER_DEPENDS_ON_RULE,
  TASK_PAIR_EAGER_DEPENDS_ON_SHORT_RULE,
  TASK_PAIR_EAGER_DEPENDS_ON_TOKEN,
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

describe('the "eager dependsOn task creation" owner rule', () => {
  it('states clearly that dependent tasks must be created immediately with dependsOn', () => {
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('Eager dependent task creation');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('pair_create(dependsOn=[...])');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('dependent tasks are durably queued by the scheduler');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('until upstream pairs reach accepted DONE');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).not.toContain('without allocating sessions');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('preventing forgotten follow-ups');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN).toBe(
      'eager_depends_on_create_immediately_when_waiting_for_upstream_pairs',
    );
  });

  it('defaults to parallel isolated worktrees for disjoint or mergeable work and limits dependsOn to genuine hard prerequisites', () => {
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('default to parallel pairs in isolated worktrees');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('disjoint files or can merge/rebase cleanly');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).toContain('use dependsOn only for genuine hard prerequisites');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).not.toContain('e.g. file overlap');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_RULE).not.toContain('phased delivery');

    expect(TASK_PAIR_EAGER_DEPENDS_ON_SHORT_RULE).toContain('Default to parallel pairs in isolated worktrees');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_SHORT_RULE).toContain('use dependsOn only for genuine hard prerequisites');
    expect(TASK_PAIR_EAGER_DEPENDS_ON_SHORT_RULE).toContain('pair_create(dependsOn=[...])');
  });

  it('lives inside task_pair_markers_v1, both Brain pair contracts, and pair_create MCP schema', () => {
    const markerContract = buildTaskPairMarkerContract();
    expect(markerContract).toContain(TASK_PAIR_EAGER_DEPENDS_ON_RULE);
    expect(markerContract.indexOf('Waiting costs no model turns:'))
      .toBeLessThan(markerContract.indexOf(TASK_PAIR_EAGER_DEPENDS_ON_RULE));
    expect(markerContract.indexOf(TASK_PAIR_EAGER_DEPENDS_ON_RULE))
      .toBeLessThan(markerContract.indexOf('Automatic pairing policy:'));

    expect(BRAIN_PAIRS_SUPERVISED_WORK.eagerDependsOn).toBe(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);
    expect(BRAIN_MANUAL_AUDITED_WORK.pairs.eagerDependsOn).toBe(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);

    const supervisedJson = JSON.parse(
      buildBrainSupervisedWorkDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { pairs: { eagerDependsOn: string } };
    expect(supervisedJson.pairs.eagerDependsOn).toBe(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);

    const manualJson = JSON.parse(
      buildBrainManualOnlyDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { manual: { auditedWork: { eagerDependsOn: string } } };
    expect(manualJson.manual.auditedWork.eagerDependsOn).toBe(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);
  });

  it('reaches transport Brain (supervised and manual) and pair participants on pairs engine, and stays out of off/legacy', () => {
    for (const automaticSupervisionEnabled of [true, false, undefined]) {
      const firstBrain = buildProviderContextPayload(mockProvider, {
        userMessage: 'manage these tasks',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled,
        brainContractRegistered: false,
        taskPairEngine: 'pairs',
      });
      expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_EAGER_DEPENDS_ON_RULE);
      expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);

      const laterBrain = buildProviderContextPayload(mockProvider, {
        userMessage: 'next turn',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled,
        brainContractRegistered: true,
        taskPairEngine: 'pairs',
      });
      expect(laterBrain.sessionSystemText).toContain(TASK_PAIR_EAGER_DEPENDS_ON_RULE);
    }

    const worker = buildProviderContextPayload(mockProvider, {
      userMessage: 'do pair work',
      sessionIdentity: { sessionName: 'deck_sub_w1', label: 'W1', role: 'w1' },
      namespace: { scope: 'personal', projectId: 'repo-1' },
      taskPairEngine: 'pairs',
    });
    expect(worker.sessionSystemText).toContain(TASK_PAIR_EAGER_DEPENDS_ON_RULE);
    expect(worker.sessionSystemText).not.toContain(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);

    for (const engine of ['off', 'legacy'] as const) {
      const inert = buildProviderContextPayload(mockProvider, {
        userMessage: 'manage these tasks',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled: true,
        brainContractRegistered: false,
        taskPairEngine: engine,
      });
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_EAGER_DEPENDS_ON_RULE);
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_EAGER_DEPENDS_ON_TOKEN);
    }
  });

  it('has one SSOT definition in shared/task-pair.ts with no duplicate literals across source trees', () => {
    const roots = ['shared', 'src', 'web/src', 'server/src'];
    const repo = join(__dirname, '..', '..');
    const home = join(repo, 'shared', 'task-pair.ts');
    const fragments = [
      'Eager dependent task creation (Brain):',
      'preventing forgotten follow-ups',
      TASK_PAIR_EAGER_DEPENDS_ON_TOKEN,
    ];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue;
        const path = join(dir, name);
        const info = statSync(path);
        if (info.isDirectory()) { walk(path); continue; }
        if (!/\.(ts|tsx|json)$/.test(name) || path === home) continue;
        if (name === 'memory-mcp-bootstrap-catalog.json') continue;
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
