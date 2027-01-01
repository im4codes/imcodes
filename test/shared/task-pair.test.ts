import { describe, expect, it } from 'vitest';
import { IMPORTANT_MEMORY_MCP_TOOL } from '../../shared/important-memory.js';
import {
  TASK_PAIR_ASK_DONT_JUST_REPLY_RULE,
  TASK_PAIR_BRAIN_MCP_ONLY_RULE,
  TASK_PAIR_ECONOMY_POOL_RULE,
  TASK_PAIR_ECONOMY_POOL_SHORT_RULE,
  TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE,
  TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY,
  TASK_PAIR_NEEDS_DECISION_RULE,
  TASK_PAIR_SESSION_ISOLATION_AND_POOL_RULE,
  TASK_PAIR_UNCONFIGURED_POOL_RECOMMENDATION_RULE,
  TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT,
  TASK_PAIR_AUDITOR_AUTHORITY_RULE,
  TASK_PAIR_AUDITOR_PROPOSAL_RULE,
  TASK_PAIR_BRAIN_REPORTING_RULE,
  TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE,
  TASK_PAIR_EXECUTION_DISCIPLINE_RULE,
  TASK_PAIR_READY_SELF_CHECK_RULE,
  TASK_PAIR_SELF_SUFFICIENCY_RULE,
  TASK_PAIR_SCOPE_DECISION_RULE,
  TASK_PAIR_BRIEF_STRUCTURE_RULE,
  TASK_PAIR_ENVIRONMENT_PREFLIGHT_RULE,
  TASK_PAIR_BOUNDARY_AUDIT_RULE,
  TASK_PAIR_MERGE_VERIFICATION_RULE,
  TASK_PAIR_INTEGRATION_RULE,
  TASK_PAIR_MESSAGE_CAP_PER_ROUND,
  TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE,
  TASK_PAIR_MULTI_MACHINE_QUOTA_RULE,
  TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE,
  TASK_PAIR_STATUSES,
  TASK_PAIR_VERBS,
  TASK_PAIR_CHECKLIST_RULE,
  parseTaskPairChecklistCheck,
  applyTaskPairChecklistCheck,
  applyTaskPairMarker,
  buildTaskPairMarkerContract,
  clearTaskPairCapacityFlags,
  filterVisibleTaskPairFlags,
  isComplexSupervisionTaskBrief,
  isTaskPairWaitingForCapacity,
  judgeTaskPairVerdict,
  scanTaskPairMarkers,
  stripTaskPairMarkersForDisplay,
  taskPairSideToAct,
  TASK_PAIR_NO_AUDITOR,
  parseTaskPairBindingId,
  taskPairBindingId,
  taskPairBindingOf,
  type TaskPairApplyContext,
  type TaskPairMarker,
  type TaskPairState,
  type TaskPairStatus,
  hasTaskPairNeedsDecisionMarker,
  isTaskPairHeartbeatReason,
} from '../../shared/task-pair.js';
import {
  IMCODES_COLLAB_TOPOLOGY_END,
  IMCODES_COLLAB_TOPOLOGY_START,
  upsertCollabTopologyBlock,
} from '../../shared/session-identity.js';

const BRAIN = 'deck_proj_brain';
const EXEC = 'deck_sub_exec';
const AUD = 'deck_sub_aud';

function ctx(writer: string, extra: Partial<TaskPairApplyContext> = {}): TaskPairApplyContext {
  return { writer, fallbackBrain: BRAIN, now: 1_000, source: 'marker', ...extra };
}

function marker(line: string): TaskPairMarker {
  const scan = scanTaskPairMarkers(line);
  expect(scan.markers).toHaveLength(1);
  return scan.markers[0]!;
}

function apply(pair: TaskPairState | undefined, writer: string, line: string) {
  // The daemon's DISPATCH is the queue's admission (source 'queue'); every other writer is a marker.
  return applyTaskPairMarker(pair, marker(line), ctx(writer, writer === 'daemon' ? { source: 'queue' } : {}));
}

/** Drive a sequence of (writer, line) markers from an empty state. */
function run(steps: Array<[string, string]>): { pair: TaskPairState; intents: unknown[][] } {
  let pair: TaskPairState | undefined;
  const intents: unknown[][] = [];
  for (const [writer, line] of steps) {
    const result = apply(pair, writer, line);
    intents.push(result.intents);
    if (result.pair) pair = result.pair;
  }
  return { pair: pair!, intents };
}

/** The scheduler's admission: the ONLY route by which a queued pair starts (DISPATCH from the daemon, source 'queue'). */
function admit(pair: TaskPairState, executor = EXEC, auditor = AUD): TaskPairState {
  return applyTaskPairMarker(pair, marker(`<!-- IMCODES_TASK DISPATCH ${pair.taskId} executor=${executor} auditor=${auditor} -->`), ctx('daemon', { source: 'queue' })).pair!;
}

