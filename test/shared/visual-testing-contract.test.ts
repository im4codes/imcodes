import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_SEVERITY_DEFINITIONS,
  buildAuditConvergenceContract,
  buildAuditConvergenceContractRef,
  buildAuditSeverityPolicyLines,
  AUDIT_CONVERGENCE_ROLES,
} from '../../shared/audit-convergence.js';
import { CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE } from '../../shared/cron-types.js';
import { ORG_SUBORDINATES_MAX_BYTES, type OrgUnitRecord, type OrgUnitTreeSnapshot } from '../../shared/org-units.js';
import {
  TASK_PAIR_BOUNDARY_AUDIT_RULE,
  TASK_PAIR_BRIEF_STRUCTURE_RULE,
  TASK_PAIR_NON_CODE_NO_AUDIT_RULE,
  TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE,
  TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY,
  TASK_PAIR_READY_SELF_CHECK_RULE,
  buildTaskPairMarkerContract,
} from '../../shared/task-pair.js';
import {
  REAL_DEVICE_TESTING_SYSTEM_GUIDANCE,
  VISUAL_REAL_USER_INSPECTION_GUIDANCE,
} from '../../shared/transport-runtime-prompts.js';
import { buildOrgSubordinatesSection } from '../../src/daemon/org-subordinates-prompt.js';

