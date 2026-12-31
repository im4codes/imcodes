import { describe, expect, it } from 'vitest';
import {
  QUICK_COLLAB_COUNCIL_SERVER_ID,
  QUICK_COLLAB_COUNCIL_SESSION_KEY,
  QUICK_COLLAB_COUNCIL_TOKEN,
  QUICK_COLLAB_TARGET_KINDS,
  buildQuickCollabAllComposerReference,
  buildQuickCollabComposerReference,
  buildQuickCollabCouncilComposerReference,
  buildQuickCollabInboundText,
  buildReferencedQuickCollabAgentsPreamble,
  isQuickCollabCouncilMarker,
  isQuickCollabCouncilToken,
  parseLeadingQuickCollabMentions,
  parseQuickCollabInboundMessage,
  parseQuickCollabWakeupMentions,
  type QuickCollabMentionMember,
  type QuickCollabRosterMember,
} from '../../shared/quick-collab-agents.js';

const collabMembers: QuickCollabMentionMember[] = [
  { serverId: 'srv-ext', sessionKey: 'deck_other_brain', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, effectiveAlias: 'ext-brain' },
  { serverId: 'srv-peer', sessionKey: 'deck_cd_brain', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, effectiveAlias: 'mini' },
];

const councilMembers: QuickCollabMentionMember[] = [
  { serverId: 'srv-host', sessionKey: 'deck_sub_adv1', kind: QUICK_COLLAB_TARGET_KINDS.SUB, effectiveAlias: '风控架构参谋' },
  { serverId: 'srv-host', sessionKey: 'deck_sub_adv2', kind: QUICK_COLLAB_TARGET_KINDS.SUB, effectiveAlias: '务实产品参谋' },
];