function dispatched(extra = ''): TaskPairState {
  return run([[BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD}${extra} -->`]]).pair;
}

function withStatus(status: TaskPairStatus, extra = ''): TaskPairState {
  return { ...dispatched(extra), status, round: status === 'in_audit' || status === 'rework' ? 1 : 0, ...(status === 'in_audit' ? { material: { path: '/workspace', at: 1_000 } } : {}) };
}

describe('task-pair marker grammar', () => {
  it('parses CHECK markers with numbered items, all, and checked=false', () => {
    expect(parseTaskPairChecklistCheck({ box: 'implemented', items: '1,2,5' })).toEqual({ box: 'implemented', indexes: [1, 2, 5], checked: true });
    expect(parseTaskPairChecklistCheck({ box: 'audited', items: 'all', checked: 'false' })).toEqual({ box: 'audited', indexes: [], checked: false });
    expect(parseTaskPairChecklistCheck({ box: 'implemented', items: '1x' })).toBeUndefined();
    expect(parseTaskPairChecklistCheck({ box: 'other', items: 'all' })).toBeUndefined();
  });

  it('applies CHECK only to the role-owned box and updates the brief', () => {
    const base = { ...dispatched(), brief: '- [ ][ ] first\n- [ ][ ] second' };
    const implemented = apply(base, EXEC, '<!-- IMCODES_TASK CHECK T42 box=implemented items=1 -->');
    expect(implemented.pair?.brief).toBe('- [x][ ] first\n- [ ][ ] second');
    expect(apply(implemented.pair, EXEC, '<!-- IMCODES_TASK CHECK T42 box=audited items=1 -->').unusual).toBe(true);
    const audited = apply(implemented.pair, AUD, '<!-- IMCODES_TASK CHECK T42 box=audited items=1 -->');
    expect(audited.pair?.brief).toBe('- [x][x] first\n- [ ][ ] second');
  });

  it('publishes the checklist cadence in the contract rule', () => {
    expect(TASK_PAIR_CHECKLIST_RULE).toContain('as soon as that item is done');
    expect(TASK_PAIR_CHECKLIST_RULE).toContain('MUST immediately emit CHECK');
    expect(TASK_PAIR_CHECKLIST_RULE).toContain('never a substitute for real-time CHECK updates');
    expect(TASK_PAIR_CHECKLIST_RULE).toContain('recorded with a reason');
    expect(TASK_PAIR_CHECKLIST_RULE).toContain('on REWORK the auditor unticks failed items');
    expect(buildTaskPairMarkerContract()).toContain('CHECK <taskId> box=implemented|audited');
    expect(buildTaskPairMarkerContract()).toContain('write STARTED once when you begin (never again on later turns');
    expect(buildTaskPairMarkerContract()).toContain('Your turns start inside that workspace: never write or commit there');
    expect(buildTaskPairMarkerContract()).toContain('While a pair is in audit, nobody writes WORKING or STARTED');
  });

  it('nudges an auditor once when REWORK has no concrete proposal', () => {
    const base = withStatus('in_audit');
    const result = applyTaskPairMarker(base, marker(`<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->`), ctx(AUD, { turnText: 'Finding [P0]: this is broken.' }));
    expect(result.pair?.status).toBe('rework');
    expect(result.intents.filter((intent) => intent.kind === 'auditor_proposal_nudge')).toHaveLength(1);
    const again = applyTaskPairMarker(result.pair, marker(`<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->`), ctx(AUD, { turnText: 'Finding [P0]: this is broken.' }));
    expect(again.intents.filter((intent) => intent.kind === 'auditor_proposal_nudge')).toHaveLength(0);
  });

  it('does not nudge when the auditor gives a concrete proposal', () => {
    const base = withStatus('in_audit');
    const proposal = 'Finding [P0]. Proposed solution: update src/foo.ts and add a regression test; trade-off is one extra lookup.';
    const first = applyTaskPairMarker(base, marker(`<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->`), ctx(AUD, { turnText: proposal }));
    expect(first.intents.filter((intent) => intent.kind === 'auditor_proposal_nudge')).toHaveLength(0);
    expect(TASK_PAIR_AUDITOR_PROPOSAL_RULE).toMatch(/concrete solution/);
  });

  it('reminds the auditor at even REWORK checkpoints without notifying Brain', () => {
    const base = { ...withStatus('in_audit'), round: 2 };
    const result = applyTaskPairMarker(base, marker(`<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->`), ctx(AUD, { turnText: 'Finding [P0]. Proposed solution: fix src/a.ts.' }));
    expect(result.intents.filter((intent) => intent.kind === 'convergence_checkpoint_nudge')).toHaveLength(1);
    expect(result.intents.some((intent) => intent.kind === 'brain_notice')).toBe(false);
  });

  it('classifies substantial work for automatic audited pairing while leaving tiny queries unpaired', () => {
    expect(isComplexSupervisionTaskBrief('What is the current status?')).toBe(false);
    expect(isComplexSupervisionTaskBrief('Fix the login bug in src/a.ts and web/b.ts, then run the test suite')).toBe(true);
    expect(isComplexSupervisionTaskBrief('在 211 实机测试并修复跨文件回归问题')).toBe(true);
  });
  it('records the real start and clears capacity flags when queued work is admitted', () => {
    const queued = applyTaskPairMarker(undefined, marker(`<!-- IMCODES_TASK QUEUE T-start executor=${EXEC} auditor=${AUD} -->`), ctx(BRAIN, { now: 1_000 })).pair!;
    queued.flags = ['waiting_for_capacity', 'no_pool_configured'];
    const started = applyTaskPairMarker(queued, marker(`<!-- IMCODES_TASK DISPATCH T-start executor=${EXEC} auditor=${AUD} -->`), ctx('daemon', { now: 9_000, source: 'queue' })).pair!;
    expect(started.status).toBe('working');
    expect(started.startedAt).toBe(9_000);
    expect(started.flags).not.toContain('waiting_for_capacity');
    expect(started.flags).not.toContain('no_pool_configured');
  });

  it('rejects a new Brain DISPATCH from the runtime marker stream', () => {
    const result = applyTaskPairMarker(
      undefined,
      marker(`<!-- IMCODES_TASK DISPATCH T-structured executor=${EXEC} auditor=${AUD} -->`),
      ctx(BRAIN, { requireStructuredPairCreate: true }),
    );
    expect(result.pair).toBeUndefined();
    expect(result.unusual).toBe(true);
    expect(result.intents).toContainEqual(expect.objectContaining({
      kind: 'policy_notice', taskId: 'T-structured',
    }));
  });

  it('never starts a queued pair from participant activity or a Brain send: only admission (source queue) or Brain\'s explicit marker does', () => {
    const queued = applyTaskPairMarker(undefined, marker(`<!-- IMCODES_TASK QUEUE T-guard executor=${EXEC} auditor=${AUD} -->`), ctx(BRAIN, { now: 1_000 })).pair!;
    for (const [writer, line, source] of [
      [EXEC, '<!-- IMCODES_TASK STARTED T-guard -->', 'marker'],
      [EXEC, '<!-- IMCODES_TASK WORKING T-guard -->', 'legacy_tool'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T-guard path=/w -->', 'marker'],
      [BRAIN, '<!-- IMCODES_TASK WORKING T-guard -->', 'implicit_dispatch'],
      [EXEC, '<!-- IMCODES_TASK WORKING T-guard -->', 'implicit_dispatch'],
    ] as const) {
      const result = applyTaskPairMarker(queued, marker(line), ctx(writer, { source, now: 5_000 }));
      expect(result.pair, `${writer} ${line} via ${source}`).toBeUndefined(); // recorded only: no state change
      expect(result.effect).toBe('recorded');
      expect(result.intents).toContainEqual({ kind: 'slot_changed' }); // ...and the queue is asked to admit it
    }
    // The deliberate manual override: Brain's own marker still starts it.
    expect(applyTaskPairMarker(queued, marker('<!-- IMCODES_TASK WORKING T-guard -->'), ctx(BRAIN, { now: 5_000 })).pair?.status).toBe('working');
    // A pair that is already started is untouched by the rule (regression).
    expect(applyTaskPairMarker(admit(queued), marker('<!-- IMCODES_TASK WORKING T-guard -->'), ctx(BRAIN, { source: 'implicit_dispatch', now: 6_000 })).pair?.status).toBe('working');
  });

  it('lets a Brain marker clear either side wait and resume an awaiting pair', () => {
    const blocked = apply(withStatus('rework'), EXEC, '<!-- IMCODES_TASK BLOCKED T42 note="executor wait" -->');
    expect(blocked.pair?.flags).toContain('blocked');
    const cleared = apply(blocked.pair, BRAIN, '<!-- IMCODES_TASK REASSIGN T42 executor=' + EXEC + ' -->');
    expect(cleared.pair).toMatchObject({ status: 'rework', flags: [] });
    expect(cleared.pair?.blockedNote).toBeUndefined();

    const awaiting = withStatus('awaiting_brain_decision');
    awaiting.flags = ['needs_input'];
    awaiting.flagSides.needs_input = 'auditor';
    awaiting.blockedNote = 'auditor wait';
    const resumed = apply(awaiting, BRAIN, '<!-- IMCODES_TASK WORKING T42 -->');
    expect(resumed.pair).toMatchObject({ status: 'working', flags: [] });
    expect(resumed.pair?.blockedNote).toBeUndefined();
  });

  it('lets Brain WORKING resolve a live participant block, records the resolution, and permits a re-raise', () => {
    const base = withStatus('working');
    const blocked = apply(base, EXEC, '<!-- IMCODES_TASK BLOCKED T42 note="waiting on Brain" -->');
    expect(blocked.pair?.flags).toContain('blocked');

    const resolved = apply(blocked.pair, BRAIN, '<!-- IMCODES_TASK WORKING T42 note="go ahead" -->');
    expect(resolved.pair).toMatchObject({
      status: 'working',
      flags: [],
      blockedNote: undefined,
      lastWaitResolution: { writer: BRAIN, note: 'go ahead', at: 1_000 },
    });

    const reraised = apply(resolved.pair, EXEC, '<!-- IMCODES_TASK BLOCKED T42 note="blocked again" -->');
    expect(reraised.pair).toMatchObject({ flags: ['blocked'], blockedNote: 'blocked again' });
    expect(reraised.pair?.lastWaitResolution).toBeUndefined();
  });

  it('treats Brain decision markers on an unblocked pair as harmless and clears both wait flags', () => {
    const base = withStatus('working');
    const reassigned = apply(base, BRAIN, '<!-- IMCODES_TASK REASSIGN T42 executor=' + EXEC + ' -->');
    expect(reassigned.pair).toMatchObject({ status: 'working', flags: [] });

    const waiting = { ...base, flags: ['needs_input'] as TaskPairState['flags'], flagSides: { needs_input: 'auditor' as const }, blockedNote: 'need scope' };
    const answered = apply(waiting, BRAIN, '<!-- IMCODES_TASK NEEDS_INPUT T42 note="scope supplied" -->');
    expect(answered.pair).toMatchObject({ status: 'working', flags: [], blockedNote: undefined });
  });

  it('parses verbs case-insensitively with bare and quoted attributes', () => {
    const scanned = marker('<!-- IMCODES_TASK rework T42 blocking=P0 p0=1 p1=2 note="null check \\"missing\\" in login.ts" -->');
    expect(scanned).toMatchObject({
      knownVerb: 'REWORK', taskId: 'T42',
      attrs: { blocking: 'P0', p0: '1', p1: '2', note: 'null check "missing" in login.ts' },
    });
  });

  it('ignores markers inside fences, inline in prose, and indented code', () => {
    const text = [
      'Example:',
      '```',
      '<!-- IMCODES_TASK PASS T42 -->',
      '```',
      'Write <!-- IMCODES_TASK PASS T42 --> when done.',
      '    <!-- IMCODES_TASK PASS T42 -->',
    ].join('\n');
    expect(scanTaskPairMarkers(text).markers).toHaveLength(0);
  });

  it('applies several markers in order and keeps their positions', () => {
    const { markers } = scanTaskPairMarkers('<!-- IMCODES_TASK STARTED T42 -->\nwork\n<!-- IMCODES_TASK READY_FOR_AUDIT T42 -->');
    expect(markers.map((entry) => [entry.knownVerb, entry.markerIndex])).toEqual([['STARTED', 0], ['READY_FOR_AUDIT', 1]]);
  });

  it('records unknown verbs without a known verb and rejects over-length values as text', () => {
    expect(marker('<!-- IMCODES_TASK FINISHED T42 -->').knownVerb).toBeUndefined();
    expect(scanTaskPairMarkers(`<!-- IMCODES_TASK DONE T42 note="${'x'.repeat(501)}" -->`).markers).toHaveLength(0);
  });

  it('captures a QUEUE brief verbatim, fences included, without applying markers inside it', () => {
    const brief = ['Implement export.', '```ts', 'const x = 1;', '```', '<!-- IMCODES_TASK DONE T99 -->'].join('\n');
    const text = `<!-- IMCODES_TASK QUEUE T43 title="Add export" -->\n${brief}\n<!-- IMCODES_TASK_END T43 -->\nafter`;
    const scan = scanTaskPairMarkers(text);
    expect(scan.markers).toHaveLength(1);
    expect(scan.markers[0]).toMatchObject({ knownVerb: 'QUEUE', taskId: 'T43', brief });
    expect(stripTaskPairMarkersForDisplay(text)).toBe(`${brief}\nafter`);
  });

  it('flags a QUEUE whose END is missing', () => {
    expect(marker('<!-- IMCODES_TASK QUEUE T43 -->')).toMatchObject({ briefMissing: true });
  });

  it('strips only active marker lines from display', () => {
    const text = 'Done.\n<!-- IMCODES_TASK READY_FOR_AUDIT T42 -->\n`<!-- IMCODES_TASK PASS T42 -->`';
    expect(stripTaskPairMarkersForDisplay(text)).toBe('Done.\n`<!-- IMCODES_TASK PASS T42 -->`');
  });

  it('ships a contract that names the marker and severity grammar', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain('[Contract: task_pair_markers_v1]');
    expect(body).toContain('audit_convergence_v1');
    expect(body).toContain('IMCODES_TASK_END');
  });

  it('warns that a marker written before a mid-turn tool call is lost, since only the final reply is scanned', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain('FINAL reply of the turn');
    expect(body).toContain('silently lost');
    expect(body).toContain('QUEUE <taskId> ... and its');
  });

  it('ships a contract stating a project\'s own workflow takes precedence, and that routine progress stays in-pair while decisions escalate', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain('takes precedence over');
    expect(body).toContain(TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE);
    expect(body).toContain('Routine progress, REWORK rounds');
    expect(body).toContain(TASK_PAIR_BRAIN_REPORTING_RULE);
    expect(body).toContain('conditional non-convergence report');
  });

  it('ships generic pair start-up rules: brief structure, preflight, boundary audit, lean merge verification', () => {
    const body = buildTaskPairMarkerContract();
    for (const rule of [TASK_PAIR_BRIEF_STRUCTURE_RULE, TASK_PAIR_ENVIRONMENT_PREFLIGHT_RULE, TASK_PAIR_BOUNDARY_AUDIT_RULE, TASK_PAIR_MERGE_VERIFICATION_RULE]) {
      expect(body).toContain(rule);
    }
    expect(TASK_PAIR_BRIEF_STRUCTURE_RULE).toContain('concrete facts already verified by Brain\'s read-only inspection');
    expect(TASK_PAIR_BRIEF_STRUCTURE_RULE).toContain('Direction / Plan (concrete step-by-step implementation plan');
    expect(TASK_PAIR_BRIEF_STRUCTURE_RULE).toContain('Boundary checks');
    expect(TASK_PAIR_BRIEF_STRUCTURE_RULE).toContain('risk-tiered by default');
    expect(TASK_PAIR_ENVIRONMENT_PREFLIGHT_RULE).toContain('before implementing');
    expect(TASK_PAIR_ENVIRONMENT_PREFLIGHT_RULE).toContain('NEEDS_INPUT');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('before PASS');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('removed lines');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('end-to-end tests');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('proportionate Final-HEAD Pre-Push Gate');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('origin/<branch>..HEAD');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('NEVER vouch for a push using test results from an older worktree');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('moved-tip cherry-pick (base !== tip), conflict resolution, post-merge edit/amend, or multi-pair batch invalidates prior per-pair worktree reports');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('For batched merges or substantial, cross-cutting, or high-risk changes');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('Brain judges combined blast radius and coupling — without a hardcoded magic count n — and runs the full local regression on the exact final HEAD when warranted');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('never forcing slow unrelated full-repo reruns for small isolated changes');
    expect(TASK_PAIR_MERGE_VERIFICATION_RULE).toContain('Never waive or skip a failing/timed-out suite covering touched files');
    // Brain-side rules precede the pairing policy they govern.
    expect(body.indexOf(TASK_PAIR_BRIEF_STRUCTURE_RULE)).toBeLessThan(body.indexOf('Automatic pairing policy'));
  });

  it('ships a contract with execution discipline: own workspace, state-change reporting, frozen evidence head, safe shared machines', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain(TASK_PAIR_EXECUTION_DISCIPLINE_RULE);
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('never in the project main checkout');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('never relay another pair');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('freeze the head');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('only remove paths you created by exact name');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('write the evidence summary');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('safety fixes merged after it');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('never expand');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('after every setup step');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('pin every agent binary by absolute path');
    expect(TASK_PAIR_EXECUTION_DISCIPLINE_RULE).toContain('resolves through the system PATH or into the real user home');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('list every call site');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('must NOT trigger');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('version skew');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('shared by several owners');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('list every consumer');
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toContain('per-call cost');
  });

  it('routes an explicit SSH target directly in the generated pair contract', () => {
    expect(buildTaskPairMarkerContract()).toContain('SSH TARGET ROUTING:');
  });

  it('ships READY self-check and harness self-sufficiency rules', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain(TASK_PAIR_READY_SELF_CHECK_RULE);
    expect(body).toContain(TASK_PAIR_SELF_SUFFICIENCY_RULE);
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('fails on the base and passes on the head');
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('never from an installed or default daemon');
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('nobody writes WORKING or STARTED');
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('every CI job whose paths the change touches');
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('Never substitute 1-2 directly edited test files for the touched subsystem/package suites and fast cross-file guards');
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('do not force slow unrelated full-repo suites for routine isolated changes');
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toContain('never waive failures or timeouts in touched suites');
    expect(TASK_PAIR_SELF_SUFFICIENCY_RULE).toContain('the exact command, the exact error');
    expect(TASK_PAIR_SELF_SUFFICIENCY_RULE).toContain('switch to an available alternative');
    expect(body.indexOf(TASK_PAIR_SELF_SUFFICIENCY_RULE)).toBeLessThan(body.indexOf('Automatic pairing policy'));
    expect(body).toContain(TASK_PAIR_SCOPE_DECISION_RULE);
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toContain('pair_task_update');
    expect(body).toContain('commit locally before READY and name that commit as head=');
    expect(body).not.toContain('Only after the assigned auditor applies PASS in a material-backed audit round may the executor commit');
    expect(TASK_PAIR_INTEGRATION_RULE).toContain('"evidence:"');
    expect(TASK_PAIR_INTEGRATION_RULE).toContain('runs the proportionate Final-HEAD Pre-Push Gate on the combined HEAD (judging combined blast radius and coupling for batched or substantial/cross-cutting/high-risk merges to run full local regression when warranted, without a hardcoded magic count n)');
  });

  it('ships a contract where Brain analyzes read-only and plans before pair_create, and the pair gathers evidence, decides when clear and escalates otherwise', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE);
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).not.toContain('Brain does only a QUICK analysis');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('Before calling pair_create, Brain MUST perform foundational read-only analysis');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('without editing product code');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('formulate a concrete DIRECTION and PLAN');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('If read-only triage exceeds a few quick checks (3–5 tool calls or ~30–60s), emit a 1-line heads-up before continuing instead of running silently for minutes.');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('decide for themselves whenever the evidence makes the decision clear');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('report the findings with options and a recommendation to Brain for a new direction');
    expect(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE).toContain('analyze further itself, change the direction, or let the pair execute');
    // The rule comes before the pairing policy it governs.
    expect(body.indexOf(TASK_PAIR_ANALYZE_BEFORE_DISPATCH_RULE)).toBeLessThan(body.indexOf('Automatic pairing policy'));
  });

  it('ships a contract stating auditor=none is a real choice with its own self-validation/report rules, not a lesser one', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain('auditor=<session>|none');
    expect(body).toContain('auditor=none is a real choice, not a lesser one');
    expect(body).toContain('no audit window is assigned');
    expect(body).toContain('nothing auto-picks one for you');
    expect(body).toContain('write DONE straight to Brain with no PASS required');
    expect(body).toContain('leaves the pair open awaiting Brain\'s decision');
    expect(body).toContain('what changed, the worktree path and HEAD or file paths, and your validation result');
  });

  it('encodes the first-principles binary audit rule (objective self-verifiable vs blind-spot/high-consequence), scopes it to audit mode on/explicit request, and bans unconditional small-edit exemptions or splitting into two auditor="none" tasks', () => {
    const body = buildTaskPairMarkerContract();
    const policy = body.slice(body.indexOf('Automatic pairing policy:'));
    expect(policy).toContain('quick small tasks that finish right away are handled directly by Brain (only when they pass the objective/low-risk gate below)');
    expect(policy).toContain('Simple tasks, small edits, and queries that pass the objective/low-risk gate below use one executor with `auditor="none"`');
    expect(policy).not.toContain('Simple tasks, small edits, and queries use one executor with `auditor="none"`');
    expect(policy).toContain('First-principles audit decision rule (applies when audit mode is on, or whenever the user explicitly requests auditing; when audit mode is off, pair dispatch is unchanged and auditor defaults to `auditor="none"` unless explicitly requested)');
    expect(policy).toContain('Objective self-verifiable tasks default to single-executor (`auditor="none"`)');
    expect(policy).toContain('reaching the target IP');
    expect(policy).toContain('passing health check');
    expect(policy).toContain('Safety gate — NOT exempt regardless of task size');
    expect(policy).toContain('high-risk or irreversible production changes');
    expect(policy).toContain('security/permission boundaries');
    expect(policy).toContain('wide regression surface');
    expect(policy).toContain('Blind-spot, subjective, or high-consequence deliverables MUST use a single independent `executor + auditor` task pair');
    expect(policy).toContain('Brain must not bypass a task pair by authoring and publishing them alone');
    expect(policy).toContain('PPT decks/public copy');
    expect(policy).toContain('compliance/security/contract review materials');
    expect(policy).toContain('critical financial/business/statistical data tables and reconciliations');
    expect(policy).toContain('Never split a single goal requiring execution plus audit (or dual-model review) into two parallel `auditor="none"` tasks');
    expect(policy).toContain('When audit mode is on, complex/cross-file/engineering tasks use an executor plus an independent auditor and heartbeat');
    expect(policy).toContain('when audit mode is off, still use `pair_create` for longer tasks with `auditor="none"` by default');
    expect(policy).toContain('Explicit user choices always win');

    expect(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE).toContain('When audit mode is on (or user requests audit):');
    expect(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE).toContain('target-IP reachability');
    expect(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE).toContain('irreversible/security/wide-regression changes are NOT exempt regardless of size');
    expect(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE).toContain('MUST use one executor+auditor pair');
    expect(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE).toContain('never split into two auditor="none" tasks');
    expect(TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE).toContain('When audit mode is off, pair dispatch is unchanged and auditor defaults to "none" unless explicitly requested.');

    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('quick small tasks that finish right away are handled directly by Brain (only when they pass the objective/low-risk gate below)');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('When audit mode is on (or whenever the user explicitly requests auditing)');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('first-principles binary rule');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('network reachability to target IP');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('service health check');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('NOT exempt regardless of task size even if one probe passes');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('MUST use one independent executor + auditor pair');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('PPT decks');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('critical financial/business/statistical data tables and reconciliations');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('Never split a single task that needs execution plus audit (or dual-model review) into two parallel auditor="none" tasks');
    expect(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY).toContain('When audit mode is off, pair dispatch is unchanged and auditor defaults to auditor="none" unless the user explicitly requests auditing.');
    expect(buildTaskPairMarkerContract({ nonDeveloperMode: true })).toContain(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY);
  });

  it('routes bounded low-risk routine tasks to economy pool when configured and audits via primary pool', () => {
    expect(TASK_PAIR_ECONOMY_POOL_RULE).toContain('Economy pool routing:');
    expect(TASK_PAIR_ECONOMY_POOL_RULE).toContain('executionPool="economy"');
    expect(TASK_PAIR_ECONOMY_POOL_RULE).toContain('bounded, low-complexity, low-risk routine tasks');
    expect(TASK_PAIR_ECONOMY_POOL_RULE).toContain('primary pool');
    expect(TASK_PAIR_ECONOMY_POOL_RULE).toContain('Complex, cross-file architectural');
    expect(TASK_PAIR_ECONOMY_POOL_RULE).toContain('Explicit user pool or model instructions always take precedence');
    expect(TASK_PAIR_ECONOMY_POOL_SHORT_RULE).toContain('executionPool="economy"');
    expect(TASK_PAIR_ECONOMY_POOL_SHORT_RULE).toContain('primary pool');

    const body = buildTaskPairMarkerContract();
    const policy = body.slice(body.indexOf('Automatic pairing policy:'));
    expect(policy).toContain('Economy pool routing:');
    expect(policy).toContain('executionPool="economy"');
    expect(policy).toContain('bounded, low-complexity, low-risk routine tasks');
    expect(policy).toContain('primary pool');
    expect(policy).toContain('Complex, cross-file architectural');
    expect(policy).toContain('Explicit user pool or model instructions always take precedence');
  });

  it('ships a contract telling Brain pair_dispatch is normally enough on its own, auto-queuing over the limit, and teaches no QUEUE/DISPATCH marker', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain('pair_dispatch auto-queues an existing pair when capacity is unavailable');
    expect(body).toContain('no need to defer work yourself');
    // Brain drives pairs with the MCP tools only: the marker forms are no longer taught (the daemon still parses them).
    expect(body).not.toContain('DISPATCH is normally all you need');
    expect(body).not.toContain('QUEUE <taskId> title="..." ...');
    expect(body).not.toContain('urgent=true');
  });

  it('ships a contract telling both roles to ask (send a message) instead of leaving a question only in their own reply', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain(TASK_PAIR_ASK_DONT_JUST_REPLY_RULE);
    expect(body).toContain('never leave the question only in your own reply');
  });

  it('ships a contract telling the executor to report its worktree/HEAD to Brain after PASS and never push any branch', () => {
    const body = buildTaskPairMarkerContract();
    expect(body).toContain(TASK_PAIR_INTEGRATION_RULE);
    expect(body).toContain('report the worktree path and HEAD to Brain');
    expect(body).toContain('never push any branch');
    expect(body).toContain('Brain merges commits into dev and pushes dev');
  });
});

