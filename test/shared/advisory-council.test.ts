import { describe, expect, it } from 'vitest';
import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_API_PATH,
  ADVISORY_COUNCIL_AUTO_TEMPLATE,
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_MAX_TIMEOUT_SEC,
  ADVISORY_COUNCIL_MIN_TIMEOUT_SEC,
  ADVISORY_COUNCIL_OUTCOME,
  ADVISORY_COUNCIL_REVIEW_KIND,
  ADVISORY_COUNCIL_TEMPLATES,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
  buildAdvisorRoleIdentity,
  computeCouncilVoteOutcome,
  getAdvisorMetadataFromSession,
  getAdvisoryCouncilConfigFromSession,
  getAdvisoryCouncilTemplateById,
  isAdvisoryAdvisorSubSession,
  normalizeAdvisorMetadata,
  normalizeAdvisoryCouncilConfig,
  normalizeAskQuestionAdvisoryCouncilSummary,
  patchTransportConfigAdvisor,
  patchTransportConfigAdvisoryCouncil,
  resolveAdvisoryCouncilDefaultVisibility,
  resolveAdvisoryCouncilTimeoutSec,
  resolveDefaultOrgUnitCouncilTemplateId,
  selectHeterogeneousAdvisorModels,
  validateAdvisoryCouncilSlotsInput,
} from '../../shared/advisory-council.js';
import {
  normalizeAskQuestionAdvisoryCouncilSummary as reexportedNormalize,
  parseMcpAskUserInput,
  resolveAskQuestionToolCall,
  getDefaultAskQuestionSelections,
} from '../../shared/ask-question-normalize.js';
import {
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_VISIBILITY,
  computeQuickCollabVoteTally,
  formatQuickCollabVotePrompt,
  formatQuickCollabVoteSummary,
  normalizeQuickCollabVoteReviewKind,
  validateQuickCollabVoteCreateInput,
  type QuickCollabVoteRecord,
} from '../../shared/quick-collab-votes.js';
import { isSubSessionPinned } from '../../shared/subsession-pin.js';