describe('visual real-user testing and P0 blocking contracts', () => {
  it('classifies visible UI/layout/rendering and visual deliverable defects as P0 and requires direct artifact inspection in audit_convergence_v1', () => {
    const p0 = AUDIT_SEVERITY_DEFINITIONS.P0;
    expect(p0).toMatch(/visible in-scope UI, layout, or rendering usability defect/i);
    expect(p0).toMatch(/clipped or truncated primary content/i);
    expect(p0).toMatch(/horizontal overflow/i);
    expect(p0).toMatch(/occluded or overlapping controls\/overlays/i);
    expect(p0).toMatch(/unreadable scale or contrast/i);
    expect(p0).toMatch(/broken framing/i);
    expect(p0).toMatch(/video freeze\/black frames/i);
    expect(p0).toMatch(/illegible cover\/subtitles/i);
    expect(p0).toMatch(/post-publish live visual state/i);
    expect(p0).toMatch(/missing independent visual artifact inspection/i);

    const raw = buildAuditConvergenceContract();
    const contract = JSON.parse(raw);
    const uiAndVisual: string = contract.evidence.uiAndVisual;
    expect(uiAndVisual).toMatch(/visually inspect rendered screenshots at affected target viewports/i);
    expect(uiAndVisual).toMatch(/narrow mobile widths/i);
    expect(uiAndVisual).toMatch(/video keyframe contact sheets/i);
    expect(uiAndVisual).toMatch(/freeze\/black-frame/i);
    expect(uiAndVisual).toMatch(/rendered image\/doc\/PPT\/PDF pages/i);
    expect(uiAndVisual).toMatch(/live post-publish re-open/i);
    expect(uiAndVisual).toMatch(/HTTP 200, zero console errors, DOM\/canvas presence, or passing unit tests never suffice/i);
    expect(uiAndVisual).toMatch(/never approve solely from producer JSON\/text summaries or exit 0/i);
    expect(uiAndVisual).toMatch(/blocking P0 defects/i);
    expect(uiAndVisual).toMatch(/never be downgraded to non-blocking visual observations/i);
    expect(uiAndVisual).toMatch(/non-UI.*exempt/i);
    expect(uiAndVisual).toMatch(/P4\/non-blocking/i);

    // Domain neutrality and ref-vs-body compactness invariants must hold.
    for (const forbidden of [/remote desktop/i, /firewall/i, /query user/i, /windows/i, /macos/i]) {
      expect(raw).not.toMatch(forbidden);
    }
    for (const role of Object.values(AUDIT_CONVERGENCE_ROLES)) {
      expect(buildAuditConvergenceContractRef(role).length).toBeLessThan(raw.length / 5);
    }

    const lines = buildAuditSeverityPolicyLines(['P0']).join('\n');
    expect(lines).toContain(`- P0: ${AUDIT_SEVERITY_DEFINITIONS.P0}`);
  });

  it('requires real-user visual inspection across brief structure, ready self-check, boundary audit, and non-exempt pairing rules', () => {
    const markerContract = buildTaskPairMarkerContract();
    expect(markerContract).toContain(TASK_PAIR_READY_SELF_CHECK_RULE);
    expect(markerContract).toContain(TASK_PAIR_BOUNDARY_AUDIT_RULE);
    expect(markerContract).toContain(TASK_PAIR_BRIEF_STRUCTURE_RULE);

    for (const rule of [TASK_PAIR_READY_SELF_CHECK_RULE, TASK_PAIR_BOUNDARY_AUDIT_RULE]) {
      expect(rule).toMatch(/visually inspect rendered screenshots at affected target viewports/i);
      expect(rule).toMatch(/narrow mobile widths/i);
      expect(rule).toMatch(/keyframe contact sheets/i);
      expect(rule).toMatch(/post-publish re-open/i);
      expect(rule).toMatch(/producer JSON\/text summaries or exit 0/i);
      expect(rule).toMatch(/HTTP 200, zero console errors/i);
      expect(rule).toMatch(/overflow/i);
      expect(rule).toMatch(/non-blocking visual observations/i);
      expect(rule).toMatch(/non-UI/i);
      expect(rule).toMatch(/P4/i);
    }
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toMatch(/block READY_FOR_AUDIT/i);
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toMatch(/missing visual inspection are P0/i);
    expect(TASK_PAIR_BRIEF_STRUCTURE_RULE).toMatch(/visual acceptance stages/i);
    expect(TASK_PAIR_BRIEF_STRUCTURE_RULE).toMatch(/flag any missing gate\/tool/i);

    for (const rule of [
      TASK_PAIR_NON_CODE_NO_AUDIT_RULE,
      TASK_PAIR_NON_CODE_NO_AUDIT_SHORT_RULE,
      TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY,
    ]) {
      expect(rule).toMatch(/user-facing visual deliverables/i);
      expect(rule).toMatch(/external visual publishing/i);
    }
    expect(buildTaskPairMarkerContract({ nonDeveloperMode: true }))
      .toContain(TASK_PAIR_NON_DEVELOPER_AUTOMATIC_PAIRING_POLICY);
  });

  it('encodes workflow design-time 3-stage visual gating and proactive missing-gate warnings in global & cron prompts', () => {
    expect(REAL_DEVICE_TESTING_SYSTEM_GUIDANCE).toContain(VISUAL_REAL_USER_INSPECTION_GUIDANCE);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/MUST open and visually inspect rendered screenshots/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/narrow mobile widths/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/HTTP 200, zero console errors, DOM\/canvas existence, or unit tests are NEVER sufficient/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/blocking P0 defects/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/NEVER waved through as non-blocking visual observations/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/non-UI.*exempt/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/P4\/non-blocking/i);

    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/WORKFLOW VISUAL ACCEPTANCE GATES/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/post-production visual sampling of final artifacts/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/independent visual gate with fail-closed abort\/alert/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/post-publish live visual verification/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/not text\/JSON summaries alone/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/proactively warn the user what is missing/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/never silently build an unverified generate-and-publish pipeline/i);

    expect(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE).toMatch(/Visual-output or external-publishing schedules/i);
    expect(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE).toMatch(/fail-closed gating/i);
    expect(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE).toMatch(/never ship on exit 0 alone/i);
    expect(CRON_SCRIPT_FIRST_SYSTEM_GUIDANCE).toMatch(/warn the user if visual gates\/tools are missing/i);
  });

  it('enforces visual proof and missing-gate alerts in org-subordinates prompt within the 2048-byte budget', () => {
    const unit = (overrides: Partial<OrgUnitRecord> & Pick<OrgUnitRecord, 'id' | 'name'>): OrgUnitRecord => ({
      userId: 'u_owner',
      parentId: null,
      kind: 'department',
      icon: null,
      sortOrder: 0,
      headServerId: null,
      headSessionKey: null,
      identityContent: '',
      identityHash: 'h_0',
      createdAt: 1000,
      updatedAt: 1000,
      ...overrides,
    });
    const snapshot: OrgUnitTreeSnapshot = {
      userId: 'u_owner',
      serverId: 'srv_1',
      version: 1,
      updatedAt: 1000,
      bindings: [],
      units: [
        unit({ id: 'u_hq', name: 'HQ', kind: 'group', headServerId: 'srv_1', headSessionKey: 'deck_hq_brain' }),
        ...Array.from({ length: 12 }, (_, idx) => unit({
          id: `u_dept_${idx}`,
          name: `Department ${idx}`,
          parentId: 'u_hq',
          sortOrder: idx,
          headServerId: 'srv_1',
          headSessionKey: `deck_dept_${idx}_brain`,
          identityContent: 'Handles production deliverables and operations cleanly.',
        })),
      ],
    };

    const section = buildOrgSubordinatesSection(snapshot, { serverId: 'srv_1', sessionName: 'deck_hq_brain' });
    expect(section).not.toBeNull();
    expect(Buffer.byteLength(section!.content, 'utf8')).toBeLessThanOrEqual(ORG_SUBORDINATES_MAX_BYTES);
    expect(section!.content).toMatch(/Visual gate:.*actual visual proof.*visual\/publishing/i);
    expect(section!.content).toMatch(/flag missing gates\/tools to the owner/i);
    expect(section!.content).not.toMatch(/\b(online|offline|busy|running|idle|version)\b/i);
  });

  it('includes visual acceptance & missing-gate cues across all 7 locales for the 9 OPC 2.0 blueprint nodes', () => {
    const localesDir = path.resolve(__dirname, '../../web/src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;
    const nodes: ReadonlyArray<[string, string]> = [
      ['contentMedia', 'hq'],
      ['contentMedia', 'productionDistribution'],
      ['ecommerceStore', 'hq'],
      ['ecommerceStore', 'merchandisingVisuals'],
      ['consultingAgency', 'deliveryKnowledge'],
      ['indieSaas', 'productRdQa'],
      ['indieSaas', 'growthSupport'],
      ['generalOwner', 'hq'],
      ['generalOwner', 'toolsAutomation'],
    ];
    const visualCueByLocale: Record<(typeof locales)[number], RegExp> = {
      en: /visual/i,
      'zh-CN': /视觉/,
      'zh-TW': /視覺/,
      es: /visual/i,
      ru: /визуальн/i,
      ja: /視覚/,
      ko: /시각/,
    };
    const warnCueByLocale: Record<(typeof locales)[number], RegExp> = {
      en: /missing|flag|warn|escalate/i,
      'zh-CN': /缺失|缺少|提醒|上报/,
      'zh-TW': /缺失|缺少|提醒|上報/,
      es: /faltan|falta|avisa|advierte|alerta/i,
      ru: /недостающ|отсутств|нехват|предупрежд|сообща|отмеча/i,
      ja: /不足|警告|共有/,
      ko: /누락|알립|보고|경고/,
    };

    for (const locale of locales) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        orgUnits?: { blueprints?: Record<string, { nodes?: Record<string, { identity?: string }> }> };
      };
      for (const [bp, nd] of nodes) {
        const text = json.orgUnits?.blueprints?.[bp]?.nodes?.[nd]?.identity ?? '';
        expect(text.trim().length, `${locale}:${bp}.${nd} non-empty`).toBeGreaterThan(0);
        expect(text, `${locale}:${bp}.${nd} visual cue`).toMatch(visualCueByLocale[locale]);
        expect(text, `${locale}:${bp}.${nd} missing-gate cue`).toMatch(warnCueByLocale[locale]);
      }
    }
  });
});