describe('task-pair severity judgement', () => {
  it.each([
    ['REWORK', { blocking: 'P0', p0: '1', p1: '2' }, 'consistent'],
    ['REWORK', { blocking: 'P0', p0: '0', p1: '3' }, 'inconsistent'],
    ['REWORK', {}, 'missing_severity'],
    ['PASS', { blocking: 'P0', p2: '1', p4: '2' }, 'consistent'],
    ['PASS', { blocking: 'P0', p0: '1' }, 'inconsistent'],
    ['PASS', {}, 'implicit_zero'],
  ] as const)('%s %o is %s under P0', (verb, attrs, expected) => {
    expect(judgeTaskPairVerdict(verb, attrs, ['P0']).judgement).toBe(expected);
  });

  it('judges by the pair set and tags a stated mismatch', () => {
    const result = judgeTaskPairVerdict('REWORK', { blocking: 'P0', p1: '1' }, ['P0', 'P1']);
    expect(result).toMatchObject({ judgement: 'consistent', blockingMismatch: true });
  });

  it('normalizes pairBlocking at judgeTaskPairVerdict entry so omitted P0 still blocks', () => {
    const heldPass = judgeTaskPairVerdict('PASS', { blocking: 'P2', p0: '1' }, ['P2']);
    expect(heldPass).toMatchObject({
      judgement: 'inconsistent',
      blockingCount: 1,
      statedBlocking: ['P0', 'P2'],
      blockingMismatch: false,
    });

    const appliedRework = judgeTaskPairVerdict('REWORK', { blocking: 'P2', p0: '1' }, ['P2']);
    expect(appliedRework).toMatchObject({
      judgement: 'consistent',
      blockingCount: 1,
      statedBlocking: ['P0', 'P2'],
      blockingMismatch: false,
    });
  });
});