describe('shared/quick-collab council broadcast isolation', () => {
  it('recognizes @council tokens, localized aliases, and synthetic markers', () => {
    expect(QUICK_COLLAB_COUNCIL_TOKEN).toBe('@council');
    expect(isQuickCollabCouncilToken('council')).toBe(true);
    expect(isQuickCollabCouncilToken('参谋团')).toBe(true);
    expect(isQuickCollabCouncilToken('參謀團')).toBe(true);
    expect(isQuickCollabCouncilToken('all')).toBe(false);
    expect(isQuickCollabCouncilMarker(QUICK_COLLAB_COUNCIL_SERVER_ID, QUICK_COLLAB_COUNCIL_SESSION_KEY)).toBe(true);
    expect(isQuickCollabCouncilMarker('all', 'all')).toBe(false);
  });

  it('expands @all ONLY to quick-collab members and @council ONLY to advisors', () => {
    const allRes = parseLeadingQuickCollabMentions('@all status check', collabMembers, councilMembers);
    expect(allRes.isAll).toBe(true);
    expect(allRes.isCouncil).toBeUndefined();
    expect(allRes.targets.map((t) => t.sessionKey)).toEqual(['deck_other_brain', 'deck_cd_brain']);

    const councilRes = parseLeadingQuickCollabMentions('@参谋团 评审方案', collabMembers, councilMembers);
    expect(councilRes.isCouncil).toBe(true);
    expect(councilRes.isAll).toBeUndefined();
    expect(councilRes.targets.map((t) => t.sessionKey)).toEqual(['deck_sub_adv1', 'deck_sub_adv2']);
    expect(councilRes.body).toBe('评审方案');

    const councilMarker = buildQuickCollabCouncilComposerReference('参谋团');
    const markerRes = parseLeadingQuickCollabMentions(`${councilMarker} 请给风险评估`, collabMembers, councilMembers);
    expect(markerRes.isCouncil).toBe(true);
    expect(markerRes.isAll).toBeUndefined();
    expect(markerRes.targets.map((t) => t.sessionKey)).toEqual(['deck_sub_adv1', 'deck_sub_adv2']);
  });

  it('flags combined @all and @council so caller/server can reject ambiguity', () => {
    const both = parseLeadingQuickCollabMentions(
      `${buildQuickCollabAllComposerReference('all')} ${buildQuickCollabCouncilComposerReference('council')} hi`,
      collabMembers,
      councilMembers,
    );
    expect(both.isAll).toBe(true);
    expect(both.isCouncil).toBe(true);
  });

  it('never falls back across domains when one collection is empty or shares an alias name', () => {
    const noExt = parseLeadingQuickCollabMentions('@all ping', [], councilMembers);
    expect(noExt.targets).toEqual([]);
    expect(noExt.isAll).toBe(true);
    expect(noExt.isCouncil).toBeUndefined();
    expect(noExt.body).toBe('ping');

    const noCouncil = parseLeadingQuickCollabMentions('@council ping', collabMembers, []);
    expect(noCouncil.targets).toEqual([]);
    expect(noCouncil.isCouncil).toBe(true);
    expect(noCouncil.isAll).toBeUndefined();
    expect(noCouncil.body).toBe('ping');

    // Counterexample: external member literally aliased `council` must NOT be hit by plain `@council` when council is empty.
    const sameNamedExt: QuickCollabMentionMember[] = [
      { serverId: 'srv-ext', sessionKey: 'deck_ext_council', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, effectiveAlias: 'council' },
    ];
    const plainCouncilWithSameNamedExt = parseLeadingQuickCollabMentions('@council hello', sameNamedExt, []);
    expect(plainCouncilWithSameNamedExt.isCouncil).toBe(true);
    expect(plainCouncilWithSameNamedExt.targets).toEqual([]);
    expect(plainCouncilWithSameNamedExt.body).toBe('hello');

    // Explicit capsule targeting that personal member still resolves cleanly.
    const explicitPersonal = parseLeadingQuickCollabMentions(
      `${buildQuickCollabComposerReference('srv-ext', 'deck_ext_council', 'council')} hello`,
      sameNamedExt,
      [],
    );
    expect(explicitPersonal.isCouncil).toBeUndefined();
    expect(explicitPersonal.targets.map((t) => t.sessionKey)).toEqual(['deck_ext_council']);

    // Reverse counterexample: advisor literally aliased `all` must NOT be hit by plain `@all` when quick-collab roster is empty.
    const sameNamedAdvisor: QuickCollabMentionMember[] = [
      { serverId: 'srv-host', sessionKey: 'deck_sub_adv_all', kind: QUICK_COLLAB_TARGET_KINDS.SUB, effectiveAlias: 'all' },
    ];
    const plainAllWithSameNamedAdvisor = parseLeadingQuickCollabMentions('@all hello', [], sameNamedAdvisor);
    expect(plainAllWithSameNamedAdvisor.isAll).toBe(true);
    expect(plainAllWithSameNamedAdvisor.targets).toEqual([]);
    expect(plainAllWithSameNamedAdvisor.body).toBe('hello');

    // Direct single advisor mention still works even with empty external collab list.
    const single = parseLeadingQuickCollabMentions('@风控架构参谋 看下这个边界', [], councilMembers);
    expect(single.isCouncil).toBeUndefined();
    expect(single.targets.map((t) => t.sessionKey)).toEqual(['deck_sub_adv1']);
  });

  it('never expands @all or @council inside peer replies or referenced-agent preambles', () => {
    const roster: QuickCollabRosterMember[] = [
      { serverId: 'srv-host', sessionKey: 'deck_app_brain', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, alias: 'host', isHost: true },
      { serverId: 'srv-host', sessionKey: 'deck_sub_adv1', kind: QUICK_COLLAB_TARGET_KINDS.SUB, alias: 'council' },
      { serverId: 'srv-ext', sessionKey: 'deck_other_brain', kind: QUICK_COLLAB_TARGET_KINDS.MAIN, alias: 'ext' },
    ];
    const wakeup = parseQuickCollabWakeupMentions(
      `Done. cc @all @council @参谋团 ${buildQuickCollabCouncilComposerReference('参谋团')} ${buildQuickCollabAllComposerReference('all')}`,
      roster,
      new Set(['srv-ext\0deck_other_brain']),
    );
    expect(wakeup).toEqual([]);

    const preamble = buildReferencedQuickCollabAgentsPreamble(
      `note ${buildQuickCollabCouncilComposerReference('参谋团')} and ${buildQuickCollabComposerReference('srv-ext', 'deck_other_brain', 'ext')}`,
      [{ alias: 'ext', serverId: 'srv-ext', sessionKey: 'deck_other_brain', kind: QUICK_COLLAB_TARGET_KINDS.MAIN }],
      'srv-host',
    );
    expect(preamble).toContain('deck_other_brain');
    expect(preamble).not.toContain('council/council');
  });

  it('round-trips broadcast=@council inside slim inbound envelopes', () => {
    const text = buildQuickCollabInboundText({
      messageId: 'qcm_1',
      correlationId: 'qcc_council_1',
      threadId: 'qct_1',
      isCouncil: true,
      originServerId: 'srv-host',
      originServerName: 'host',
      originSessionKey: 'deck_app_brain',
      originAlias: 'app',
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_sub_adv1',
      targetKind: QUICK_COLLAB_TARGET_KINDS.SUB,
      targetAlias: '风控架构参谋',
      body: 'Audit this plan',
      hopCount: 1,
      expiresAt: 999999,
      createdAt: 1000,
    });
    expect(text).toContain('broadcast=@council');
    const parsed = parseQuickCollabInboundMessage(text);
    expect(parsed?.isCouncil).toBe(true);
    expect(parsed?.isAll).toBeUndefined();
    expect(parsed?.body).toBe('Audit this plan');
  });
});
