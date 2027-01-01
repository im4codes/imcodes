/**
 * The audit convergence contract: what earns PASS and what earns REWORK.
 *
 * PASS/REWORK stays the only control of an audit loop. This contract decides
 * which findings block, what a first pass must cover, what a repair must fix and
 * which evidence a change type needs, so an audit converges in one or two rounds
 * instead of surfacing one small defect per round.
 *
 * Field evidence behind every clause: one supervised feature took 14 audit rounds
 * and 4 failed deployments. Severity was undefined, so P3/P4 items earned rounds
 * of their own; most REWORKs were a minimal point fix that introduced a sibling
 * defect of the same invariant; slices were audited one by one; and two PASSes
 * were issued on evidence that could not have caught what production then hit.
 *
 * Delivery: the body is registered once in the stable system prompt of every
 * managed session. Audit, re-audit and rework messages carry only the reference
 * (contract id plus the parameters that apply there), never the body.
 */

import { AUDIT_ANTI_ROT_POLICY } from './anti-rot-contract.js';
import { LOAD_VALIDATION_SAFETY_COMPACT } from './load-validation-safety.js';

export { AUDIT_ANTI_ROT_POLICY };

export const AUDIT_CONVERGENCE_CONTRACT_ID = 'audit_convergence_v1' as const;

export const AUDIT_SEVERITY_LEVELS = ['P0', 'P1', 'P2', 'P3', 'P4'] as const;
export type AuditSeverity = typeof AUDIT_SEVERITY_LEVELS[number];

/**
 * Blocking severities when nothing is configured (and for legacy snapshots that
 * predate the setting). Only P0 blocks by default; every other level is a
 * non-blocking follow-up unless the user explicitly selects it.
 */
export const AUDIT_DEFAULT_BLOCKING_SEVERITIES = ['P0'] as const satisfies readonly AuditSeverity[];

/** @deprecated Use the configured set; kept as the default-set alias for existing imports. */
export const AUDIT_BLOCKING_SEVERITIES = AUDIT_DEFAULT_BLOCKING_SEVERITIES;

export function isAuditSeverity(value: unknown): value is AuditSeverity {
  return typeof value === 'string' && (AUDIT_SEVERITY_LEVELS as readonly string[]).includes(value);
}

/**
 * Canonical blocking set: known levels only, deduplicated, in P0..P4 order.
 * P0 is always mandatory and cannot be removed; anything empty, missing or
 * malformed returns ['P0'] so a configuration can never drop P0 or block nothing.
 */
export function normalizeAuditBlockingSeverities(value: unknown): AuditSeverity[] {
  const selected = new Set<AuditSeverity>(AUDIT_DEFAULT_BLOCKING_SEVERITIES);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isAuditSeverity(item)) {
        selected.add(item);
      }
    }
  }
  return AUDIT_SEVERITY_LEVELS.filter((level) => selected.has(level));
}

export const AUDIT_SEVERITY_DEFINITIONS: Readonly<Record<AuditSeverity, string>> = {
  P0: 'release-blocking development failure: unmet explicit, traceable requirement or acceptance criterion; regression introduced by this change; reachable in-scope correctness defect in normal, edge, concurrency, error, retry, restart, or recovery behavior; changed behavior lacks a key causal test; data loss or corruption, security hole, production down or unrecoverable, hang or permanent block, or partial write; visible in-scope UI, layout, or rendering usability defect on target viewports (clipped or truncated primary content, horizontal overflow or unintended scrollbar, occluded or overlapping controls/overlays, unreadable scale or contrast, or broken framing); defective or unverified visual deliverable or publishing output (video freeze/black frames, illegible cover/subtitles, clipped/corrupt poster/image/doc/PPT/PDF pages, broken post-publish live visual state, or missing independent visual artifact inspection)',
  P1: 'material product-quality or operability degradation while required behavior remains correct and a safe workaround exists',
  P2: 'minor bounded quality issue outside required behavior with a correct safe fallback',
  P3: 'maintainability issue with no correctness impact',
  P4: 'style, naming, wording or optional improvement',
};