describe('task-pair state machine', () => {
  it('has a defined, non-throwing effect for every verb from every status', () => {
    for (const status of TASK_PAIR_STATUSES) {
      for (const verb of TASK_PAIR_VERBS) {
        for (const writer of [BRAIN, EXEC, AUD, 'deck_sub_other']) {
          const result = applyTaskPairMarker(withStatus(status), { knownVerb: verb, taskId: 'T42', attrs: {} }, ctx(writer));
          expect(result.effect).toEqual(expect.any(String));
        }
      }
    }
  });

  it('runs the normal audit loop with severity-tagged verdicts and counts rounds', () => {
    const { pair } = run([
      [BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`],
      ['daemon', `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`],
      [EXEC, '<!-- IMCODES_TASK STARTED T42 -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      [AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      [AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->'],
      [EXEC, '<!-- IMCODES_TASK DONE T42 -->'],
    ]);
    expect(pair).toMatchObject({ status: 'done', round: 2, passRound: 2 });
    expect(pair.flags).not.toContain('unaudited');
  });

  it('never notices Brain during a normal round: a REWORK, its fix, and the PASS are all settled between executor and auditor', () => {
    const { intents } = run([
      [BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`],
      ['daemon', `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`],
      [EXEC, '<!-- IMCODES_TASK STARTED T42 -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      [AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 p1=2 -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      [AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->'],
      [EXEC, '<!-- IMCODES_TASK DONE T42 -->'],
    ]);
    const brainNotices = intents.flat().filter((intent) => (intent as { kind: string }).kind === 'brain_notice');
    expect(brainNotices).toEqual([]);
    // The REWORK notice itself goes to the executor, never to Brain.
    expect(intents.flat()).toContainEqual(expect.objectContaining({ kind: 'rework_notice', to: EXEC }));
  });

  it('tells the executor on a consistent REWORK', () => {
    const result = apply(withStatus('in_audit'), AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 p1=2 -->');
    expect(result.pair?.status).toBe('rework');
    expect(result.intents).toContainEqual(expect.objectContaining({ kind: 'rework_notice', to: EXEC }));
  });

  it('holds an inconsistent or severity-less REWORK and a PASS carrying a blocking finding', () => {
    for (const line of [
      '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=0 p1=3 -->',
      '<!-- IMCODES_TASK REWORK T42 -->',
      '<!-- IMCODES_TASK PASS T42 blocking=P0 p0=1 -->',
    ]) {
      const result = apply(withStatus('in_audit'), AUD, line);
      expect(result.pair?.status).toBe('in_audit');
      expect(result.intents).toContainEqual(expect.objectContaining({ kind: 'correction', to: AUD }));
    }
  });

  it('accepts a PASS with follow-ups only and a custom blocking set', () => {
    expect(apply(withStatus('in_audit'), AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 p2=1 p4=2 -->').pair?.status).toBe('passed');
    const custom = withStatus('in_audit', ' blocking=P0,P1');
    expect(custom.blocking).toEqual(['P0', 'P1']);
    expect(apply(custom, AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0,P1 p1=1 -->').pair?.status).toBe('rework');
  });

  it('does not apply a PASS outside in_audit or without material, including a first marker on an unknown pair', () => {
    const outside = apply(withStatus('working'), AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->');
    expect(outside).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'working' });
    expect(outside.intents).toContainEqual(expect.objectContaining({ kind: 'policy_notice', to: AUD }));
    const noMaterial = apply({ ...withStatus('in_audit'), material: undefined }, AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->');
    expect(noMaterial).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'in_audit' });
    expect(noMaterial.pair?.status).toBe('in_audit');
    expect(apply(undefined, AUD, '<!-- IMCODES_TASK PASS T999 blocking=P0 -->')).toMatchObject({
      effect: 'recorded', unusual: true, pair: undefined,
      intents: [expect.objectContaining({ kind: 'policy_notice', taskId: 'T999' })],
    });
  });

  it('records late participant markers after PASS without reopening the pair', () => {
    const passed = apply(withStatus('in_audit'), AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->').pair!;
    expect(passed.status).toBe('passed');
    for (const [writer, verb] of [
      [EXEC, 'READY_FOR_AUDIT'],
      [EXEC, 'REWORK'],
      [AUD, 'PASS'],
      [EXEC, 'STARTED'],
      [EXEC, 'WORKING'],
    ] as const) {
      const result = apply(passed, writer, `<!-- IMCODES_TASK ${verb} T42${verb === 'READY_FOR_AUDIT' ? ' path=/workspace' : verb === 'REWORK' ? ' blocking=P0 p0=1' : ''} -->`);
      expect(result).toMatchObject({ effect: 'recorded', unusual: true, fromStatus: 'passed', toStatus: 'passed' });
      expect(result.pair).toBeUndefined();
    }
    // The executor's ordinary close remains the one participant transition
    // allowed after PASS.
    expect(apply(passed, EXEC, '<!-- IMCODES_TASK DONE T42 -->').pair?.status).toBe('done');
  });

  it('records late READY/REWORK/PASS after DONE without changing terminal state', () => {
    const done = withStatus('done');
    for (const [writer, verb] of [
      [EXEC, 'READY_FOR_AUDIT'],
      [AUD, 'REWORK'],
      [AUD, 'PASS'],
    ] as const) {
      const suffix = verb === 'READY_FOR_AUDIT' ? ' path=/workspace' : verb === 'REWORK' ? ' blocking=P0 p0=1' : ' blocking=P0';
      const result = apply(done, writer, `<!-- IMCODES_TASK ${verb} T42${suffix} -->`);
      expect(result).toMatchObject({ effect: 'recorded', unusual: true, fromStatus: 'done', toStatus: 'done' });
      expect(result.pair?.status ?? done.status).toBe('done');
    }
  });

  it('requires a fresh material-backed in_audit round before PASS after REWORK', () => {
    const rework = apply(withStatus('in_audit'), AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->').pair!;
    const stalePass = apply(rework, AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->');
    expect(stalePass).toMatchObject({ effect: 'recorded', unusual: true, fromStatus: 'rework', toStatus: 'rework' });
    expect(stalePass.pair?.status).toBe('rework');
    const fresh = apply(rework, EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->').pair!;
    expect(apply(fresh, AUD, '<!-- IMCODES_TASK PASS T42 blocking=P0 -->').pair?.status).toBe('passed');
  });

  it('bounds the correction loop at the per-round cap and then tells Brain once', () => {
    let pair = withStatus('in_audit');
    const corrections: unknown[] = [];
    const notices: unknown[] = [];
    for (let i = 0; i < 5; i += 1) {
      const result = apply(pair, AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=0 p1=3 -->');
      pair = result.pair!;
      corrections.push(...result.intents.filter((intent) => intent.kind === 'correction'));
      notices.push(...result.intents.filter((intent) => intent.kind === 'brain_notice'));
    }
    expect(corrections).toHaveLength(TASK_PAIR_MESSAGE_CAP_PER_ROUND);
    expect(notices).toEqual([{ kind: 'brain_notice', flag: 'verdict_inconsistent' }]);
    expect(pair.flags).toContain('verdict_inconsistent');
    // A new round clears the cap.
    pair = apply({ ...pair, status: 'rework' }, EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->').pair!;
    expect(pair.flags).not.toContain('verdict_inconsistent');
  });

  it('keeps audited DONE before PASS from advancing or ending the pair', () => {
    const pair = withStatus('working');
    const result = apply(pair, EXEC, '<!-- IMCODES_TASK DONE T42 -->');
    expect(result).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'working' });
    expect(result.intents).toContainEqual(expect.objectContaining({ kind: 'policy_notice', to: EXEC }));
  });

  it('keeps DONE from in_audit waiting for the verdict', () => {
    expect(apply(withStatus('in_audit'), EXEC, '<!-- IMCODES_TASK DONE T42 -->')).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'in_audit' });
  });

  it('lets Brain force completion, flagged unaudited', () => {
    const result = apply(withStatus('rework'), BRAIN, '<!-- IMCODES_TASK DONE T42 force=true -->');
    expect(result.pair).toMatchObject({ status: 'done', flags: expect.arrayContaining(['unaudited']) });
    // force from anyone else is not authority to finish.
    expect(apply(withStatus('rework'), EXEC, '<!-- IMCODES_TASK DONE T42 force=true -->').pair?.status).toBe('rework');
  });

  it('allows only Brain/daemon to CANCEL, and Brain force/CANCEL work from any active state', () => {
    const rejected = apply(withStatus('working'), EXEC, '<!-- IMCODES_TASK CANCEL T42 -->');
    expect(rejected).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'working' });
    expect(rejected.intents).toContainEqual(expect.objectContaining({ kind: 'policy_notice', to: EXEC }));
    expect(apply(withStatus('in_audit'), BRAIN, '<!-- IMCODES_TASK CANCEL T42 -->').pair?.status).toBe('cancelled');
    expect(apply(withStatus('in_audit'), BRAIN, '<!-- IMCODES_TASK DONE T42 force=true -->').pair?.status).toBe('done');
  });

  it('reports auditor=none DONE to Brain and waits for Brain to decide', () => {
    const none = run([[BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=none -->`]]).pair;
    expect(apply(none, EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->')).toMatchObject({ effect: 'recorded' });
    expect(apply(none, AUD, '<!-- IMCODES_TASK PASS T42 -->')).toMatchObject({ effect: 'recorded' });
    const reported = apply(none, EXEC, '<!-- IMCODES_TASK DONE T42 -->').pair!;
    expect(reported.status).toBe('awaiting_brain_decision');
    expect(reported.flags).not.toContain('unaudited');
    expect(apply(reported, BRAIN, '<!-- IMCODES_TASK DONE T42 -->').pair?.status).toBe('done');
  });

  it('never moves an auditor=none pair to passed, whoever writes PASS and whatever the order', () => {
    const none = run([[BRAIN, `<!-- IMCODES_TASK DISPATCH T44 executor=${EXEC} auditor=none -->`], ['daemon', '<!-- IMCODES_TASK DISPATCH T44 -->'], [EXEC, '<!-- IMCODES_TASK STARTED T44 -->']]).pair;
    expect(none.status).toBe('working');
    for (const writer of [EXEC, AUD, BRAIN, 'daemon']) {
      const result = apply(none, writer, '<!-- IMCODES_TASK PASS T44 -->');
      expect(result.pair?.status ?? none.status).toBe('working');
      expect(result.toStatus).not.toBe('passed');
    }
    // READY then PASS (the sequence an audited pair would pass through) still cannot pass it.
    const ready = apply(none, EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T44 path=/workspace -->').pair ?? none;
    for (const writer of [AUD, BRAIN]) {
      expect(apply(ready, writer, '<!-- IMCODES_TASK PASS T44 -->').pair?.status ?? ready.status).not.toBe('passed');
    }
    expect(none.passRound).toBeUndefined();
  });

  it('does not let an unrelated participant resume a no-auditor pair awaiting Brain', () => {
    const none = run([[BRAIN, `<!-- IMCODES_TASK DISPATCH T43 executor=${EXEC} auditor=none -->`]]).pair;
    const reported = apply(none, EXEC, '<!-- IMCODES_TASK DONE T43 -->').pair!;
    const result = apply(reported, 'deck_sub_other', '<!-- IMCODES_TASK WORKING T43 -->');
    expect(result).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'awaiting_brain_decision' });
    expect(result.pair?.status).toBe('awaiting_brain_decision');
    expect(result.intents).toContainEqual(expect.objectContaining({ kind: 'policy_notice', to: 'deck_sub_other' }));
  });

  it('returns an in_audit pair to working on REASSIGN auditor=none', () => {
    expect(apply(withStatus('in_audit'), BRAIN, '<!-- IMCODES_TASK REASSIGN T42 auditor=none -->').pair?.status).toBe('working');
  });

  it('changes roles only through the pair Brain', () => {
    expect(apply(withStatus('in_audit'), AUD, '<!-- IMCODES_TASK DISPATCH T42 executor=deck_sub_b -->')).toMatchObject({ effect: 'recorded', unusual: true, pair: undefined });
    expect(apply(withStatus('in_audit'), EXEC, '<!-- IMCODES_TASK REASSIGN T42 auditor=deck_sub_c -->').pair).toBeUndefined();
    const reassigned = apply(withStatus('in_audit'), BRAIN, '<!-- IMCODES_TASK REASSIGN T42 auditor=deck_sub_c -->').pair!;
    expect(reassigned).toMatchObject({ auditor: 'deck_sub_c', previousAuditors: [AUD] });
    const reassignedExec = apply(withStatus('working'), BRAIN, '<!-- IMCODES_TASK REASSIGN T42 executor=deck_sub_b -->').pair!;
    expect(reassignedExec).toMatchObject({ executor: 'deck_sub_b', previousExecutors: [EXEC] });
  });

  it('applies a non-participant status marker as unusual without changing roles', () => {
    const result = apply(withStatus('working'), 'deck_sub_other', '<!-- IMCODES_TASK WORKING T42 -->');
    expect(result).toMatchObject({ unusual: true });
    expect(result.pair).toMatchObject({ executor: EXEC, auditor: AUD });
  });

  it('records PASS/DONE on a terminal pair without reopening it', () => {
    expect(apply(withStatus('done'), EXEC, '<!-- IMCODES_TASK DONE T42 -->')).toMatchObject({ effect: 'recorded' });
  });

  it('treats Brain title-only DISPATCH as metadata in every pair status', () => {
    for (const status of ['cancelled', 'done', 'passed', 'queued', 'working'] as const) {
      const existing = withStatus(status);
      existing.flags = ['blocked'];
      existing.flagSides.blocked = 'executor';
      const result = apply(existing, BRAIN, '<!-- IMCODES_TASK DISPATCH T42 title="Correct title" -->');
      expect(result).toMatchObject({
        effect: 'title_updated',
        unusual: false,
        fromStatus: status,
        toStatus: status,
        intents: [],
      });
      expect(result.pair).toMatchObject({ status, title: 'Correct title', flags: ['blocked'] });
    }
  });

  it('rejects lifecycle DISPATCH attributes on a terminal pair instead of reviving it', () => {
    for (const status of ['cancelled', 'done'] as const) {
      const result = apply(withStatus(status), BRAIN, '<!-- IMCODES_TASK DISPATCH T42 title="Retry" executor=deck_sub_new -->');
      expect(result).toMatchObject({ effect: 'recorded', unusual: true, fromStatus: status, toStatus: status });
      expect(result.pair?.status).toBe(status);
      expect(result.intents).toContainEqual(expect.objectContaining({ kind: 'policy_notice', to: BRAIN }));
      expect(result.intents).not.toContainEqual(expect.objectContaining({ kind: 'slot_changed' }));
    }
  });

  it('never lets a participant revive a closed (cancelled or done) pair; only the Brain or daemon can, and the writer is told it is closed (tsk_83375afb5a)', () => {
    for (const status of ['cancelled', 'done'] as const) {
      const closed = withStatus(status);
      for (const [writer, line] of [
        [EXEC, '<!-- IMCODES_TASK STARTED T42 -->'],
        [EXEC, '<!-- IMCODES_TASK WORKING T42 -->'],
        [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
        [AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->'],
      ] as const) {
        const result = apply(closed, writer, line);
        expect(result.pair?.status ?? closed.status, `${status} ${writer} ${line}`).toBe(status);
        expect(result.effect, `${status} ${writer} ${line}`).toBe('recorded');
        expect(result.unusual, `${status} ${writer} ${line}`).toBe(true);
        expect(result.intents, `${status} ${writer} ${line}`).toEqual([{ kind: 'closed_pair_notice', to: writer }]);
      }
      // A lifecycle DISPATCH must not silently revive a terminal pair; Brain
      // uses QUEUE when an explicit reopen is intended.
      expect(apply(closed, BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`)).toMatchObject({
        effect: 'recorded', unusual: true, fromStatus: status, toStatus: status,
      });
      expect(apply(closed, BRAIN, '<!-- IMCODES_TASK QUEUE T42 title="retry" -->').pair?.status).toBe('queued');
    }
  });

  it('caps the closed-pair notice at one per writer per closure (D6.9: every marker-triggered message is bounded)', () => {
    const { intents } = run([
      [BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`],
      [BRAIN, '<!-- IMCODES_TASK CANCEL T42 -->'],
      // Same writer, three repeats: only the first gets a notice.
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
      // A DIFFERENT writer still gets their own first notice.
      [AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->'],
      [AUD, '<!-- IMCODES_TASK REWORK T42 blocking=P0 p0=1 -->'],
    ]);
    const execNotices = intents.slice(2, 5);
    expect(execNotices[0]).toEqual([{ kind: 'closed_pair_notice', to: EXEC }]);
    expect(execNotices[1]).toEqual([]);
    expect(execNotices[2]).toEqual([]);
    const audNotices = intents.slice(5, 7);
    expect(audNotices[0]).toEqual([{ kind: 'closed_pair_notice', to: AUD }]);
    expect(audNotices[1]).toEqual([]);
  });

  it('re-arms the closed-pair notice once Brain reopens the pair', () => {
    const { pair } = run([
      [BRAIN, `<!-- IMCODES_TASK DISPATCH T42 executor=${EXEC} auditor=${AUD} -->`],
      [BRAIN, '<!-- IMCODES_TASK CANCEL T42 -->'],
      [EXEC, '<!-- IMCODES_TASK READY_FOR_AUDIT T42 path=/workspace -->'],
    ]);
    expect(pair.closedNoticeSentTo).toEqual([EXEC]);
    const reopened = apply(pair, BRAIN, '<!-- IMCODES_TASK QUEUE T42 title="retry" -->').pair!;
    expect(reopened.closedNoticeSentTo).toBeUndefined();
  });

  it('sets and clears side flags on progress', () => {
    const blocked = apply(withStatus('working'), EXEC, '<!-- IMCODES_TASK BLOCKED T42 note="need DB creds" -->').pair!;
    expect(blocked.flags).toContain('blocked');
    const resumed = apply(blocked, EXEC, '<!-- IMCODES_TASK WORKING T42 -->').pair!;
    expect(resumed.flags).not.toContain('blocked');
    expect(resumed.status).toBe('working');
  });

  it('asks for an auditor replacement when the executor is blocked on the auditor, capped per round', () => {
    let pair = withStatus('in_audit');
    const replacements: unknown[] = [];
    for (let i = 0; i < 4; i += 1) {
      const result = apply(pair, EXEC, '<!-- IMCODES_TASK BLOCKED T42 note="auditor silent" -->');
      pair = result.pair!;
      replacements.push(...result.intents.filter((intent) => intent.kind === 'replace_auditor'));
    }
    expect(replacements).toHaveLength(TASK_PAIR_MESSAGE_CAP_PER_ROUND);
    expect(pair.flags).toContain('replacement_churn');
  });

  it('queues a marker-sourced dispatch that names no auditor instead of picking immediately -- the queue drain picks it at start', () => {
    const result = apply(undefined, BRAIN, `<!-- IMCODES_TASK DISPATCH T50 executor=${EXEC} -->`);
    expect(result.pair).toMatchObject({ status: 'queued', executor: EXEC });
    expect(result.pair?.flags ?? []).not.toContain('needs_auditor');
    expect(result.intents).toEqual([{ kind: 'slot_changed' }]);
  });

  it('implicitDispatch (send_message task metadata) still asks the daemon to pick an auditor immediately when none is named', () => {
    // Unlike a genuine Brain/agent marker (source 'marker', capacity-gated
    // above), a `send_message` task-tagged dispatch is a distinct, narrower
    // mechanism that keeps its original unconditional-start behavior.
    const result = applyTaskPairMarker(undefined, marker(`<!-- IMCODES_TASK DISPATCH T50b executor=${EXEC} -->`), ctx(BRAIN, { source: 'implicit_dispatch' }));
    expect(result.pair).toMatchObject({ status: 'working', executor: EXEC });
    expect(result.pair?.flags).toContain('needs_auditor');
    expect(result.intents).toContainEqual({ kind: 'pick_auditor' });
  });

  it('owner rule: keeps an explicit executormodel=/auditormodel= on the pair and still asks the daemon to pick by it', () => {
    const result = apply(undefined, BRAIN, '<!-- IMCODES_TASK DISPATCH T52 executormodel=gpt-6-luna auditormodel=claude-sonnet-5 -->');
    expect(result.pair).toMatchObject({ status: 'queued', executorModel: 'gpt-6-luna', auditorModel: 'claude-sonnet-5' });
    expect(result.pair?.executor).toBeUndefined();
    expect(result.pair?.auditor).toBeUndefined();
    // Picking by the named model happens when the queue drain starts this
    // pair (scheduler.ts#runQueueOnce), not as an immediate intent here.
    expect(result.intents).toEqual([{ kind: 'slot_changed' }]);
  });

  it('owner rule: an explicit executor=/auditor= session still wins over an unrelated model attr and needs no pick', () => {
    const result = apply(undefined, BRAIN, `<!-- IMCODES_TASK DISPATCH T53 executor=${EXEC} auditor=${AUD} auditormodel=claude-sonnet-5 -->`);
    expect(result.pair).toMatchObject({ executor: EXEC, auditor: AUD, auditorModel: 'claude-sonnet-5' });
    expect(result.intents).not.toContainEqual({ kind: 'pick_auditor' });
  });

  it('owner rule: REASSIGN with only auditormodel= re-triggers the pick for a pair that still has no auditor', () => {
    const noAuditor = apply(undefined, BRAIN, `<!-- IMCODES_TASK DISPATCH T54 executor=${EXEC} -->`).pair!;
    const result = apply(noAuditor, BRAIN, '<!-- IMCODES_TASK REASSIGN T54 auditormodel=claude-sonnet-5 -->');
    expect(result.pair).toMatchObject({ auditorModel: 'claude-sonnet-5' });
    expect(result.intents).toContainEqual({ kind: 'pick_auditor' });
  });

  it('owner rule: REASSIGN with only auditormodel= on a pair that already has an auditor records the model but does not replace the current auditor', () => {
    const withAuditor = apply(undefined, BRAIN, `<!-- IMCODES_TASK DISPATCH T55 executor=${EXEC} auditor=${AUD} -->`).pair!;
    const result = apply(withAuditor, BRAIN, '<!-- IMCODES_TASK REASSIGN T55 auditormodel=claude-sonnet-5 -->');
    expect(result.pair).toMatchObject({ auditor: AUD, auditorModel: 'claude-sonnet-5' });
    expect(result.intents).not.toContainEqual({ kind: 'pick_auditor' });
  });

  it('a REASSIGN without an explicit auditor= never re-enables audit on a pair that is auditor=none', () => {
    const none = apply(undefined, BRAIN, `<!-- IMCODES_TASK DISPATCH T56 executor=${EXEC} auditor=none -->`).pair!;
    // auditormodel= alone is a hint for the daemon's next automatic pick; it
    // must not itself flip a deliberately-none pair back into audited mode.
    const result = apply(none, BRAIN, '<!-- IMCODES_TASK REASSIGN T56 auditormodel=claude-sonnet-5 -->');
    expect(result.pair).toMatchObject({ auditor: TASK_PAIR_NO_AUDITOR, auditorModel: 'claude-sonnet-5' });
    expect(result.pair?.flags).not.toContain('needs_auditor');
    expect(result.intents).not.toContainEqual({ kind: 'pick_auditor' });
  });

  it('gives an executor-created pair the fallback Brain', () => {
    const result = apply(undefined, EXEC, '<!-- IMCODES_TASK STARTED T51 auditor=deck_sub_aud -->');
    expect(result.pair).toMatchObject({ brain: BRAIN, executor: EXEC, status: 'working' });
  });

  it('keeps a queued pair without an executor queued when someone else reports progress', () => {
    const queued = run([[BRAIN, '<!-- IMCODES_TASK QUEUE T43 title="Export" -->']]).pair;
    for (const verb of ['STARTED', 'WORKING', 'READY_FOR_AUDIT', 'DONE']) {
      expect(apply(queued, 'deck_sub_x', `<!-- IMCODES_TASK ${verb} T43 -->`)).toMatchObject({ effect: 'recorded', pair: undefined });
    }
  });

  it('never creates or changes a pair for an unresolved task id', () => {
    expect(apply(undefined, EXEC, '<!-- IMCODES_TASK STARTED - -->')).toMatchObject({ effect: 'unresolved', pair: undefined });
    expect(apply(withStatus('working'), EXEC, '<!-- IMCODES_TASK DONE - -->').pair).toBeUndefined();
  });

  it('stores a queued brief and treats QUEUE - max= as queue settings', () => {
    const scan = scanTaskPairMarkers('<!-- IMCODES_TASK QUEUE T43 title="Export" -->\nbrief body\n<!-- IMCODES_TASK_END T43 -->');
    const queued = applyTaskPairMarker(undefined, scan.markers[0]!, ctx(BRAIN)).pair!;
    expect(queued).toMatchObject({ status: 'queued', brief: 'brief body', title: 'Export', brain: BRAIN });
    expect(apply(undefined, BRAIN, '<!-- IMCODES_TASK QUEUE - max=8 -->').intents)
      .toEqual([{ kind: 'queue_settings', brain: BRAIN, maxConcurrency: 8 }]);
  });
});

describe('pair binding ids', () => {
  it('formats and parses the documented pair:<taskId>:<role> shape', () => {
    expect(taskPairBindingId('tsk_0a1b2c3d4e', 'executor')).toBe('pair:tsk_0a1b2c3d4e:executor');
    expect(parseTaskPairBindingId('pair:tsk_0a1b2c3d4e:auditor')).toEqual({ taskId: 'tsk_0a1b2c3d4e', role: 'auditor' });
    // A task id may itself contain ':'; the role is always the last segment.
    expect(parseTaskPairBindingId(taskPairBindingId('a:b', 'executor'))).toEqual({ taskId: 'a:b', role: 'executor' });
  });

  it('rejects legacy assignment ids and malformed bindings', () => {
    for (const value of ['asg_5gl', 'pair:', 'pair:executor', 'pair::executor', 'pair:T1:brain', 'pair:T1', undefined, 7]) {
      expect(parseTaskPairBindingId(value)).toBeUndefined();
    }
  });

  it('binds only the executor and a real auditor of the pair', () => {
    const pair = { taskId: 'T1', executor: 'exec', auditor: 'aud' } as never;
    expect(taskPairBindingOf(pair, 'exec')).toBe('pair:T1:executor');
    expect(taskPairBindingOf(pair, 'aud')).toBe('pair:T1:auditor');
    expect(taskPairBindingOf(pair, 'brain')).toBeUndefined();
    expect(taskPairBindingOf({ taskId: 'T1', executor: 'exec', auditor: TASK_PAIR_NO_AUDITOR } as never, TASK_PAIR_NO_AUDITOR)).toBeUndefined();
    expect(taskPairBindingOf(undefined, 'exec')).toBeUndefined();
  });
});

describe('isTaskPairHeartbeatReason', () => {
  it('matches quiet-side nudges and the Brain heartbeat only', () => {
    expect(isTaskPairHeartbeatReason('nudge-executor')).toBe(true);
    expect(isTaskPairHeartbeatReason('nudge-auditor')).toBe(true);
    expect(isTaskPairHeartbeatReason('brain-heartbeat')).toBe(true);
    expect(isTaskPairHeartbeatReason('brain-decision-reminder')).toBe(false);
    expect(isTaskPairHeartbeatReason('brain-workspace-kept')).toBe(false);
    expect(isTaskPairHeartbeatReason('import-correction')).toBe(false);
  });
});

describe('hasTaskPairNeedsDecisionMarker', () => {
  it('matches a NEEDS_DECISION marker line but not one inside a code fence', () => {
    expect(hasTaskPairNeedsDecisionMarker('Options:\n<!-- IMCODES_TASK NEEDS_DECISION - note="A or B" -->')).toBe(true);
    expect(hasTaskPairNeedsDecisionMarker('```\n<!-- IMCODES_TASK NEEDS_DECISION - note="x" -->\n```')).toBe(false);
    expect(hasTaskPairNeedsDecisionMarker('plain reply, no marker')).toBe(false);
  });
});


describe('history-based child supervision contract', () => {
  it('teaches scoped, on-demand progress reads without waking or inferring completion', () => {
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain('session_history({sessionId:');
    expect(contract).toContain('same main-session tree');
    expect(contract).toContain('kind:"tool"');
    expect(contract).toContain('without waking it');
    expect(contract).toContain('silence or a last invocation does not prove completion');
    expect(contract).toContain('not heartbeat polling');
  });
});


describe('pair contract consistency regressions', () => {
  it('requires the MCP namespace for inter-session sends rather than provider-native or stale delegation tools', () => {
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain('IM.codes imcodes-memory MCP send_im_message tool');
    expect(contract).toContain('{target: "<deck_* sessionName>", message: "..."}');
    expect(contract).toContain('mcp_imcodes-memory_send_im_message');
    expect(contract).toContain('call_mcp_tool in lazy mode');
    expect(contract).toContain('alias send_message');
    expect(contract).toContain('provider built-in subagent send_message ({Recipient, Message})');
    expect(contract).toContain('stale delegation_reply from an earlier daemon epoch');
  });

  it('keeps NEEDS_DECISION the sole idle-Brain exception without teaching lifecycle markers', () => {
    expect(TASK_PAIR_NEEDS_DECISION_RULE).toContain('sole Brain-only heartbeat-pause marker exception');
    expect(TASK_PAIR_NEEDS_DECISION_RULE).toContain('`ask_question` / `AskUserQuestion` / `request_user_input`');
    expect(TASK_PAIR_NEEDS_DECISION_RULE).toContain('first marked `(Recommended)`');
    expect(TASK_PAIR_NEEDS_DECISION_RULE).toContain('iOS Lock Screen / Watch prompts and auto-preselects the recommended option');
    expect(TASK_PAIR_NEEDS_DECISION_RULE).toContain('fall back to plain text only if no interactive question tool exists');
    expect(TASK_PAIR_BRAIN_MCP_ONLY_RULE).toContain('sole idle-Brain heartbeat-pause exception');
    expect(TASK_PAIR_BRAIN_MCP_ONLY_RULE).toContain('never for pair lifecycle');
    expect(TASK_PAIR_BRAIN_MCP_ONLY_RULE).not.toMatch(/<!--\s*IMCODES_TASK/);
  });

  it('labels legacy parser compatibility and documents actual capped no-pool creation', () => {
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain('legacy parser compatibility');
    expect(contract).toContain('IMCODES_TASK_END');
    expect(contract).toContain('pair_create carries new briefs');
    expect(contract).toContain(`per-project cap (${TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT})`);
    expect(contract).toContain('unified 3-tier fallback chain up to the per-project cap');
    expect(contract).toContain('(2) same-vendor secondary model');
    expect(contract).toContain('(3) Brain-identical model fallback');
    expect(contract).not.toContain('no session is created');
    expect(contract).not.toContain('no execution pool configured must name the role models or sessions explicitly');
    expect(contract).toContain('Your turns start inside that workspace: never write or commit there');
    expect(contract).toContain('if your shell tool resets to the main checkout on each call');
    expect(contract).toContain('cd or git -C into the workspace path explicitly for read-only checks');
    expect(contract).toContain(TASK_PAIR_SESSION_ISOLATION_AND_POOL_RULE);
    expect(contract).toContain('NEVER assign or reassign a sub-session (executor or auditor) to more than one concurrent open pair');
    expect(TASK_PAIR_BRAIN_MCP_ONLY_RULE).toContain('Never reuse a sub-session across concurrent open pairs');
    expect(TASK_PAIR_BRAIN_MCP_ONLY_RULE).toContain('omit executor/auditor/models on pair_create by default');
  });

  it('lets Brain close an already-passed audited pair without force or unaudited flag, and isolates MCP rejections from chat notices', () => {
    const passed = withStatus('passed');
    const brainDone = applyTaskPairMarker(passed, { knownVerb: 'DONE', taskId: 'T42', attrs: {} }, {
      writer: BRAIN, fallbackBrain: BRAIN, now: 200, source: 'mcp',
    });
    expect(brainDone).toMatchObject({ effect: 'status', unusual: false, toStatus: 'done' });
    expect(brainDone.pair?.flags).not.toContain('unaudited');
    expect(brainDone.intents).toContainEqual({ kind: 'slot_changed' });

    // Auditor still cannot DONE a passed audited pair.
    const audDone = apply(passed, AUD, '<!-- IMCODES_TASK DONE T42 -->');
    expect(audDone).toMatchObject({ effect: 'recorded', unusual: true, toStatus: 'passed' });
    expect(audDone.intents).toContainEqual(expect.objectContaining({ kind: 'policy_notice', to: AUD }));

    // Structured MCP rejection surfaces rejectionReason directly without emitting a chat policy_notice or consuming the cap.
    const working = withStatus('working');
    const mcpRejected = applyTaskPairMarker(working, { knownVerb: 'DONE', taskId: 'T42', attrs: {} }, {
      writer: BRAIN, fallbackBrain: BRAIN, now: 200, source: 'mcp',
    });
    expect(mcpRejected).toMatchObject({
      effect: 'recorded',
      unusual: true,
      toStatus: 'working',
      rejectionReason: expect.stringContaining('DONE cannot close or advance an audited pair'),
    });
    expect(mcpRejected.intents).toEqual([]);
    expect(mcpRejected.pair?.capCounts.policy_rejection).toBeUndefined();
  });

  it('includes unconfigured execution pool auto-apply-and-notify, known reuse, unknown research, pair_create fallback, handled/declined non-reapply, and empty-preset ask-user boundary in Brain contract', () => {
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain(TASK_PAIR_UNCONFIGURED_POOL_RECOMMENDATION_RULE);
    expect(contract).toContain('execution_pool_get');
    expect(contract).toContain('execution_pool_set');
    expect(contract).toContain('learnedModelTiers');
    expect(contract).toContain('unknownModels');
    expect(contract).toContain('search_web');
    expect(contract).toContain('recommended: true');
    expect(contract).toContain('do NOT block waiting for user confirmation');
    expect(contract).toContain('executionPoolRecommendation');
    expect(contract).toContain('executionPoolHandled: true');
    expect(contract).toContain('do NOT re-apply or re-prompt on executionPoolRecommendation');
    expect(contract).toContain('recommendedPresets is empty');
    expect(contract).toContain('actual concurrencyCap returned by execution_pool_set');
    expect(contract).toContain('Settings → Execution Pool');
    expect(contract).not.toContain('do NOT save silently before user confirmation');
    expect(contract).not.toContain('Wait for user confirmation; ONLY AFTER');
  });

  it('publishes the auditor scope boundary rule cleanly in TASK_PAIR_CONTRACT_ID without overriding security or pool constraints', () => {
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).not.toContain('`');
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/govern product scope and design trade-offs/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/never overriding platform security policies, explicit tool\/authorization limits, or execution-pool constraints/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/unattended automation/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/configured privilege\/execution models/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/background remediation/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/confirmation\/consent gates/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/secret\/data leaks/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/once Brain clarifies scope/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/pair_reassign \/ session_close within pairing\/pool rules/);
    expect(TASK_PAIR_AUDITOR_AUTHORITY_RULE).toMatch(/never to evade security, authorization, or pool limits/);
    expect(TASK_PAIR_SCOPE_DECISION_RULE).not.toContain('`');
    expect(TASK_PAIR_SCOPE_DECISION_RULE).not.toContain('<imcodes-agent-identity>');
    expect(buildTaskPairMarkerContract()).not.toContain('<imcodes-agent-identity>');
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toContain('pair_create.pairIdentity');
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toContain('session_identity_set(identityScope="pair")');
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toContain('with no append');
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toMatch(/deduplicate, drop superseded\/conflicting old rules/);
    expect(TASK_PAIR_SCOPE_DECISION_RULE).not.toMatch(/append\s*[:=]\s*true/i);
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toMatch(/pair_reassign \/ session_close/);
    expect(TASK_PAIR_SCOPE_DECISION_RULE).toMatch(/never override platform security policies, tool\/authorization gates, or execution-pool rules/);
    for (const rule of [TASK_PAIR_AUDITOR_AUTHORITY_RULE, TASK_PAIR_SCOPE_DECISION_RULE]) {
      expect(rule).toMatch(/Codex \(codex or codex-sdk\) as executor or auditor/);
      expect(rule).toMatch(/AG \(agy-sdk\)/);
      expect(rule).toMatch(/kick that Codex participant/);
      for (const forbidden of [/remote desktop/i, /firewall/i, /query user/i, /windows/i, /macos/i]) {
        expect(rule).not.toMatch(forbidden);
      }
    }
    expect(buildTaskPairMarkerContract()).toContain(TASK_PAIR_AUDITOR_AUTHORITY_RULE);
    expect(buildTaskPairMarkerContract()).toContain(TASK_PAIR_SCOPE_DECISION_RULE);
  });
});

describe('capacity wait guards and atomic state-machine cleanup', () => {
  it('distinguishes genuine capacity waits from stale flags on active or terminal pairs', () => {
    expect(isTaskPairWaitingForCapacity({ status: 'queued', flags: ['waiting_for_capacity'] })).toBe(true);
    expect(isTaskPairWaitingForCapacity({ status: 'queued', flags: ['no_pool_configured'] })).toBe(true);
    expect(isTaskPairWaitingForCapacity({ status: 'working', flags: ['waiting_for_capacity', 'no_pool_configured'] })).toBe(false);
    expect(isTaskPairWaitingForCapacity({ status: 'in_audit', auditor: 'deck_sub_aud', flags: ['waiting_for_capacity'] })).toBe(false);
    expect(isTaskPairWaitingForCapacity({ status: 'in_audit', flags: ['waiting_for_capacity'] })).toBe(true);
    expect(isTaskPairWaitingForCapacity({ status: 'in_audit', flags: ['needs_auditor'] })).toBe(true);
    expect(isTaskPairWaitingForCapacity({ status: 'in_audit', flags: ['auditor_capacity_hold'] })).toBe(true);
    expect(isTaskPairWaitingForCapacity({ status: 'done', flags: ['waiting_for_capacity', 'needs_auditor', 'auditor_capacity_hold'] })).toBe(false);
    expect(isTaskPairWaitingForCapacity({ status: 'cancelled', flags: ['waiting_for_capacity', 'needs_auditor'] })).toBe(false);

    expect(filterVisibleTaskPairFlags({
      status: 'working',
      flags: ['waiting_for_capacity', 'no_pool_configured', 'blocked'],
    })).toEqual(['blocked']);
    expect(filterVisibleTaskPairFlags({
      status: 'done',
      flags: ['waiting_for_capacity', 'needs_auditor', 'auditor_capacity_hold', 'all_providers_limited', 'unaudited'],
    })).toEqual(['unaudited']);
  });

  it('clears stale capacity wait flags and capacityWaitReason atomically across active, verdict, and terminal transitions', () => {
    const baseQueued = apply(
      undefined,
      BRAIN,
      '<!-- IMCODES_TASK QUEUE T1 -->\ndo work\n<!-- IMCODES_TASK_END T1 -->',
    ).pair!;
    baseQueued.flags = ['waiting_for_capacity', 'no_pool_configured', 'all_providers_limited', 'auditor_capacity_hold'];
    baseQueued.capacityWaitReason = 'waiting for concurrency capacity (3/3 open pairs)';

    const dispatched = applyTaskPairMarker(
      baseQueued,
      marker(`<!-- IMCODES_TASK DISPATCH T1 executor=${EXEC} auditor=${AUD} executorpool=economy auditorpool=primary -->`),
      ctx('daemon', { source: 'queue', now: 2000 }),
    ).pair!;
    expect(dispatched.status).toBe('working');
    expect(dispatched.executorPool).toBe('economy');
    expect(dispatched.auditorPool).toBe('primary');
    expect(dispatched.flags).toEqual([]);
    expect(dispatched.capacityWaitReason).toBeUndefined();

    // Non-queued WORKING / READY_FOR_AUDIT / DONE / CANCEL also strip stale capacity flags atomically.
    const dirtyWorking = { ...dispatched, flags: ['waiting_for_capacity' as const, 'no_pool_configured' as const], capacityWaitReason: 'stale' };
    const afterWorking = applyTaskPairMarker(
      dirtyWorking,
      marker('<!-- IMCODES_TASK WORKING T1 -->'),
      ctx(EXEC, { now: 3000 }),
    ).pair!;
    expect(afterWorking.flags).toEqual([]);
    expect(afterWorking.capacityWaitReason).toBeUndefined();

    const dirtyPassed = { ...afterWorking, status: 'passed' as const, flags: ['waiting_for_capacity' as const, 'needs_auditor' as const], capacityWaitReason: 'stale' };
    const closedDone = applyTaskPairMarker(
      dirtyPassed,
      marker('<!-- IMCODES_TASK DONE T1 -->'),
      ctx(EXEC, { now: 4000 }),
    ).pair!;
    expect(closedDone.status).toBe('done');
    expect(closedDone.flags).toEqual([]);
    expect(closedDone.capacityWaitReason).toBeUndefined();

    const mutTarget = { flags: ['waiting_for_capacity' as const, 'blocked' as const], capacityWaitReason: 'busy' };
    expect(clearTaskPairCapacityFlags(mutTarget)).toBe(true);
    expect(mutTarget).toEqual({ flags: ['blocked'] });
    expect(clearTaskPairCapacityFlags(mutTarget)).toBe(false);
  });
});

describe('multi-machine 7d quota, identity guidance contracts, and collab topology upsert', () => {
  it('includes closed-loop multi-machine 7d quota balancing, 4-scope identity guidance, and memory complement in contracts', () => {
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain(TASK_PAIR_MULTI_MACHINE_QUOTA_RULE);
    expect(contract).toContain(TASK_PAIR_CUSTOM_IDENTITY_GUIDANCE_RULE);
    expect(contract).toContain('sevenDayUsedPercent');
    expect(contract).toContain('collab_send');
    expect(contract).toContain('send_im_message');
    expect(contract).toContain('`append` is FORBIDDEN');
    expect(contract).not.toMatch(/append\s*[:=]\s*true/i);
    expect(contract).toMatch(/do NOT call `session_identity_get` redundantly for a clearly visible target/);
    expect(contract).toMatch(/localOverride/);
    expect(contract).toMatch(/call `session_identity_get` once first when editing the hidden synced `project` profile/);
    expect(contract).toMatch(/deduplicate semantically overlapping items, drop\/replace outdated or conflicting old rules/i);
    expect(contract).toMatch(/IMCODES_COLLAB_TOPOLOGY_START/);
    expect(contract).toContain(IMPORTANT_MEMORY_MCP_TOOL);
    expect(contract).toContain('search_memory');
    expect(contract).toContain('identityScope="pair"');
    expect(contract).toContain('per-step progress log');
    expect(contract).toContain('prompt prefix cache');
    expect(contract).toContain('pair_reassign');
    expect(contract).not.toMatch(/Prefer `project` or `user` scope/);
    expect(contract).toMatch(/BOTH the main Brain AND EVERY child executor\/auditor sub-session/);
    expect(contract).toMatch(/THIS single window ONLY — NOT inherited by child sub-sessions/);
    expect(contract).toMatch(/smart-scope identity saving \(`user`\/`project`\/`session`\/`pair` via direct deduplicated, conflict-resolved overwrite preserving core semantics with no append/);
    expect(contract).toMatch(/without over-compressing/);
    expect(contract).toMatch(/preserve core semantics, exact constraints, commands\/paths\/IDs, and exceptions without over-compressing/);
    expect(contract).not.toMatch(/compact concisely|compact overwrite|compact and overwrite/i);
    expect(contract).toMatch(/brief one-line post-save notice/);
    expect(contract).toMatch(/authorizes ONLY that machine by default/);
    expect(contract).toMatch(/request user confirmation once first/);
    expect(contract).toMatch(/historical events, debugging facts, and decision rationale/);
    expect(contract).toMatch(/active always-injected rules/);
    expect(contract).toMatch(/repeat preferences or coordinate across machines, proactively explain/);
  });

  it('upserts the bounded collab topology block idempotently while preserving user rules', () => {
    const topoA = '## Cross-Machine Collaboration Topology\n- node A';
    const topoB = '## Cross-Machine Collaboration Topology\n- node A\n- node B';
    const blockA = `${IMCODES_COLLAB_TOPOLOGY_START}\n${topoA}\n${IMCODES_COLLAB_TOPOLOGY_END}`;
    const blockB = `${IMCODES_COLLAB_TOPOLOGY_START}\n${topoB}\n${IMCODES_COLLAB_TOPOLOGY_END}`;

    const inserted = upsertCollabTopologyBlock('User custom rule 1', topoA);
    expect(inserted.changed).toBe(true);
    expect(inserted.content).toBe(`User custom rule 1\n\n${blockA}`);

    const unchanged = upsertCollabTopologyBlock(inserted.content, topoA);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.content).toBe(inserted.content);

    const wrapped = `Header rule\n\n${blockA}\n\nFooter rule`;
    const updated = upsertCollabTopologyBlock(wrapped, topoB);
    expect(updated.changed).toBe(true);
    expect(updated.content).toBe(`Header rule\n\n${blockB}\n\nFooter rule`);

    // Unclosed orphan start marker does not corrupt or truncate trailing user text across repeated/updated syncs
    const orphan = `Rule before\n${IMCODES_COLLAB_TOPOLOGY_START}\nManual user text`;
    const withOrphan = upsertCollabTopologyBlock(orphan, topoA);
    expect(withOrphan.changed).toBe(true);
    expect(withOrphan.content).toBe(`${orphan}\n\n${blockA}`);

    // Second call with SAME topology must be idempotent (changed: false) and keep Manual user text
    const withOrphanSecond = upsertCollabTopologyBlock(withOrphan.content, topoA);
    expect(withOrphanSecond.changed).toBe(false);
    expect(withOrphanSecond.content).toBe(withOrphan.content);

    // Third call with UPDATED topology replaces ONLY the complete block while preserving orphan + Manual user text
    const withOrphanThird = upsertCollabTopologyBlock(withOrphanSecond.content, topoB);
    expect(withOrphanThird.changed).toBe(true);
    expect(withOrphanThird.content).toBe(`${orphan}\n\n${blockB}`);

    // Valid block BEFORE an orphan start marker updates cleanly without losing trailing text
    const blockThenOrphan = `${blockA}\n\n${IMCODES_COLLAB_TOPOLOGY_START}\nTrailing user rule`;
    const updatedBeforeOrphan = upsertCollabTopologyBlock(blockThenOrphan, topoB);
    expect(updatedBeforeOrphan.changed).toBe(true);
    expect(updatedBeforeOrphan.content).toBe(`${blockB}\n\n${IMCODES_COLLAB_TOPOLOGY_START}\nTrailing user rule`);
  });
});
