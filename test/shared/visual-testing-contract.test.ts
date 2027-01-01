import { describe, expect, it } from 'vitest';
import {
  AUDIT_SEVERITY_DEFINITIONS,
  buildAuditConvergenceContract,
  buildAuditConvergenceContractRef,
  buildAuditSeverityPolicyLines,
  AUDIT_CONVERGENCE_ROLES,
} from '../../shared/audit-convergence.js';
import {
  TASK_PAIR_BOUNDARY_AUDIT_RULE,
  TASK_PAIR_READY_SELF_CHECK_RULE,
  buildTaskPairMarkerContract,
} from '../../shared/task-pair.js';
import {
  REAL_DEVICE_TESTING_SYSTEM_GUIDANCE,
  VISUAL_REAL_USER_INSPECTION_GUIDANCE,
} from '../../shared/transport-runtime-prompts.js';

describe('visual real-user testing and P0 blocking contracts', () => {
  it('classifies visible UI/layout/rendering defects as P0 and requires real-user screenshot inspection in audit_convergence_v1', () => {
    const p0 = AUDIT_SEVERITY_DEFINITIONS.P0;
    expect(p0).toMatch(/visible in-scope UI, layout, or rendering usability defect/i);
    expect(p0).toMatch(/clipped or truncated primary content/i);
    expect(p0).toMatch(/horizontal overflow/i);
    expect(p0).toMatch(/occluded or overlapping controls\/overlays/i);
    expect(p0).toMatch(/unreadable scale or contrast/i);
    expect(p0).toMatch(/broken framing/i);

    const raw = buildAuditConvergenceContract();
    const contract = JSON.parse(raw);
    const uiAndVisual: string = contract.evidence.uiAndVisual;
    expect(uiAndVisual).toMatch(/visually inspect rendered screenshots at affected target viewports/i);
    expect(uiAndVisual).toMatch(/narrow mobile widths/i);
    expect(uiAndVisual).toMatch(/HTTP 200, zero console errors, DOM\/canvas presence, or passing unit tests never suffice/i);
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

  it('requires real-user visual inspection in both TASK_PAIR_READY_SELF_CHECK_RULE and TASK_PAIR_BOUNDARY_AUDIT_RULE', () => {
    const markerContract = buildTaskPairMarkerContract();
    expect(markerContract).toContain(TASK_PAIR_READY_SELF_CHECK_RULE);
    expect(markerContract).toContain(TASK_PAIR_BOUNDARY_AUDIT_RULE);

    for (const rule of [TASK_PAIR_READY_SELF_CHECK_RULE, TASK_PAIR_BOUNDARY_AUDIT_RULE]) {
      expect(rule).toMatch(/visually inspect rendered screenshots at affected target viewports/i);
      expect(rule).toMatch(/narrow mobile widths/i);
      expect(rule).toMatch(/HTTP 200, zero console errors/i);
      expect(rule).toMatch(/overflow/i);
      expect(rule).toMatch(/non-blocking visual observations/i);
      expect(rule).toMatch(/non-UI/i);
      expect(rule).toMatch(/P4/i);
    }
    expect(TASK_PAIR_READY_SELF_CHECK_RULE).toMatch(/block READY_FOR_AUDIT/i);
    expect(TASK_PAIR_BOUNDARY_AUDIT_RULE).toMatch(/missing visual inspection are P0/i);
  });

  it('exports VISUAL_REAL_USER_INSPECTION_GUIDANCE and embeds it in REAL_DEVICE_TESTING_SYSTEM_GUIDANCE', () => {
    expect(REAL_DEVICE_TESTING_SYSTEM_GUIDANCE).toContain(VISUAL_REAL_USER_INSPECTION_GUIDANCE);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/MUST open and visually inspect rendered screenshots/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/narrow mobile widths/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/HTTP 200, zero console errors, DOM\/canvas existence, or unit tests are NEVER sufficient/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/blocking P0 defects/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/NEVER waved through as non-blocking visual observations/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/non-UI.*exempt/i);
    expect(VISUAL_REAL_USER_INSPECTION_GUIDANCE).toMatch(/P4\/non-blocking/i);
  });
});