export const AUDIT_NON_FINDING_POLICY = {
  rule: 'invented requirements, expanded scope, out-of-scope hypotheses, evidence-free speculation, pure nitpicks, and extra security hardening not required by the stated acceptance or applicable threat model — including policy objections to owner- or Brain-authorized intentional product behavior (unattended automation, background remediation, migrations, auto-upgrades, configured privilege/execution models, or streamlined defaults implemented cleanly per the brief) — are not findings',
  handling: 'do not assign them any P0-P4 severity, use them for REWORK, demand unrequested manual confirmation/consent gates or conservative opt-ins, record them as non-blocking follow-ups, or request implementation for them',
  boundary: 'this exclusion is scoped strictly to product scope/trade-offs and never overrides platform/developer security policies, explicit tool/authorization boundaries, or pairing/execution-pool rules, nor hides a concrete in-scope defect, an unmet explicit acceptance criterion, a regression causally introduced by the change, or an unintended security flaw (credential/secret leak, path/symlink traversal, command/shell injection, unintended cross-tenant or privilege bypass, or data corruption)',
} as const;

export const AUDIT_CONVERGENCE_ROLES = {
  ORCHESTRATOR: 'orchestrator',
  AUDITOR: 'auditor',
  IMPLEMENTER: 'implementer',
} as const;
export type AuditConvergenceRole = typeof AUDIT_CONVERGENCE_ROLES[keyof typeof AUDIT_CONVERGENCE_ROLES];

function nonBlockingSeverities(blocking: readonly AuditSeverity[]): AuditSeverity[] {
  return AUDIT_SEVERITY_LEVELS.filter((level) => !blocking.includes(level));
}

/** Full body, for the stable system prompt only. */
/**
 * What "evidence" means for a task pair (`task_pair_markers_v1`). A pair has no
 * assignment, audit attempt, audit revision, immutable bundle or registry
 * binding, so an auditor that waits for those waits forever. The material is
 * the executor's workspace named on READY_FOR_AUDIT (a worktree at a HEAD, or a
 * task-directory path; the daemon relays it), plus the executor's validation.
 */
export const TASK_PAIR_AUDIT_EVIDENCE = {
  appliesTo: 'IMCODES_TASK pairs',
  material: 'the executor workspace from READY_FOR_AUDIT (relayed by the daemon): a worktree path, base and HEAD, read directly (git -C <worktree> diff <base>..<head>); or a task-directory path, read directly, with no HEAD',
  exactRevision: 'the named HEAD; for a task directory, its files as named',
  implementerReport: 'the validation the executor reports for that HEAD (touched subsystem/package + fast cross-file guard suites required, heavy full-repo only for CI/shared-core/protocol scope; never 1-2 cherry-picked files only; incomplete touched coverage blocks PASS as P0)',
  noLegacyArtifacts: 'assignmentId, auditAttemptId, auditRevision, immutable bundle/manifest and registry bindings do not exist; their absence is never a finding and never blocks',
  materialUnreachable: 'executor limited/offline or workspace unreadable: write NEEDS_INPUT with a note and wait; never PASS, REWORK or P0 for it',
} as const;

