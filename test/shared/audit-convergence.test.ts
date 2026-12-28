import { describe, expect, it } from 'vitest';
import {
  AUDIT_ANTI_ROT_POLICY,
  AUDIT_BLOCKING_SEVERITIES,
  AUDIT_NON_FINDING_POLICY,
  AUDIT_DEFAULT_BLOCKING_SEVERITIES,
  AUDIT_CONVERGENCE_CONTRACT_ID,
  AUDIT_SEVERITY_DEFINITIONS,
  AUDIT_SEVERITY_LEVELS,
  AUDIT_CONVERGENCE_ROLES,
  buildAuditConvergenceContract,
  buildAuditConvergenceContractRef,
  buildAuditSeverityPolicyLines,
  formatAuditBlockingSeverities,
  normalizeAuditBlockingSeverities,
} from '../../shared/audit-convergence.js';

// Field evidence behind this contract: a supervised feature spent 14 audit
// rounds and 4 failed deployments. Most REWORKs were a point fix introducing a
// sibling defect of the same invariant, severities were undefined, P3/P4 items
// earned their own rounds, slices were audited one by one, and two PASSes missed
// what production then hit. PASS/REWORK stays the only control; this contract
// decides what earns each verdict.
describe('audit convergence contract', () => {
  it('defines exactly P0-P4 and blocks only P0 by default', () => {
    expect(AUDIT_SEVERITY_LEVELS).toEqual(['P0', 'P1', 'P2', 'P3', 'P4']);
    expect(AUDIT_DEFAULT_BLOCKING_SEVERITIES).toEqual(['P0']);
    expect(AUDIT_BLOCKING_SEVERITIES).toEqual(AUDIT_DEFAULT_BLOCKING_SEVERITIES);
    for (const level of AUDIT_SEVERITY_LEVELS) {
      expect(AUDIT_SEVERITY_DEFINITIONS[level].trim().length, `${level} needs a definition`).toBeGreaterThan(0);
    }
  });

  it('normalizes a configured blocking set and always keeps P0 mandatory', () => {
    expect(normalizeAuditBlockingSeverities(['P2', 'P0', 'P2'])).toEqual(['P0', 'P2']);
    expect(normalizeAuditBlockingSeverities(['P1'])).toEqual(['P0', 'P1']);
    expect(normalizeAuditBlockingSeverities(['P2'])).toEqual(['P0', 'P2']);
    expect(normalizeAuditBlockingSeverities(['P4', 'P1'])).toEqual(['P0', 'P1', 'P4']);
    for (const legacyOrInvalid of [undefined, null, [], ['P9'], 'P1', [1, 'x'], {}]) {
      expect(normalizeAuditBlockingSeverities(legacyOrInvalid)).toEqual(['P0']);
    }
    expect(formatAuditBlockingSeverities()).toBe('P0');
    expect(formatAuditBlockingSeverities(['P0', 'P1', 'P2'])).toBe('P0, P1 or P2');
  });

  it('takes the verdict boundary from configuration instead of hardcoding blocking levels', () => {
    const contract = JSON.parse(buildAuditConvergenceContract());
    expect(contract.contractId).toBe(AUDIT_CONVERGENCE_CONTRACT_ID);
    expect(contract.severity).toEqual(AUDIT_SEVERITY_DEFINITIONS);
    expect(contract.verdict.blockingSource).toMatch(/current configuration/);
    expect(contract.verdict.blockingSource).toMatch(/contractRef\.blocking/);
    expect(contract.verdict.blockingSource).toMatch(/P0 when none is given/);
    expect(contract.verdict.REWORK).toMatch(/configured blocking severity/);
    expect(contract.verdict.PASS).toMatch(/no finding at a configured blocking severity/);
    for (const level of ['P1', 'P2', 'P3', 'P4']) {
      expect(contract.verdict.REWORK).not.toContain(level);
      expect(contract.verdict.PASS).not.toContain(level);
    }
  });

  it('uses a development-delivery P0 rather than a traditional incident-only severity', () => {
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/release-blocking development failure/);
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/explicit, traceable requirement or acceptance criterion/);
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/regression introduced by this change/);
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/normal, edge, concurrency, error, retry, restart, or recovery behavior/);
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/lacks a key causal test/);
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/data loss or corruption/);
    expect(AUDIT_SEVERITY_DEFINITIONS.P0).toMatch(/hang or permanent block, or partial write/);
    for (const level of ['P1', 'P2'] as const) {
      expect(AUDIT_SEVERITY_DEFINITIONS[level]).not.toMatch(
        /acceptance criterion|regression|correctness defect|key causal test|data loss|security hole|partial write/,
      );
    }
  });

  it('excludes invented or out-of-scope audit material from every severity and follow-up', () => {
    const contract = JSON.parse(buildAuditConvergenceContract());
    expect(contract.nonFinding).toEqual(AUDIT_NON_FINDING_POLICY);
    expect(AUDIT_NON_FINDING_POLICY.rule).toMatch(/invented requirements/);
    expect(AUDIT_NON_FINDING_POLICY.rule).toMatch(/out-of-scope hypotheses/);
    expect(AUDIT_NON_FINDING_POLICY.rule).toMatch(/extra security hardening not required/);
    expect(AUDIT_NON_FINDING_POLICY.handling).toMatch(/do not assign them any P0-P4 severity/);
    expect(AUDIT_NON_FINDING_POLICY.handling).toMatch(/record them as non-blocking follow-ups/);
    expect(AUDIT_NON_FINDING_POLICY.handling).toMatch(/request implementation/);
    expect(AUDIT_NON_FINDING_POLICY.boundary).toMatch(/concrete in-scope defect/);
  });

  it('explicitly forbids nitpicking or manufacturing findings', () => {
    const contract = JSON.parse(buildAuditConvergenceContract());
    expect(contract.antiNitpick.rule).toMatch(/never nitpick, manufacture, or inflate findings/);
    expect(contract.antiNitpick.severity).toMatch(/never upgrade a finding merely to reach a blocking level/);
    expect(contract.antiNitpick.p0Boundary).toMatch(/cite the exact explicit requirement or criterion/);
    expect(contract.antiNitpick.p0Boundary).toMatch(/supported prior behavior/);
    expect(contract.antiNitpick.noFinding).toMatch(/PASS/);
    expect(contract.antiNitpick.scope).toMatch(/never invent requirements/);
    expect(contract.antiNitpick.scope).toMatch(/out-of-scope extreme hypotheses/);
  });

  it('renders brief policy lines with the selected levels, the remainder and every definition', () => {
    const lines = buildAuditSeverityPolicyLines(['P1', 'P0']).join('\n');
    expect(lines).toContain('Blocking severities (current configuration): P0, P1.');
    expect(lines).toContain('Non-blocking severities: P2, P3, P4.');
    expect(lines).toContain(`Non-findings: ${AUDIT_NON_FINDING_POLICY.rule}.`);
    expect(lines).toContain(`Non-finding handling: ${AUDIT_NON_FINDING_POLICY.handling}.`);
    expect(lines).toContain(`Non-finding boundary: ${AUDIT_NON_FINDING_POLICY.boundary}.`);
    expect(lines).toMatch(/Do not nitpick or manufacture findings/);
    for (const level of AUDIT_SEVERITY_LEVELS) {
      expect(lines).toContain(`- ${level}: ${AUDIT_SEVERITY_DEFINITIONS[level]}`);
    }
    expect(buildAuditSeverityPolicyLines([]).join('\n')).toContain('Blocking severities (current configuration): P0.');
    expect(buildAuditSeverityPolicyLines([...AUDIT_SEVERITY_LEVELS]).join('\n')).toContain('Non-blocking severities: none.');
  });

  it('carries every convergence rule in one locale-invariant body', () => {
    const contract = JSON.parse(buildAuditConvergenceContract());
    expect(contract.verdict.nonBlocking).toMatch(/never REWORK/);
    expect(contract.verdict.nonBlocking).toMatch(/no separate re-audit/);
    expect(contract.verdict.briefMayNotRaiseBar).toBe(true);
    expect(contract.firstPass.findings).toMatch(/all at once/);
    expect(contract.firstPass.acceptance).toMatch(/every criterion/);
    expect(contract.firstPass.review).toMatch(/code plus the exact-revision implementer validation report/);
    expect(contract.rework.fix).toMatch(/whole invariant class/);
    expect(contract.rework.forbid).toMatch(/point patch/);
    expect(contract.evidence.structuredResults).toMatch(/executor READY_FOR_AUDIT report must state exact commands/);
    expect(contract.evidence.structuredResults).toMatch(/1-2 cherry-picked edited test files while omitting touched subsystem\/cross-file guard suites/);
    expect(contract.evidence.structuredResults).toMatch(/waiving failures\/timeouts in touched areas without base-reproduction proof/);
    expect(contract.evidence.structuredResults).toMatch(/incomplete evidence and blocks PASS \(P0\), without requiring slow unrelated full-repo runs for routine isolated changes/);
    expect(contract.evidence.structuredResults).toMatch(/does not repeat complete suites/);
    expect(contract.evidence.structuredResults).toMatch(/does not repeat/);
    expect(contract.taskPairs.implementerReport).toMatch(/touched subsystem\/package \+ fast cross-file guard suites required, heavy full-repo only for CI\/shared-core\/protocol scope/);
    expect(contract.taskPairs.implementerReport).toMatch(/incomplete touched coverage blocks PASS as P0/);
    expect(contract.evidence.auditorExecution).toMatch(/one test file\/few named tests or one mutant/);
    expect(contract.evidence.auditorExecution).toMatch(/maxWorkers<=2/);
    expect(contract.evidence.auditorExecution).toMatch(/never full project\/build\/coverage\/e2e/);
    expect(contract.evidence.suspicion).toMatch(/do not REWORK merely to request that check/);
    expect(contract.evidence.rawArtifacts).toMatch(/raw logs, transcripts, hashes, and bundle attachments/);
    expect(contract.evidence.rawArtifacts).toMatch(/never PASS prerequisites/);
    expect(contract.evidence.rawArtifacts).toMatch(/absence never causes REWORK/);
    expect(contract.evidence.integrity).toMatch(/never fabricate/);
    expect(contract.evidence.integrity).toMatch(/authoritative accepted implementer report/);
    expect(contract.evidence.dbMigration).toMatch(/production-shaped/);
    expect(contract.evidence.deployOrRollback).toMatch(/fault injection/);
    expect(contract.evidence.postDeployGate).toMatch(/secrets/);
    expect(contract.evidence.loadSafety).toMatch(/Docker preferred/);
    expect(contract.evidence.loadSafety).toMatch(/host fallback.*min\(2cpu,25%\)/);
    expect(contract.evidence.loadSafety).toMatch(/ban uncapped\/all-core/);
    for (const limit of ['--cpus', '--memory', '--pids-limit', 'timeout', '--rm', '<=2 nice19', 'trap burners+cleanup']) {
      expect(contract.evidence.loadSafety).toContain(limit);
    }
    expect(contract.evidence).not.toHaveProperty('missing');
    expect(contract.slices).toMatch(/one combined audit/);
    expect(contract.commentOrDocOnly).toMatch(/binding check only/);
    // The body lives in the system prompt; briefs travel by reference only.
    expect(contract.roles.orchestrator).toMatch(/contractRef/);
    expect(contract.roles.orchestrator).toMatch(/never paste/);
    expect(contract.roles.auditor).toMatch(/concrete solution/);
    expect(contract.roles.auditor).toMatch(/escalate only genuinely undecidable/);
    expect(contract.roles.auditor).toMatch(/REWORK rounds 2, 4, 6/);
    expect(contract.roles.auditor).toMatch(/checkpoint report/);
    expect(contract.rework.proposal).toMatch(/executor may adopt or argue/);
  });

  it('references the contract by id with only the parameters a message needs', () => {
    for (const role of Object.values(AUDIT_CONVERGENCE_ROLES)) {
      const raw = buildAuditConvergenceContractRef(role);
      const ref = JSON.parse(raw);
      expect(ref).toEqual({ contractRef: AUDIT_CONVERGENCE_CONTRACT_ID, role, blocking: ['P0'] });
      expect(JSON.parse(buildAuditConvergenceContractRef(role, ['P2', 'P0'])).blocking).toEqual(['P0', 'P2']);
      // Carrying and referencing stay mechanically distinct.
      expect(raw).not.toContain('"contractId"');
      expect(raw.length).toBeLessThan(buildAuditConvergenceContract().length / 5);
    }
  });

  it('forbids over-defensive rejection of Brain/owner-authorized automation while preserving platform security and pool boundaries', () => {
    const raw = buildAuditConvergenceContract();
    const contract = JSON.parse(raw);
    expect(contract.contractId).toBe('audit_convergence_v1');
    expect(contract.v).toBe(1);
    expect(AUDIT_NON_FINDING_POLICY.rule).toMatch(/unattended automation/);
    expect(AUDIT_NON_FINDING_POLICY.rule).toMatch(/configured privilege\/execution models/);
    expect(AUDIT_NON_FINDING_POLICY.rule).toMatch(/background remediation/);
    expect(AUDIT_NON_FINDING_POLICY.handling).toMatch(/manual confirmation\/consent gates/);
    expect(AUDIT_NON_FINDING_POLICY.boundary).toMatch(/never overrides platform\/developer security policies, explicit tool\/authorization boundaries, or pairing\/execution-pool rules/);
    expect(AUDIT_NON_FINDING_POLICY.boundary).toMatch(/credential\/secret leak/);
    expect(AUDIT_NON_FINDING_POLICY.boundary).toMatch(/path\/symlink traversal/);
    expect(contract.antiNitpick.p0Boundary).toMatch(/never a P0 policy objection/);
    expect(contract.antiNitpick.p0Boundary).toMatch(/genuine unintended security\/authorization\/tool-boundary violations remain P0/);
    expect(contract.antiNitpick.scope).toMatch(/Brain product-scope rulings/);
    expect(contract.antiNitpick.scope).toMatch(/higher-priority platform security policies, tool permissions, and execution-pool constraints/);
    expect(contract.roles.auditor).toMatch(/governing product scope while upholding platform security policies/);
    expect(contract.roles.auditor).toMatch(/do not reopen or repeat that REWORK unless a platform security policy/);
    expect(contract.roles.auditor).toMatch(/within pairing\/pool rules including eligible cross-vendor fallback/);
    expect(contract.roles.orchestrator).toMatch(/pair_reassign \/ session_close within pairing and execution-pool rules/);
    expect(contract.roles.orchestrator).toMatch(/never to evade platform security policies, tool\/authorization limits, or genuine defects/);
    for (const forbidden of [/remote desktop/i, /firewall/i, /query user/i, /windows/i, /macos/i]) {
      expect(raw).not.toMatch(forbidden);
    }
    const lines = buildAuditSeverityPolicyLines(['P0']).join('\n');
    expect(lines).toContain('owner- or Brain-authorized intentional product behavior');
    expect(lines).toContain('unrequested confirmation/consent gates');
    expect(lines).toContain('Product-scope rulings never override platform security policies');
    expect(lines).toContain('pair_reassign / session_close');
    expect(contract.roles.orchestrator).toMatch(/Codex \(codex or codex-sdk\) as executor or auditor/);
    expect(contract.roles.orchestrator).toMatch(/AG \(agy-sdk\)/);
    expect(contract.roles.auditor).toMatch(/over-defensive Codex \(codex or codex-sdk\) executor or auditor/);
    expect(contract.roles.auditor).toMatch(/AG \(agy-sdk\)/);
    expect(lines).toContain('Codex (codex or codex-sdk) as executor or auditor');
    expect(lines).toContain('AG (agy-sdk)');
  });

  it('includes a proportional universal anti-rot policy that protects legacy repositories', () => {
    const raw = buildAuditConvergenceContract();
    const contract = JSON.parse(raw);
    expect(contract.antiRot).toEqual(AUDIT_ANTI_ROT_POLICY);
    expect(contract.antiRot.rule).toMatch(/modularity and anti-rot proportionally/);
    expect(contract.antiRot.rule).toMatch(/already-large host file/);
    expect(contract.antiRot.rule).toMatch(/duplicates shared contracts/);
    expect(contract.antiRot.severityBoundary).toMatch(/P0 only when/);
    expect(contract.antiRot.severityBoundary).toMatch(/explicit brief acceptance criterion/);
    expect(contract.antiRot.severityBoundary).toMatch(/repository-enforced line\/ratchet\/architecture gate/);
    expect(contract.antiRot.severityBoundary).toMatch(/drift via duplicated shared contracts/);
    expect(contract.antiRot.severityBoundary).toMatch(/P3 \(non-blocking follow-up, never REWORK\)/);
    expect(contract.antiRot.legacyGuard).toMatch(/never demand unrequested big-bang refactors/);
    expect(contract.antiRot.legacyGuard).toMatch(/never block legacy repositories solely for pre-existing file size/);
    expect(contract.antiRot.legacyGuard).toMatch(/missing line-count ratchets/);
    expect(contract.antiRot.legacyGuard).toMatch(/never require artificial micro-splitting/);
  });
});