describe('shared/advisory-council', () => {
  it('defines 6 built-in templates spanning sizes 1, 2, 3, and 5 within max 5 advisors', () => {
    expect(ADVISORY_COUNCIL_API_PATH).toBe('/api/advisory-council');
    expect(ADVISORY_COUNCIL_MAX_ADVISORS).toBe(5);
    expect(ADVISORY_COUNCIL_TEMPLATES).toHaveLength(6);
    const sizes = ADVISORY_COUNCIL_TEMPLATES.map((t) => t.roles.length);
    expect(sizes).toEqual([1, 2, 3, 3, 3, 5]);
    for (const tpl of ADVISORY_COUNCIL_TEMPLATES) {
      expect(getAdvisoryCouncilTemplateById(tpl.id)).toBe(tpl);
      expect(tpl.roles.length).toBeLessThanOrEqual(ADVISORY_COUNCIL_MAX_ADVISORS);
      const ids = new Set(tpl.roles.map((r) => r.slotId));
      expect(ids.size).toBe(tpl.roles.length);
    }
    expect(getAdvisoryCouncilTemplateById('missing')).toBeUndefined();
    expect(ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE).toBe('apply_template');
  });

  it('validates 0-5 advisor slots and rejects 6 or duplicate slotIds', () => {
    expect(validateAdvisoryCouncilSlotsInput([])).toEqual({ ok: true, slots: [] });
    expect(
      validateAdvisoryCouncilSlotsInput([{ slotId: 'a1', roleKey: 'risk', roleLabel: 'Risk Advisor' }]).ok,
    ).toBe(true);
    const five = Array.from({ length: 5 }, (_, i) => ({
      slotId: `slot_${i + 1}`,
      roleKey: `role_${i + 1}`,
      roleLabel: `Advisor ${i + 1}`,
    }));
    expect(validateAdvisoryCouncilSlotsInput(five).ok).toBe(true);

    const six = [...five, { slotId: 'slot_6', roleKey: 'role_6', roleLabel: 'Advisor 6' }];
    const sixRes = validateAdvisoryCouncilSlotsInput(six);
    expect(sixRes.ok).toBe(false);
    if (!sixRes.ok) expect(sixRes.message).toMatch(/at most 5/i);

    const dup = [
      { slotId: 'same', roleKey: 'a', roleLabel: 'A' },
      { slotId: 'same', roleKey: 'b', roleLabel: 'B' },
    ];
    const dupRes = validateAdvisoryCouncilSlotsInput(dup);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.message).toMatch(/Duplicate/i);

    const badSlotId = validateAdvisoryCouncilSlotsInput([
      { slotId: 'bad slot!', roleKey: 'a', roleLabel: 'A' },
    ]);
    expect(badSlotId.ok).toBe(false);
  });

  it('resolves council timeout bounds (20..300s, default 75s) and defaultVisibility (blind|public)', () => {
    expect(resolveAdvisoryCouncilTimeoutSec(undefined)).toEqual({
      ok: true,
      timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    });
    expect(resolveAdvisoryCouncilTimeoutSec(null)).toEqual({
      ok: true,
      timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    });
    expect(resolveAdvisoryCouncilTimeoutSec(ADVISORY_COUNCIL_MIN_TIMEOUT_SEC)).toEqual({
      ok: true,
      timeoutSec: 20,
    });
    expect(resolveAdvisoryCouncilTimeoutSec(ADVISORY_COUNCIL_MAX_TIMEOUT_SEC)).toEqual({
      ok: true,
      timeoutSec: 300,
    });
    expect(resolveAdvisoryCouncilTimeoutSec(19).ok).toBe(false);
    expect(resolveAdvisoryCouncilTimeoutSec(301).ok).toBe(false);
    expect(resolveAdvisoryCouncilTimeoutSec(45.5).ok).toBe(false);
    expect(resolveAdvisoryCouncilTimeoutSec('75').ok).toBe(false);

    expect(resolveAdvisoryCouncilDefaultVisibility(undefined)).toEqual({
      ok: true,
      defaultVisibility: ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
    });
    expect(resolveAdvisoryCouncilDefaultVisibility(ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC)).toEqual({
      ok: true,
      defaultVisibility: 'public',
    });
    expect(resolveAdvisoryCouncilDefaultVisibility('loud').ok).toBe(false);
    expect(resolveAdvisoryCouncilDefaultVisibility(123).ok).toBe(false);
  });

  it('identifies advisor sub-sessions only when both pinned and advisor metadata are present', () => {
    const tc = patchTransportConfigAdvisor(
      { custom: 1 },
      {
        slotId: 'slot_1',
        roleKey: 'architect',
        roleLabel: 'Architecture Advisor',
        templateId: 'general_3',
        stance: 'Guard boundaries',
        parentBrainSession: 'deck_app_brain',
      },
    );
    expect(isSubSessionPinned({ transportConfig: tc })).toBe(true);
    expect(isAdvisoryAdvisorSubSession({ transportConfig: tc })).toBe(true);
    expect(isAdvisoryAdvisorSubSession({ transport_config: JSON.stringify(tc) })).toBe(true);
    expect(getAdvisorMetadataFromSession({ transportConfig: tc })?.roleKey).toBe('architect');

    // Pinned ordinary sub-session without advisor metadata is NOT an advisor.
    expect(isAdvisoryAdvisorSubSession({ transportConfig: { pinned: true } })).toBe(false);
    // Unpinned session with advisor metadata is NOT an advisor.
    const unpinned = patchTransportConfigAdvisor({}, { slotId: 's1', roleKey: 'r', roleLabel: 'R' }, { pin: false });
    expect(isAdvisoryAdvisorSubSession({ transportConfig: unpinned })).toBe(false);

    // Clearing advisor metadata without pin:false keeps pin intact.
    const cleared = patchTransportConfigAdvisor(tc, null);
    expect(cleared).toEqual({ custom: 1, pinned: true });
    expect(normalizeAdvisorMetadata({ roleKey: 'only_role' })).toBeNull();
  });

  it('patches and normalizes Advisory Council config on Brain transportConfig', () => {
    const config = normalizeAdvisoryCouncilConfig({
      templateId: 'ops_infra_2',
      slots: [
        { slotId: 'slot_1', roleKey: 'reliability_ops', roleLabel: 'Reliability Advisor' },
        { slotId: 'slot_2', roleKey: 'security_boundary', roleLabel: 'Security Advisor' },
      ],
      defaultVisibility: 'public',
      timeoutSec: 180,
      updatedAt: 12345.9,
    });
    expect(config?.updatedAt).toBe(12345);
    expect(config?.defaultVisibility).toBe('public');
    expect(config?.timeoutSec).toBe(180);
    const tc = patchTransportConfigAdvisoryCouncil({ mode: 'native' }, config);
    expect(getAdvisoryCouncilConfigFromSession({ transportConfig: tc })).toEqual(config);
    expect(getAdvisoryCouncilConfigFromSession({ transport_config: JSON.stringify(tc) })).toEqual(config);
    expect(patchTransportConfigAdvisoryCouncil(tc, null)).toEqual({ mode: 'native' });
    expect(normalizeAdvisoryCouncilConfig({ slots: Array.from({ length: 6 }, (_, i) => ({ slotId: `s${i}`, roleKey: 'r', roleLabel: 'R' })) })).toBeNull();
    // Invalid or omitted optional advanced fields are omitted (never fabricated as persisted).
    const legacyOrInvalid = normalizeAdvisoryCouncilConfig({
      templateId: null,
      slots: [],
      defaultVisibility: 'invalid',
      timeoutSec: 999,
      updatedAt: 1,
    });
    expect(legacyOrInvalid).toEqual({ templateId: null, slots: [], updatedAt: 1 });
  });

  it('selects heterogeneous cross-vendor models first and falls back gracefully', () => {
    const available = [
      { agentType: 'claude-code', providerFamily: 'anthropic', model: 'sonnet' },
      { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-5' },
      { agentType: 'agy-sdk', providerFamily: 'google', model: 'gemini-pro' },
      { agentType: 'deepseek-harness', providerFamily: 'deepseek', model: 'deepseek-r1' },
    ];
    const picked3 = selectHeterogeneousAdvisorModels(3, available, {
      agentType: 'claude-code',
      providerFamily: 'anthropic',
      model: 'opus',
    });
    expect(picked3.map((p) => p.providerFamily)).toEqual(['openai', 'google', 'deepseek']);

    const picked5 = selectHeterogeneousAdvisorModels(5, available, {
      agentType: 'claude-code',
      providerFamily: 'anthropic',
      model: 'opus',
    });
    expect(picked5).toHaveLength(5);
    expect(picked5.slice(0, 3).map((p) => p.providerFamily)).toEqual(['openai', 'google', 'deepseek']);
    expect(picked5[3]?.providerFamily).toBe('anthropic');

    // Empty catalog falls back to Brain's own model.
    const fallback = selectHeterogeneousAdvisorModels(2, [], {
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      model: 'gpt-5',
    });
    expect(fallback).toEqual([
      { agentType: 'codex-sdk', model: 'gpt-5', providerFamily: 'openai' },
      { agentType: 'codex-sdk', model: 'gpt-5', providerFamily: 'openai' },
    ]);

    // Single-account multi-model: strictly prefer distinct models from Brain before reusing Brain's model.
    const singleAccountMultiModel = [
      { agentType: 'agy-sdk', providerFamily: 'google', model: 'gemini-pro' },
      { agentType: 'agy-sdk', providerFamily: 'google', model: 'claude-sonnet' },
      { agentType: 'agy-sdk', providerFamily: 'google', model: 'gemini-flash' },
    ];
    const pickedSingle2 = selectHeterogeneousAdvisorModels(2, singleAccountMultiModel, {
      agentType: 'agy-sdk',
      providerFamily: 'google',
      model: 'gemini-pro',
    });
    expect(pickedSingle2.map((p) => p.model)).toEqual(['claude-sonnet', 'gemini-flash']);

    const pickedSingle3 = selectHeterogeneousAdvisorModels(3, singleAccountMultiModel, {
      agentType: 'agy-sdk',
      providerFamily: 'google',
      model: 'gemini-pro',
    });
    expect(pickedSingle3.map((p) => p.model)).toEqual(['claude-sonnet', 'gemini-flash', 'gemini-pro']);

    // Case-insensitive model match still deprioritizes Brain's exact model.
    const pickedCase = selectHeterogeneousAdvisorModels(2, singleAccountMultiModel, {
      agentType: 'agy-sdk',
      providerFamily: 'google',
      model: 'GEMINI-PRO',
    });
    expect(pickedCase.map((p) => p.model)).toEqual(['claude-sonnet', 'gemini-flash']);

    // Single-account single-model: fills all requested slots cleanly with the sole available model.
    const singleAccountSingleModel = [
      { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-5' },
    ];
    const pickedSole = selectHeterogeneousAdvisorModels(3, singleAccountSingleModel, {
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      model: 'gpt-5',
    });
    expect(pickedSole).toEqual([
      { agentType: 'codex-sdk', model: 'gpt-5', providerFamily: 'openai' },
      { agentType: 'codex-sdk', model: 'gpt-5', providerFamily: 'openai' },
      { agentType: 'codex-sdk', model: 'gpt-5', providerFamily: 'openai' },
    ]);
  });

  it('builds non-read-only role identity and classifies council outcomes deterministically', () => {
    const identity = buildAdvisorRoleIdentity({
      roleLabel: 'Risk Advisor',
      roleKey: 'risk_auditor',
      stance: 'Stress-test failures',
      roleGuidance: 'Check races and recovery',
      parentBrainSession: 'deck_proj_brain',
      templateId: 'general_3',
    });
    expect(identity).toContain('Advisory Council Member: Risk Advisor (risk_auditor)');
    expect(identity).toContain('not read-only sandboxed');
    expect(identity).toContain('quick_collab_vote');

    expect(computeCouncilVoteOutcome({ totalVotes: 3, eligibleCount: 3, winnerIndex: 0, isTie: false, closedByTimeout: false }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.APPROVED);
    expect(computeCouncilVoteOutcome({ totalVotes: 3, eligibleCount: 3, winnerIndex: 1, isTie: false, closedByTimeout: false }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED);
    expect(computeCouncilVoteOutcome({ totalVotes: 2, eligibleCount: 2, winnerIndex: null, isTie: true, closedByTimeout: false }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.ESCALATED);
    expect(computeCouncilVoteOutcome({ totalVotes: 0, eligibleCount: 3, winnerIndex: null, isTie: false, closedByTimeout: false }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.ESCALATED);
    expect(computeCouncilVoteOutcome({ totalVotes: 0, eligibleCount: 3, winnerIndex: null, isTie: false, closedByTimeout: true }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED);
    expect(computeCouncilVoteOutcome({ totalVotes: 2, eligibleCount: 3, winnerIndex: null, isTie: true, closedByTimeout: true }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED);
    expect(computeCouncilVoteOutcome({ totalVotes: 1, eligibleCount: 3, winnerIndex: 0, isTie: false, closedByTimeout: true }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.APPROVED);
    expect(computeCouncilVoteOutcome({ totalVotes: 1, eligibleCount: 3, winnerIndex: 2, isTie: false, closedByTimeout: true }))
      .toBe(ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED);
  });

  it('normalizes ask_question Advisory Council summary via both shared modules', () => {
    expect(reexportedNormalize).toBe(normalizeAskQuestionAdvisoryCouncilSummary);
    const parsed = normalizeAskQuestionAdvisoryCouncilSummary({
      voteId: 'qcv_9',
      reviewKind: 'council',
      outcome: 'self_corrected',
      summary: 'Advisors preferred option 1 due to rollback risk.',
      totalVotes: 2,
      eligibleCount: 3,
      abstentionCount: 1,
      stances: [
        { alias: 'Risk', optionIndex: 1, stance: 'Check rollback' },
        { alias: 'Arch', optionIndex: 1 },
      ],
    });
    expect(parsed).toEqual({
      voteId: 'qcv_9',
      reviewKind: ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL,
      outcome: ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED,
      summary: 'Advisors preferred option 1 due to rollback risk.',
      totalVotes: 2,
      eligibleCount: 3,
      abstentionCount: 1,
      stances: [
        { alias: 'Risk', optionIndex: 1, stance: 'Check rollback' },
        { alias: 'Arch', optionIndex: 1 },
      ],
    });
    expect(normalizeAskQuestionAdvisoryCouncilSummary({ outcome: 'invalid', summary: 'x' })).toBeUndefined();
    expect(normalizeAskQuestionAdvisoryCouncilSummary({ outcome: 'approved', summary: '' })).toBeUndefined();

    // Wired through real parseMcpAskUserInput + resolveAskQuestionToolCall paths (P0-7).
    const questions = [
      {
        question: 'Proceed with migration 185?',
        options: [
          { label: '(Recommended) Proceed', recommended: true },
          { label: 'Hold' },
        ],
      },
    ];
    const withoutSummary = parseMcpAskUserInput({ questions });
    expect(withoutSummary.ok).toBe(true);
    if (withoutSummary.ok) {
      expect(withoutSummary.advisoryCouncil).toBeUndefined();
      expect([...getDefaultAskQuestionSelections(withoutSummary.questions)[0]!]).toEqual([0]);
    }

    const withSummary = parseMcpAskUserInput({
      questions,
      advisoryCouncil: parsed,
    });
    expect(withSummary.ok).toBe(true);
    if (withSummary.ok) {
      expect(withSummary.advisoryCouncil).toEqual(parsed);
      expect([...getDefaultAskQuestionSelections(withSummary.questions)[0]!]).toEqual([0]);
    }

    expect(parseMcpAskUserInput({ questions, advisoryCouncil: { outcome: 'bad' } }).ok).toBe(false);

    const resolvedDirect = resolveAskQuestionToolCall('ask_user', { questions, advisoryCouncil: parsed });
    expect(resolvedDirect?.advisoryCouncil).toEqual(parsed);
    const resolvedWrapped = resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions, advisoryCouncil: parsed },
    });
    expect(resolvedWrapped?.advisoryCouncil).toEqual(parsed);
    const resolvedNative = resolveAskQuestionToolCall('AskUserQuestion', { questions, advisoryCouncil: parsed });
    expect(resolvedNative?.advisoryCouncil).toEqual(parsed);

    // general votes must reject timeoutSec (P0-6).
    expect(validateQuickCollabVoteCreateInput({ question: 'General?', options: ['A', 'B'], timeoutSec: 60 }).ok).toBe(false);
    expect(validateQuickCollabVoteCreateInput({ question: 'General?', options: ['A', 'B'], reviewKind: 'general', timeoutSec: 60 }).ok).toBe(false);
  });

  it('keeps quick_collab_votes backward compatible for general votes and formats council prompts/summaries', () => {
    expect(normalizeQuickCollabVoteReviewKind(undefined)).toBe('general');
    expect(normalizeQuickCollabVoteReviewKind('unknown')).toBe('general');
    expect(normalizeQuickCollabVoteReviewKind('council')).toBe('council');

    const generalInput = validateQuickCollabVoteCreateInput({
      question: 'Ship today?',
      options: ['Yes', 'No'],
    });
    expect(generalInput.ok).toBe(true);
    if (generalInput.ok) {
      expect(generalInput.reviewKind).toBeUndefined();
      expect(generalInput.timeoutSec).toBeUndefined();
    }

    const councilInput = validateQuickCollabVoteCreateInput({
      question: 'Approve migration 185?',
      options: ['Approve', 'Revise'],
      reviewKind: 'council',
      decisionSummary: 'Add additive advisory columns',
      objectiveAnchor: 'migration uses no-transaction + concurrent index',
      timeoutSec: 90,
    });
    expect(councilInput.ok).toBe(true);
    if (councilInput.ok) {
      expect(councilInput.reviewKind).toBe('council');
      expect(councilInput.decisionSummary).toBe('Add additive advisory columns');
      expect(councilInput.objectiveAnchor).toBe('migration uses no-transaction + concurrent index');
      expect(councilInput.timeoutSec).toBe(90);
    }

    const badTimeout = validateQuickCollabVoteCreateInput({
      question: 'Approve?',
      options: ['Yes', 'No'],
      reviewKind: 'council',
      timeoutSec: 10,
    });
    expect(badTimeout.ok).toBe(false);

    const eligible = [
      { voterKey: 's1/a1', serverId: 's1', sessionKey: 'a1', alias: 'Risk' },
      { voterKey: 's1/a2', serverId: 's1', sessionKey: 'a2', alias: 'Arch' },
    ];
    const councilVote: QuickCollabVoteRecord = {
      id: 'qcv_council_1',
      threadId: null,
      hostServerId: 's1',
      hostSessionKey: 'deck_proj_brain',
      question: 'Approve migration 185?',
      options: ['Approve', 'Revise'],
      eligibleVoters: eligible,
      ballots: [{ voterKey: 's1/a1', alias: 'Risk', optionIndex: 0, reason: 'Additive DDL verified', isHuman: false, votedAt: 2000 }],
      status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
      visibility: QUICK_COLLAB_VOTE_VISIBILITY.BLIND,
      reviewKind: 'council',
      decisionSummary: 'Add additive advisory columns',
      objectiveAnchor: 'migration uses no-transaction + concurrent index',
      timeoutAt: 5000,
      councilOutcome: 'approved',
      winnerIndex: 0,
      version: 2,
      createdAt: 1000,
      closedAt: 5000,
      tally: {
        ...computeQuickCollabVoteTally(['Approve', 'Revise'], [{ voterKey: 's1/a1', alias: 'Risk', optionIndex: 0, reason: 'Additive DDL verified', isHuman: false, votedAt: 2000 }], eligible, 'closed'),
        abstentionCount: 1,
      },
    };
    const prompt = formatQuickCollabVotePrompt({
      voteId: councilVote.id,
      question: councilVote.question,
      options: councilVote.options,
      visibility: councilVote.visibility,
      reviewKind: councilVote.reviewKind,
      decisionSummary: councilVote.decisionSummary,
      objectiveAnchor: councilVote.objectiveAnchor,
      timeoutAt: councilVote.timeoutAt,
    });
    expect(prompt).toContain('ReviewKind: council');
    expect(prompt).toContain('DecisionSummary: Add additive advisory columns');
    expect(prompt).toContain('migration uses no-transaction + concurrent index');
    expect(prompt).toContain('DeadlineEpochMs: 5000');

    const generalPrompt = formatQuickCollabVotePrompt({
      voteId: councilVote.id,
      question: councilVote.question,
      options: councilVote.options,
      visibility: councilVote.visibility,
      reviewKind: 'general',
    });
    expect(generalPrompt).not.toContain('ReviewKind: council');

    const summary = formatQuickCollabVoteSummary(councilVote, { closedByTimeout: true });
    expect(summary).toContain('Timed Out');
    expect(summary).toContain('CouncilOutcome: approved');
    expect(summary).toContain('abstentions: 1');
  });

  it('resolves role-appropriate default org-unit council templates cleanly', () => {
    expect(ADVISORY_COUNCIL_AUTO_TEMPLATE).toBe('auto');
    expect(DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID).toBe('general_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'group', name: '运维总集团', identityContent: 'security ops' })).toBe('general_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: "Chairman's Office" })).toBe('general_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: '董事长办公室' })).toBe('general_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: 'Ops & Security', identityContent: 'supports engineering' })).toBe('ops_infra_2');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: '运维安全部', identityContent: '保障研发' })).toBe('ops_infra_2');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: 'Engineering & QA' })).toBe('engineering_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: '研发测试部' })).toBe('engineering_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: '外贸拓客部' })).toBe('product_growth_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: 'Product Growth & Media' })).toBe('product_growth_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: '综合事务部', identityContent: '负责日常行政协调' })).toBe('general_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'department', name: 'Special Unit', identityContent: 'Handles SRE and infrastructure monitoring' })).toBe('ops_infra_2');
    // Duty alias (ZH + EN) and preferredTemplateId / minRoles semantics.
    expect(resolveDefaultOrgUnitCouncilTemplateId({ name: 'Team A', duty: '负责安全运维与故障恢复' })).toBe('ops_infra_2');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ name: 'Team B', duty: 'Owns automated QA regression testing' })).toBe('engineering_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'group', preferredTemplateId: 'engineering_3', minRoles: 2 })).toBe('engineering_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'group', preferredTemplateId: 'nonexistent_tpl', minRoles: 2 })).toBe('general_3');
    expect(resolveDefaultOrgUnitCouncilTemplateId({ kind: 'group', preferredTemplateId: 'lightweight_1', minRoles: 2 })).toBe('general_3');
  });
});