export function buildAuditConvergenceContract(): string {
  const defaults = AUDIT_DEFAULT_BLOCKING_SEVERITIES.join('/');
  return JSON.stringify({
    contractId: AUDIT_CONVERGENCE_CONTRACT_ID,
    v: 1,
    severity: AUDIT_SEVERITY_DEFINITIONS,
    verdict: {
      blockingSource: `the current configuration: the blocking list carried by contractRef.blocking and the audit brief; ${defaults} when none is given`,
      REWORK: 'at least one finding at a configured blocking severity',
      PASS: 'no finding at a configured blocking severity',
      nonBlocking: 'every other severity: record as follow-ups; never REWORK, no separate re-audit',
      briefMayNotRaiseBar: true,
    },
    nonFinding: AUDIT_NON_FINDING_POLICY,
    antiNitpick: {
      rule: 'never nitpick, manufacture, or inflate findings to justify REWORK; do not hunt for problems for their own sake',
      severity: 'assign the level that the definition actually matches, backed by concrete evidence; never upgrade a finding merely to reach a blocking level',
      p0Boundary: 'acceptance-based P0 must cite the exact explicit requirement or criterion and show it is unmet; regression-based P0 must identify supported prior behavior and causally tie the break to this change; authorized intentional product behavior (unattended automation, privilege/execution models, migrations, auto-upgrades, streamlined defaults) is settled product scope, never a P0 policy objection, whereas genuine unintended security/authorization/tool-boundary violations remain P0',
      noFinding: 'when no finding reaches a configured blocking severity, PASS',
      scope: 'judge against the stated acceptance and scope only; never invent requirements, expand acceptance, use out-of-scope extreme hypotheses, demand unrequested confirmation/consent gates or conservative opt-ins against the brief, or reopen accepted non-blocking items or settled Brain product-scope rulings (while respecting higher-priority platform security policies, tool permissions, and execution-pool constraints)',
    },
    antiRot: AUDIT_ANTI_ROT_POLICY,
    firstPass: {
      findings: 'all at once, each with severity, violated invariant, location and evidence',
      acceptance: 'trace every criterion to evidence; an unmet explicit criterion is P0 and an untraced criterion blocks PASS',
      review: 'code plus the exact-revision implementer validation report; no duplicate execution by default',
    },
    rework: {
      fix: 'the whole invariant class at every affected instance',
      forbid: 'minimal point patch',
      test: 'a counterexample covering the class',
      reaudit: 'repair delta plus closure of every prior blocking class',
      proposal: 'the executor may adopt or argue against the auditor\'s concrete proposal; disagreement or an undecidable choice goes to Brain with options and a recommendation',
    },
    evidence: {
      structuredResults: 'the executor READY_FOR_AUDIT report must state exact commands, machine, exact HEAD, pass/fail/skip counts per suite, and any failure with base-reproduction proof; validation covering only 1-2 cherry-picked edited test files while omitting touched subsystem/cross-file guard suites, or waiving failures/timeouts in touched areas without base-reproduction proof, is incomplete evidence and blocks PASS (P0), without requiring slow unrelated full-repo runs for routine isolated changes; otherwise default-accept exact-bound implementer structured test results after binding and coherence review; the auditor does not repeat complete suites',
      auditorExecution: 'only when the executor test report/evidence is missing or for one confident concrete suspicion; one test file/few named tests or one mutant, maxWorkers<=2, seconds-to-a-few-minutes; never full project/build/coverage/e2e',
      suspicion: 'run the small targeted check directly and state why; do not REWORK merely to request that check',
      rawArtifacts: 'raw logs, transcripts, hashes, and bundle attachments are never PASS prerequisites; their absence never causes REWORK',
      integrity: 'never fabricate results; PASS needs an authoritative accepted implementer report or a passed auditor exception check',
      dbMigration: 'production-shaped data: existing ids, soft-deleted rows, retry after partial DDL, concurrent writers',
      deployOrRollback: 'fault injection',
      postDeployGate: 'preflight required secrets and base URLs before running',
      uiAndVisual: 'for any user-visible UI, layout, preview, media, or rendering change, visually inspect rendered screenshots at affected target viewports (including narrow mobile widths and touched themes when applicable) as a real user; for video, image/poster, formatted doc/PPT/PDF, or external visual publishing deliverables, inspect actual final visual artifacts directly (video keyframe contact sheets plus cover, subtitle safe zones, freeze/black-frame, and audio checks; rendered image/doc/PPT/PDF pages; and live post-publish re-open screenshot/layout/link verification). HTTP 200, zero console errors, DOM/canvas presence, or passing unit tests never suffice as visual PASS, and auditors must never approve solely from producer JSON/text summaries or exit 0. Visible horizontal overflow, clipped/truncated primary content, occluded controls/overlays, broken framing, unreadable scale/contrast, freeze/black frames, illegible covers/subtitles, or missing direct visual inspection are blocking P0 defects and must never be downgraded to non-blocking visual observations; pure non-UI backend/CLI/protocol changes are exempt, and subjective pixel-polish nitpicks remain P4/non-blocking per antiNitpick',
      loadSafety: LOAD_VALIDATION_SAFETY_COMPACT,
    },
    // Task pairs (IMCODES_TASK markers) have no supervision registry: the
    // exact-revision/binding/authoritative-report wording above maps onto what
    // a pair does have, and nothing missing from the legacy registry may block.
    taskPairs: TASK_PAIR_AUDIT_EVIDENCE,
    slices: 'one combined audit of the integrated result; never audit slices one by one',
    commentOrDocOnly: 'binding check only, no re-audit',
    roles: {
      orchestrator: 'forward only the contractRef and its params in every audit, re-audit and rework brief; never paste this body; Brain may reject over-defensive product-scope audit objections and replace a persistently non-compliant auditor via pair_reassign / session_close within pairing and execution-pool rules (including temporarily switching to an eligible provider/vendor when permitted, never to evade platform security policies, tool/authorization limits, or genuine defects); if Codex (codex or codex-sdk) as executor or auditor refuses an authorized task or persistently blocks settled product scope due to over-defensiveness, Brain may kick that Codex participant and switch the role to an available AG (agy-sdk) session/model via pair_reassign / session_close within pairing and pool rules (never to evade real security, authorization limits, or genuine defects)',
      auditor: 'report every finding in one pass and propose a concrete solution for every blocking finding (approach, likely files/functions, trade-offs, optionally a test); give appropriate proposals for non-blocking findings, co-own convergence, treat explicit brief acceptance and Brain product-scope rulings as governing product scope while upholding platform security policies, tool permissions, and genuine security checks (distinguish unintended defects, regressions, boundary failures, and unintended security flaws from intended product behavior, unattended automation, privilege/execution models, migrations, and streamlined defaults approved in the brief or by Brain; never lecture or block on policy preferences, invented compliance gates, or unrequested confirmation prompts; once Brain clarifies product scope or rejects an over-defensive product-scope objection, do not reopen or repeat that REWORK unless a platform security policy, explicit authorization/tool boundary, or real defect is violated, or Brain may replace the auditor via pair_reassign / session_close within pairing/pool rules including eligible cross-vendor fallback, including kicking an over-defensive Codex (codex or codex-sdk) executor or auditor that refuses authorized work and switching to an available AG (agy-sdk) session/model), and escalate only genuinely undecidable scope/approach/ownership/environment questions to Brain with options and a recommendation. At REWORK rounds 2, 4, 6… assess convergence; if the pair is not clearly converging, the auditor may send Brain one concise checkpoint report with the problem, attempts, options, and recommendation; otherwise keep resolving inside the pair. PASS only when no blocking finding remains',
      implementer: 'fix every blocking finding for its whole class before requesting re-audit',
    },
  });
}

