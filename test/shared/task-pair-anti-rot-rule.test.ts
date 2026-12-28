import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_ANTI_ROT_POLICY,
  TASK_PAIR_ANTI_ROT_RULE as SSOT_RULE,
  TASK_PAIR_ANTI_ROT_TOKEN as SSOT_TOKEN,
} from '../../shared/anti-rot-contract.js';
import { AUDIT_ANTI_ROT_POLICY as AUDIT_REEXPORT } from '../../shared/audit-convergence.js';
import {
  TASK_PAIR_ANTI_ROT_RULE,
  TASK_PAIR_ANTI_ROT_TOKEN,
  TASK_PAIR_EXECUTION_DISCIPLINE_RULE,
  TASK_PAIR_READY_SELF_CHECK_RULE,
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

describe('universal anti-rot & modularity contract rule', () => {
  it('defines universal, repo-agnostic wording in shared/anti-rot-contract.ts without backticks or platform terms', () => {
    expect(TASK_PAIR_ANTI_ROT_RULE).toBe(SSOT_RULE);
    expect(TASK_PAIR_ANTI_ROT_TOKEN).toBe(SSOT_TOKEN);
    expect(AUDIT_REEXPORT).toBe(AUDIT_ANTI_ROT_POLICY);

    expect(TASK_PAIR_ANTI_ROT_RULE).not.toContain('`');
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/1,500\+ production/);
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/2,000\+ test/);
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/thin wiring or registration/);
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/Share and reuse constants, schemas, and helpers/);
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/never perform unrequested big-bang rewrites/);
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/never artificially fragment small cohesive modules/);
    expect(TASK_PAIR_ANTI_ROT_RULE).toMatch(/without imposing breaking rewrites on legacy repositories/);

    const combined = `${TASK_PAIR_ANTI_ROT_RULE}\n${TASK_PAIR_ANTI_ROT_TOKEN}\n${JSON.stringify(AUDIT_ANTI_ROT_POLICY)}`;
    for (const forbidden of [
      /remote desktop/i,
      /firewall/i,
      /query user/i,
      /windows/i,
      /macos/i,
      /AGENTS\.md/,
      /app\.tsx/i,
      /bridge\.ts/i,
      /command-handler\.ts/i,
      /SessionControls/i,
      /styles\.css/i,
      /computer_use/i,
      /check-max-lines-ratchet/i,
      /imcodes-edge/i,
    ]) {
      expect(combined).not.toMatch(forbidden);
    }
  });

  it('lives inside task_pair_markers_v1 right after execution discipline and inside both pairs Brain contracts', () => {
    for (const nonDeveloperMode of [false, true]) {
      const markerContract = buildTaskPairMarkerContract({ nonDeveloperMode });
      expect(markerContract).toContain(TASK_PAIR_ANTI_ROT_RULE);
      expect(markerContract.indexOf(TASK_PAIR_EXECUTION_DISCIPLINE_RULE))
        .toBeLessThan(markerContract.indexOf(TASK_PAIR_ANTI_ROT_RULE));
      expect(markerContract.indexOf(TASK_PAIR_ANTI_ROT_RULE))
        .toBeLessThan(markerContract.indexOf(TASK_PAIR_READY_SELF_CHECK_RULE));
    }

    expect(BRAIN_PAIRS_SUPERVISED_WORK.antiRotModularity).toBe(TASK_PAIR_ANTI_ROT_TOKEN);
    expect(BRAIN_MANUAL_AUDITED_WORK.pairs.antiRotModularity).toBe(TASK_PAIR_ANTI_ROT_TOKEN);

    const supervisedJson = JSON.parse(
      buildBrainSupervisedWorkDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { pairs: { antiRotModularity: string } };
    expect(supervisedJson.pairs.antiRotModularity).toBe(TASK_PAIR_ANTI_ROT_TOKEN);

    const manualJson = JSON.parse(
      buildBrainManualOnlyDelegationContract(undefined, { taskPairEngine: 'pairs' }),
    ) as { manual: { auditedWork: { antiRotModularity: string } } };
    expect(manualJson.manual.auditedWork.antiRotModularity).toBe(TASK_PAIR_ANTI_ROT_TOKEN);
  });

  it('reaches pairs Brain (rule + token) and pair participants (rule only), and stays out of off/legacy engines', () => {
    for (const automaticSupervisionEnabled of [true, false, undefined]) {
      const firstBrain = buildProviderContextPayload(mockProvider, {
        userMessage: 'coordinate work',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled,
        brainContractRegistered: false,
        taskPairEngine: 'pairs',
      });
      expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_ANTI_ROT_RULE);
      expect(firstBrain.sessionSystemText).toContain(TASK_PAIR_ANTI_ROT_TOKEN);

      const laterBrain = buildProviderContextPayload(mockProvider, {
        userMessage: 'next turn',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled,
        brainContractRegistered: true,
        taskPairEngine: 'pairs',
      });
      expect(laterBrain.sessionSystemText).toContain(TASK_PAIR_ANTI_ROT_RULE);
    }

    const worker = buildProviderContextPayload(mockProvider, {
      userMessage: 'implement feature',
      sessionIdentity: { sessionName: 'deck_sub_w1', label: 'W1', role: 'w1' },
      namespace: { scope: 'personal', projectId: 'repo-1' },
      taskPairEngine: 'pairs',
    });
    expect(worker.sessionSystemText).toContain(TASK_PAIR_ANTI_ROT_RULE);
    expect(worker.sessionSystemText).not.toContain(TASK_PAIR_ANTI_ROT_TOKEN);

    for (const engine of ['off', 'legacy'] as const) {
      const inert = buildProviderContextPayload(mockProvider, {
        userMessage: 'coordinate work',
        sessionIdentity: { sessionName: 'deck_proj_brain', label: 'Brain', role: 'brain' },
        namespace: { scope: 'personal', projectId: 'repo-1' },
        automaticSupervisionEnabled: true,
        brainContractRegistered: false,
        taskPairEngine: engine,
      });
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_ANTI_ROT_RULE);
      expect(inert.sessionSystemText ?? '').not.toContain(TASK_PAIR_ANTI_ROT_TOKEN);
    }
  });

  it('has one SSOT definition in shared/anti-rot-contract.ts with no duplicate literals across source trees', () => {
    const roots = ['shared', 'src', 'web/src', 'server/src'];
    const repo = join(__dirname, '..', '..');
    const home = join(repo, 'shared', 'anti-rot-contract.ts');
    const fragments = [
      'Anti-rot & modularity discipline:',
      'never perform unrequested big-bang rewrites',
      TASK_PAIR_ANTI_ROT_TOKEN,
      AUDIT_ANTI_ROT_POLICY.rule,
      AUDIT_ANTI_ROT_POLICY.severityBoundary,
      AUDIT_ANTI_ROT_POLICY.legacyGuard,
    ];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue;
        const filePath = join(dir, name);
        const info = statSync(filePath);
        if (info.isDirectory()) { walk(filePath); continue; }
        if (!/\.(ts|tsx|json)$/.test(name) || filePath === home) continue;
        if (name === 'memory-mcp-bootstrap-catalog.json') continue;
        const text = readFileSync(filePath, 'utf8');
        if (fragments.some((fragment) => text.includes(fragment))) {
          offenders.push(relative(repo, filePath).split(sep).join('/'));
        }
      }
    };
    for (const root of roots) {
      try { walk(join(repo, root)); } catch { /* directory optional */ }
    }
    expect(offenders).toEqual([]);
  });
});