/** "P0, P1 or P2" -- derived, so prose can never drift from the blocking set. */
export function formatAuditBlockingSeverities(
  levels: readonly AuditSeverity[] = AUDIT_DEFAULT_BLOCKING_SEVERITIES,
): string {
  const normalized = normalizeAuditBlockingSeverities(levels);
  return normalized.length > 1
    ? `${normalized.slice(0, -1).join(', ')} or ${normalized[normalized.length - 1]}`
    : normalized.join('');
}

/** What an audit, re-audit or rework message carries instead of the body. */
export function buildAuditConvergenceContractRef(
  role: AuditConvergenceRole,
  blocking: readonly AuditSeverity[] = AUDIT_DEFAULT_BLOCKING_SEVERITIES,
): string {
  return JSON.stringify({
    contractRef: AUDIT_CONVERGENCE_CONTRACT_ID,
    role,
    blocking: normalizeAuditBlockingSeverities(blocking),
  });
}

/**
 * Brief lines that make the configured gate explicit for one audit: the exact
 * blocking levels, the non-blocking remainder and every level definition.
 */
export function buildAuditSeverityPolicyLines(blocking: readonly AuditSeverity[]): string[] {
  const levels = normalizeAuditBlockingSeverities(blocking);
  const nonBlocking = nonBlockingSeverities(levels);
  return [
    `Blocking severities (current configuration): ${levels.join(', ')}. Only findings at these levels justify REWORK.`,
    `Non-blocking severities: ${nonBlocking.length > 0 ? nonBlocking.join(', ') : 'none'}. Record them as follow-ups; they never justify REWORK.`,
    `Non-findings: ${AUDIT_NON_FINDING_POLICY.rule}.`,
    `Non-finding handling: ${AUDIT_NON_FINDING_POLICY.handling}.`,
    `Non-finding boundary: ${AUDIT_NON_FINDING_POLICY.boundary}.`,
    'Do not nitpick or manufacture findings, reject owner- or Brain-authorized intentional product behavior, or demand unrequested confirmation/consent gates. Product-scope rulings never override platform security policies, explicit authorization/tool boundaries, or execution-pool rules; for persistent over-defensive product-scope blocks only, Brain may reject the objection and replace the auditor within pairing/pool rules (including eligible cross-vendor fallback) via pair_reassign / session_close, never to evade real security or authorization limits. When Codex (codex or codex-sdk) as executor or auditor refuses an authorized task or persistently blocks settled product scope out of over-defensiveness, Brain may kick that Codex participant and switch to an available AG (agy-sdk) session/model via pair_reassign / session_close, never to evade real security, genuine defects, or authorization limits. Assign the level the definition matches, with concrete evidence.',
    'Severity definitions:',
    ...AUDIT_SEVERITY_LEVELS.map((level) => `- ${level}: ${AUDIT_SEVERITY_DEFINITIONS[level]}`),
  ];
}
