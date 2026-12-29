/**
 * Model-facing text of daemon-authored pair messages. Short, referencing the
 * registered contracts by id; the marker line template rides along because
 * process sessions have no stable system prompt carrying the contract body.
 */
import { AUDIT_CONVERGENCE_CONTRACT_ID, type AuditSeverity } from '../../../shared/audit-convergence.js';
import {
  TASK_PAIR_ASK_DONT_JUST_REPLY_RULE,
  TASK_PAIR_AUDITOR_AUTHORITY_RULE,
  TASK_PAIR_AUDITOR_PROPOSAL_RULE,
  TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE,
  TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
  TASK_PAIR_INTERSESSION_SEND_RULE,
  TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE,
  TASK_PAIR_VALIDATION_REPORT_RULE,
  TASK_PAIR_BRAIN_REPORTING_RULE,
  TASK_PAIR_BRAIN_CLOSE_REMINDER,
  taskPairBrainEndedPairNote,
  TASK_PAIR_BRAIN_REPLY_RESOLUTION_RULE,
  TASK_PAIR_BRIEF_END_TAG,
  TASK_PAIR_CONTRACT_ID,
  TASK_PAIR_CHECKLIST_RULE,
  TASK_PAIR_MARKER_TAG,
  TASK_PAIR_INTEGRATION_LISTED_BRANCHES,
  TASK_PAIR_NO_AUDITOR,
  TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE,
  TASK_PAIR_TITLE_RULE,
  TASK_PAIR_TITLE_MARKER_RULE,
  TASK_PAIR_WORKS_DIR,
  TASK_PAIR_WORKSPACE_NONE,
  TASK_PAIR_WORKSPACE_RULES,
  formatTaskPairSeverityCounts,
  sameTaskPairCommit,
  taskPairDeliveryRound,
  type TaskPairFlag,
  type TaskPairSeverityCounts,
  type TaskPairState,
  type TaskPairVerdictJudgement,
} from '../../../shared/task-pair.js';
import type { ResolvedTaskPairMaterial, TaskPairRoundBaseCheck } from './material.js';
import { parseTaskPairChecklist } from '../../../shared/task-pair-checklist.js';

/**
 * Bare, never backtick-wrapped: this is copied verbatim onto its own line by
 * the agent it's shown to (executor/auditor instructions, and Brain copying
 * a QUEUE/DISPATCH example), and `MARKER_LINE_RE` only accepts a bare
 * `<!-- ... -->` line (shared/task-pair.ts) -- a wrapped copy silently fails
 * to parse and the pair hangs (r1 audit regression). The web's font-ligature
 * rendering of `<!--`/`-->` ("←!——…——→") is fixed at the CSS level instead
 * (body { font-variant-ligatures: none }), which covers plain text exactly
 * as well as a code span.
 */
function marker(verb: string, taskId: string, attrs = ''): string {
  return `<!-- ${TASK_PAIR_MARKER_TAG} ${verb} ${taskId}${attrs ? ` ${attrs}` : ''} -->`;
}

function contracts(blocking: readonly AuditSeverity[]): string {
  return `[Contracts: ${TASK_PAIR_CONTRACT_ID}, ${AUDIT_CONVERGENCE_CONTRACT_ID} blocking=${blocking.join(',')}]`;
}

export function buildUntitledTaskTitleRequest(
  taskIds: readonly string[],
  locale?: string,
): string {
  const language = locale ? ` in the owner's UI language (${locale})` : ' in the owner\'s UI language';
  return [
    `[IM.codes task titles] Please assign short, specific titles${language} for: ${taskIds.join(', ')}.`,
    'Reply with one title-only update per non-terminal task via pair_task_update({taskId,title}); this updates metadata without changing the brief or lifecycle and never reopens a cancelled/done pair.',
    TASK_PAIR_TITLE_RULE,
    TASK_PAIR_TITLE_MARKER_RULE,
    'This is one batched reminder; do not retry immediately. Use pair_task_update with {taskId, title} if preferred.',
  ].join('\n');
}

/** Plain-English statement of the pair's effective blocking set, for briefs and assignment messages. */
function blockingSummaryLine(pair: TaskPairState): string {
  return `Blocking = ${pair.blocking.join(',')}: every finding at these levels must be fixed before PASS.`;
}

/**
 * Said in every executor/auditor instruction: agents that worked under the old
 * supervision engine otherwise wait for artifacts a pair never has.
 */
export const NO_LEGACY_ARTIFACTS = 'This pair has no assignmentId, auditAttemptId, auditRevision, immutable bundle or scopeFiles; do not wait for or ask for them.';

/** Shared zero-backtick instruction encouraging participants to persist handoffs in `pair` identity. */
export const TASK_PAIR_IDENTITY_HANDOFF_RULE = 'Pair identity: save env limits, rulings, or key handoffs via session_identity_set(identityScope="pair", append=true); avoid per-step progress logs (invalidates prefix cache).';

function materialLine(material: ResolvedTaskPairMaterial | TaskPairState['material'] | undefined): string | undefined {
  if (material?.report && !material.worktree && !material.head && !material.path) {
    return 'Material: this pair has NO workspace (Brain chose workspace=none), so there is no worktree, directory, HEAD or diff. The material is the executor\'s validation report and evidence, which they send you with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool ({target: "<deck_* sessionName>", message: "..."}): judge the report, and re-check what you can of the evidence it names (commands, machines, outputs); ask them for anything missing.';
  }
  if (material?.path && !material.worktree && !material.head) {
    return `Material: task directory ${material.path}. Read the files there directly; there is no git HEAD.`;
  }
  if (!material || (!material.worktree && !material.head)) return undefined;
  const base = material.base ?? '<base: ask the executor, or use the merge base with the target branch>';
  const where = material.worktree ?? '<executor worktree>';
  const head = material.head ?? 'HEAD';
  return `Material: worktree ${where} · head ${head}${material.base ? ` · base ${material.base}` : ''}. Read it directly: git -C ${where} diff ${base}..${head} (uncommitted work: git -C ${where} diff).`;
}

/** A pair with nothing to commit or merge: Brain chose a task directory or no workspace (or the daemon made a task directory). */
function pairHasNoWorktree(pair: TaskPairState): boolean {
  if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE || pair.workspaceKind === 'dir') return true;
  // A task directory the daemon made for a container project; a COW clone or in-place edit brings its changes back and is not this.
  return pair.workspace?.kind === 'dir' && (!pair.workspace.nonGit || pair.workspace.nonGit.mode === 'plain_dir');
}

function header(pair: TaskPairState): string {
  return `[IM.codes task ${pair.taskId}${pair.title ? ` "${pair.title}"` : ''}]`;
}

export function buildCorrectionMessage(pair: TaskPairState, judgement: TaskPairVerdictJudgement): string {
  const blocking = pair.blocking.join(',');
  const why = judgement === 'missing_severity'
    ? `your REWORK carries no severity. State the blocking set and a count per level`
    : pair.lastVerdict?.verb === 'PASS'
      ? `a PASS cannot carry a finding at a blocking severity (${blocking}). Issue REWORK, or re-rate the finding`
      : `a REWORK needs at least one finding at a blocking severity (${blocking}). Re-issue as PASS with the non-blocking items as follow-ups, or tag the blocking finding`;
  return [
    header(pair),
    `Your verdict was recorded but not applied: under ${AUDIT_CONVERGENCE_CONTRACT_ID} with blocking=${blocking}, ${why}.`,
    `Write it on its own line, e.g. ${marker('REWORK', pair.taskId, `blocking=${blocking} p0=1`)} or ${marker('PASS', pair.taskId, `blocking=${blocking}`)}`,
    contracts(pair.blocking),
  ].join('\n');
}

export function buildDoneReminderMessage(pair: TaskPairState): string {
  return [
    header(pair),
    `DONE without a PASS is not complete. Send your validation to auditor ${pair.auditor ?? '(being assigned)'} with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${readyMarker(pair)}. ${pairHasNoWorktree(pair) ? "After the auditor's PASS, report to Brain in your closing reply and write DONE; this pair has nothing to commit or merge." : "After the auditor's PASS, commit locally in the worktree (never push any branch), report the worktree path and HEAD to Brain, then write DONE; Brain merges into dev and pushes dev."}`,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    contracts(pair.blocking),
  ].join('\n');
}

/**
 * State handoff sent after a participant runtime/process restart.  This is
 * intentionally self-contained: a restarted participant must not need the
 * old prompt, cwd, or a Brain round-trip to recover its exact next action.
 */
export function buildParticipantRecoveryMessage(
  pair: TaskPairState,
  role: 'executor' | 'auditor',
  lastInstruction?: string,
): string {
  const workspace = pair.workspace;
  const location = pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE
    ? 'Workspace: none (Brain chose workspace=none): nothing was created on disk; work where the brief says, and the report you send the auditor is the audit material.'
    : workspace
    ? `Workspace: ${workspace.path} (absolute and authoritative; never use cwd or the project main checkout).`
      + ` Base: ${workspace.base ?? pair.material?.base ?? '(not recorded)'}.`
      + ` Latest head: ${workspace.lastHead ?? pair.material?.head ?? '(not recorded)'}.`
    : `Workspace: (not recorded; use the path named by the next READY_FOR_AUDIT, never cwd or the project main checkout).`;
  const incomplete = pair.brief
    ? parseTaskPairChecklist(pair.brief).filter((item) => !item.implemented).map((item) => `${item.index}. ${item.text}`)
    : [];
  const next = role === 'auditor'
    ? pair.status === 'in_audit'
      ? `Next: audit the executor material for round ${pair.round} and return PASS/REWORK.`
      : `Next: wait for the executor's READY_FOR_AUDIT for round ${pair.round}.`
    : pair.status === 'in_audit'
      ? `Next: if validation is complete, send the exact report to ${pair.auditor ?? 'the auditor'} and write READY_FOR_AUDIT for round ${pair.round}.`
      : pair.status === 'passed'
        ? `Next: commit locally, report the worktree and HEAD to Brain, then write DONE.`
        : `Next: continue the task and report material progress; do not wait for legacy supervision artifacts.`;
  const ready = pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE
    ? `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} -->`
    : workspace?.kind === 'worktree'
    ? `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} worktree=${workspace.path} head=${workspace.lastHead ?? pair.material?.head ?? '<commit>'} base=${workspace.base ?? pair.material?.base ?? '<commit>'} -->`
    : `<!-- IMCODES_TASK READY_FOR_AUDIT ${pair.taskId} path=${workspace?.path ?? '<task-directory>'} -->`;
  return [
    header(pair),
    `Participant recovery state (role=${role}, status=${pair.status}, round=${pair.round}${taskPairDeliveryRound(pair) > 1 ? `, delivery round=${taskPairDeliveryRound(pair)}` : ''}).`,
    location,
    incomplete.length > 0 ? `Unfinished checklist items: ${incomplete.join(' | ')}` : 'Unfinished checklist items: none recorded.',
    next,
    `If this is an audit-ready turn, use this exact marker format: ${ready}`,
    ...(lastInstruction ? [`Last daemon instruction before restart: ${lastInstruction}`] : []),
    contracts(pair.blocking),
  ].join('\n');
}

const MAX_VERDICT_RELAY_CHARS = 4000;
const VERDICT_RELAY_TRUNCATED_NOTE = '...(truncated; open the pair Global Task Brief or audit record for full text)';

function clipRelayField(value: string, maxChars: number): { text: string; clipped: boolean } {
  const normalized = value.trim();
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  const suffix = '...';
  return {
    text: `${normalized.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`,
    clipped: true,
  };
}

function formatVerdictRelayLines(pair: TaskPairState, mode: 'rework' | 'pass'): string[] {
  const verdict = pair.lastVerdict;
  if (!verdict) return [];
  const maxTotalChars = mode === 'pass' ? 2000 : MAX_VERDICT_RELAY_CHARS;
  const contentBudget = Math.max(200, maxTotalChars - VERDICT_RELAY_TRUNCATED_NOTE.length - 1);
  const summary = verdict.structuredDetails?.summary?.trim() || verdict.auditDetails?.summary?.trim();
  const reason = verdict.structuredDetails?.reason?.trim() || verdict.auditDetails?.reason?.trim() || verdict.reason?.trim();
  const findings = verdict.structuredDetails?.findings?.length
    ? verdict.structuredDetails.findings
    : (verdict.auditDetails?.findings ?? []);
  const blockingSet = new Set(pair.blocking.map((lvl) => lvl.toUpperCase()));
  const selectedFindings = mode === 'pass'
    ? findings.filter((f) => !f.severity || !blockingSet.has(f.severity.toUpperCase()))
    : [...findings].sort((a, b) => {
        const aBlocking = Boolean(a.severity && blockingSet.has(a.severity.toUpperCase()));
        const bBlocking = Boolean(b.severity && blockingSet.has(b.severity.toUpperCase()));
        return Number(bBlocking) - Number(aBlocking);
      });

  let clippedAny = false;
  const outLines: string[] = [];
  let usedChars = 0;

  const tryPush = (line: string): boolean => {
    const cost = (outLines.length > 0 ? 1 : 0) + line.length;
    if (usedChars + cost > contentBudget) return false;
    outLines.push(line);
    usedChars += cost;
    return true;
  };

  if (summary) {
    const { text, clipped } = clipRelayField(summary, 320);
    clippedAny ||= clipped;
    if (!tryPush(`Summary: ${text}`)) clippedAny = true;
  }
  if (reason && reason !== summary) {
    const { text, clipped } = clipRelayField(reason, 320);
    clippedAny ||= clipped;
    if (!tryPush(`Reason: ${text}`)) clippedAny = true;
  }

  if (selectedFindings.length > 0) {
    if (mode === 'pass') tryPush('Non-blocking follow-ups:');
    const capped = selectedFindings.slice(0, 12);
    if (selectedFindings.length > capped.length) clippedAny = true;

    // Pass 1: allocate essential header, location, proposal, and invariant lines within budget.
    const findingBlocks: Array<{ lines: string[]; finding: typeof capped[number] }> = [];
    for (const f of capped) {
      const blockLines: string[] = [];
      const sev = f.severity ? `[${f.severity}] ` : '';
      const head = clipRelayField(f.summary ?? '', 280);
      clippedAny ||= head.clipped;
      const headline = `- ${sev}${head.text}`.trimEnd();
      if (!tryPush(headline)) {
        clippedAny = true;
        break;
      }
      blockLines.push(headline);
      if (f.location) {
        const loc = clipRelayField(f.location, 220);
        clippedAny ||= loc.clipped;
        const line = `  Location: ${loc.text}`;
        if (tryPush(line)) blockLines.push(line);
        else clippedAny = true;
      }
      if (f.proposal) {
        const prop = clipRelayField(f.proposal, 800);
        clippedAny ||= prop.clipped;
        const line = `  Proposal: ${prop.text}`;
        if (tryPush(line)) blockLines.push(line);
        else clippedAny = true;
      }
      if (f.invariant) {
        const inv = clipRelayField(f.invariant, 240);
        clippedAny ||= inv.clipped;
        const line = `  Invariant: ${inv.text}`;
        if (tryPush(line)) blockLines.push(line);
        else clippedAny = true;
      }
      findingBlocks.push({ lines: blockLines, finding: f });
    }

    // Pass 2: spend remaining budget on Evidence and Trade-offs without ever displacing Proposal/Location.
    if (findingBlocks.length > 0) {
      const secondaryLines: string[][] = findingBlocks.map(() => []);
      for (let i = 0; i < findingBlocks.length; i += 1) {
        const { finding } = findingBlocks[i]!;
        for (const [label, raw] of [['Evidence', finding.evidence], ['Trade-offs', finding.tradeoffs]] as const) {
          if (!raw?.trim()) continue;
          const remaining = contentBudget - usedChars;
          if (remaining < 48) {
            clippedAny = true;
            continue;
          }
          const prefix = `  ${label}: `;
          const maxField = Math.min(600, remaining - prefix.length - 1);
          if (maxField < 24) {
            clippedAny = true;
            continue;
          }
          const { text, clipped } = clipRelayField(raw, maxField);
          clippedAny ||= clipped;
          const formatted = `${prefix}${text}`;
          secondaryLines[i]!.push(formatted);
          usedChars += 1 + formatted.length;
        }
      }
      if (secondaryLines.some((arr) => arr.length > 0)) {
        const rebuilt: string[] = [];
        let cursor = 0;
        for (const line of outLines) {
          rebuilt.push(line);
          const block = findingBlocks[cursor];
          if (block && line === block.lines[block.lines.length - 1]) {
            rebuilt.push(...secondaryLines[cursor]!);
            cursor += 1;
          }
        }
        outLines.splice(0, outLines.length, ...rebuilt);
      }
    }
  } else if (outLines.length === 0) {
    const rawFallback = (verdict.fullNoticeText ?? verdict.noticeText)?.trim();
    if (rawFallback) {
      const { text, clipped } = clipRelayField(rawFallback, contentBudget);
      clippedAny ||= clipped;
      outLines.push(...text.split('\n'));
    }
  }

  if (clippedAny && outLines.length > 0) {
    outLines.push(VERDICT_RELAY_TRUNCATED_NOTE);
  }
  return outLines;
}

export function buildReworkNoticeMessage(pair: TaskPairState, counts: TaskPairSeverityCounts): string {
  const relayLines = formatVerdictRelayLines(pair, 'rework');
  const verdictLine = relayLines.length > 0
    ? `Auditor ${pair.auditor} returned REWORK (${formatTaskPairSeverityCounts(counts)}; blocking=${pair.blocking.join(',')}).`
    : `Auditor ${pair.auditor} returned REWORK (${formatTaskPairSeverityCounts(counts)}; blocking=${pair.blocking.join(',')}). Their findings are in their reply to you.`;
  return [
    header(pair),
    verdictLine,
    ...relayLines,
    'Fix every blocking finding for its whole class (every affected instance, with a counterexample test), not as a point patch. Non-blocking findings are follow-ups.',
    TASK_PAIR_IDENTITY_HANDOFF_RULE,
    `Then resend your validation to the auditor and write ${readyMarker(pair)} with the new head; the re-audit checks only the prior blocking classes plus regressions.`,
    contracts(pair.blocking),
  ].join('\n');
}

export function buildPassExecutorNoticeMessage(pair: TaskPairState, counts: TaskPairSeverityCounts): string {
  const relayLines = formatVerdictRelayLines(pair, 'pass');
  const auditor = pair.auditor ?? 'auditor';
  const nextLine = pairHasNoWorktree(pair)
    ? `Next: summarize your verified results for Brain in your closing reply, then write ${marker('DONE', pair.taskId)} (or wait for Brain's pair_next_round if your brief plans further rounds).`
    : `Next: commit locally in the pair worktree (never push any branch), report the worktree path and HEAD to Brain, then write ${marker('DONE', pair.taskId)} (or wait for Brain's pair_next_round if your brief plans further rounds).`;
  return [
    header(pair),
    `Auditor ${auditor} returned PASS (${formatTaskPairSeverityCounts(counts)}; blocking=${pair.blocking.join(',')}).`,
    ...relayLines,
    nextLine,
    contracts(pair.blocking),
  ].join('\n');
}

export function buildBrainReopenNoticeMessage(pair: TaskPairState, reason?: string): string {
  return [
    header(pair),
    `Brain reopened this pair and invalidated its previous PASS for the current head. The pair is now ${pair.status}; do not write DONE for the old passed head.`,
    ...(reason ? [`Reason: ${reason}`] : []),
    `Executor: ${pair.executor ?? '-'}, auditor: ${pair.auditor ?? '-'}. A fresh READY_FOR_AUDIT with a new head is required before the next PASS.`,
    contracts(pair.blocking),
  ].join('\n');
}

/** What Brain's NEXT_ROUND tells both participants: same pair, new delivery round, what it builds on. */
export function buildNextRoundNoticeMessage(pair: TaskPairState, note?: string): string {
  const round = taskPairDeliveryRound(pair);
  const base = pair.roundBase;
  return [
    header(pair),
    `Brain opened delivery round ${round} of this pair after the previous round's PASS. The pair is ${pair.status} again with the same workspace, executor ${pair.executor ?? '-'} and auditor ${pair.auditor ?? '-'}.`,
    ...(note ? [`Round ${round}: ${note}`] : []),
    base
      ? `Base for round ${round}: ${base.commit} (${base.source === 'brain' ? 'named by Brain' : "the previous round's PASSed head"}). Build on top of that commit; if it is not in your worktree yet, fetch it first.`
      : `No base commit is recorded for round ${round}; continue in the pair workspace.`,
    `Executor: do the round's work, commit locally, send your validation to the auditor, then write ${readyMarker(pair)} (a base= other than the round base is rejected; omit it and the daemon fills it in). Do not write DONE for the previous round's head.`,
    `Auditor: wait for the executor's READY_FOR_AUDIT for round ${round}; PASS/REWORK applies to that round's material only.`,
    contracts(pair.blocking),
  ].join('\n');
}

/** The auditor-facing line about the round base, or undefined for an ordinary first round. */
export function buildRoundBaseAuditLine(pair: TaskPairState, check: TaskPairRoundBaseCheck): string | undefined {
  if (check.status === 'none') return undefined;
  const round = taskPairDeliveryRound(pair);
  switch (check.status) {
    case 'ok': return `Delivery round ${round}: head ${check.head} descends from the round base ${check.base} (verified by the daemon).`;
    case 'same_as_base': return `Delivery round ${round}: head ${check.head} IS the round base ${check.base}: the executor made no new commit in this round. Judge whether that is intended.`;
    case 'unverifiable': return `Delivery round ${round}: the round base ${check.base} could not be verified against the head${check.head ? ` ${check.head}` : ''} (commit not present in the worktree, or no git). Check the ancestry yourself.`;
    default: return undefined;
  }
}

export function buildRoundBaseMismatchExecutorMessage(pair: TaskPairState, head: string, base: string): string {
  return [
    header(pair),
    `READY_FOR_AUDIT for delivery round ${taskPairDeliveryRound(pair)} was not relayed: head ${head} does not descend from the round base ${base}.`,
    `Rebase or merge your work onto ${base} (or ask Brain to open the round on the right base with pair_next_round base=<commit> if the base is wrong), commit, and resend ${readyMarker(pair)} with the new head. PASS is held for this round until then.`,
  ].join('\n');
}

export function buildRoundBaseMismatchAuditorMessage(pair: TaskPairState, head: string, base: string): string {
  return [
    header(pair),
    `Delivery round ${taskPairDeliveryRound(pair)} material is not ready: head ${head} does not descend from the round base ${base}. The executor was asked to rebase and resend; wait for the resent audit request. PASS is held by the daemon until then (REWORK still applies).`,
  ].join('\n');
}

export function buildAuditorProposalNudgeMessage(pair: TaskPairState): string {
  const targetExecutor = pair.executor ?? 'the executor';
  return [
    header(pair),
    'Your REWORK did not include a concrete proposal in the findings; the verdict has ALREADY been applied (status: rework).',
    TASK_PAIR_AUDITOR_PROPOSAL_RULE,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    `Send the missing concrete proposal(s) directly to ${targetExecutor} via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool (target=${pair.executor ?? '<executor session>'}). Do not resend PASS or REWORK now -- no audit round is open until the executor commits fixes and emits a new READY_FOR_AUDIT; this reminder is capped to once for round ${pair.round}.`,
    contracts(pair.blocking),
  ].join('\n');
}

export function buildConvergenceCheckpointMessage(pair: TaskPairState): string {
  return [
    header(pair),
    TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
    `This is the round ${pair.round} checkpoint; do not send a status update if the pair is converging.`,
    contracts(pair.blocking),
  ].join('\n');
}

const FLAG_EXPLANATIONS: Partial<Record<TaskPairFlag, string>> = {
  verdict_inconsistent: 'the auditor keeps issuing verdicts inconsistent with the severity rules',
  awaiting_audit_ignored: 'the executor keeps writing DONE without getting a PASS',
  replacement_churn: 'the executor keeps reporting the auditor as blocked',
  markers_unresolved: 'markers with task id "-" cannot be matched to one task',
  executor_silent: 'the executor has been silent for 3 heartbeats',
  needs_auditor: 'no auditor could be found or provisioned from the pool',
  economy_unreviewed: 'economy-pool work was passed by an auditor outside the primary pool',
  waiting_for_capacity: 'no allowlisted pool session is free to take the next queued task',
  all_providers_limited: 'every eligible session across every provider family is currently limited',
  auditor_capacity_hold: 'the auditor keeps hitting a provider capacity error and is being retried on the same session, never switched',
  blocked: 'a participant reported being blocked',
  needs_input: 'a participant is waiting on input',
  no_pool_configured: 'this project has no execution pool configured and no model was named for this role',
  brain_reminder_due: 'the Brain has not yet handled this pair',
};

export function buildBrainNoticeMessage(pair: TaskPairState, flag: TaskPairFlag, detail?: string): string {
  // A passed pair only needs the executor's local commit and DONE: another
  // executor can finish it, while DONE force=true would close it uncommitted.
  const resolve = flag === 'executor_silent' && pair.status === 'passed'
    ? pairHasNoWorktree(pair)
      ? `The audit already passed; only the executor's closing report and DONE remain (this pair has nothing to commit or merge). Wait for the executor, or hand it to another session with pair_reassign (taskId=${pair.taskId}, executor=<session>), or accept it with pair_close action=done force=true.`
      : `The audit already passed; only a local worktree commit and DONE remain (never push any branch). Report the worktree path and HEAD to Brain; Brain merges into dev and pushes dev. Wait for the executor, or hand it to another session with pair_reassign (taskId=${pair.taskId}, executor=<session>). Use pair_close action=done force=true only once the work is committed.`
    : `Resolve with the MCP tools, e.g. pair_reassign (taskId=${pair.taskId}, auditor=<session>), pair_close action=done force=true (taskId=${pair.taskId}), or pair_close action=cancel (taskId=${pair.taskId}).`;
  // BLOCKED/NEEDS_INPUT is sent as an immediate `brain_notice` intent (no
  // explicit detail argument, unlike the heartbeat escalation path) -- fall
  // back to the pair's own recorded note so Brain still sees why.
  const resolvedDetail = detail ?? ((flag === 'blocked' || flag === 'needs_input') ? pair.blockedNote : undefined);
  return [
    header(pair),
    `Needs your decision: ${FLAG_EXPLANATIONS[flag] ?? flag}. Executor ${pair.executor ?? '-'}, auditor ${pair.auditor ?? '-'}, status ${pair.status}, round ${pair.round}.`,
    ...(resolvedDetail ? [`Why: ${resolvedDetail}.`] : []),
    TASK_PAIR_BRAIN_REPLY_RESOLUTION_RULE,
    resolve,
    TASK_PAIR_BRAIN_CLOSE_REMINDER,
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * A flag-driven notice explains itself from {@link FLAG_EXPLANATIONS}; a
 * plain-line notice (e.g. a queued pair with no brief -- there is no real
 * flag on the pair for that, just a one-off reminder text) carries its own
 * `text` and a delivery `reason` instead.
 */
export type PendingBrainFlagNotice = { pair: TaskPairState; flag: TaskPairFlag; detail?: string };
export type PendingBrainLineNotice = { pair: TaskPairState; text: string; reason: string };
export type PendingBrainNotice = PendingBrainFlagNotice | PendingBrainLineNotice;

/**
 * One heartbeat can find several of a Brain's pairs needing the same kind of
 * decision at once (an auditor pool outage, several imports missing an
 * auditor). One combined message, not one per pair -- the single-pair case
 * still uses {@link buildBrainNoticeMessage} unchanged.
 */
export function buildAggregatedBrainNoticeMessage(notices: readonly PendingBrainFlagNotice[]): string {
  const lines = notices.map(({ pair, flag, detail }) => (
    `- ${pair.taskId}${pair.title ? ` "${pair.title}"` : ''}: ${detail ?? FLAG_EXPLANATIONS[flag] ?? flag}. Executor ${pair.executor ?? '-'}, auditor ${pair.auditor ?? '-'}, status ${pair.status}.`
  ));
  return [
    `[IM.codes task pairs] Needs your decision on ${notices.length} pairs:`,
    ...lines,
    TASK_PAIR_BRAIN_REPLY_RESOLUTION_RULE,
    `Resolve each with the MCP tools, e.g. pair_reassign (taskId, auditor=<session>), pair_close action=done force=true, or pair_close action=cancel. No further reminders until each pair's state changes.`,
    TASK_PAIR_BRAIN_CLOSE_REMINDER,
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * One concise, deduplicated heartbeat for a project's Brain.  Participant
 * nudges continue to use their per-pair delivery keys; this digest is only for
 * actionable work that needs the Brain's decision or integration.
 */
export function buildBrainHeartbeatMessage(pairs: readonly TaskPairState[]): string {
  const lines = pairs.map((pair) => {
    const reason = pair.status === 'passed'
      ? (pairHasNoWorktree(pair) ? 'audit passed; the executor writes DONE (nothing to commit or merge)' : 'audit passed; commit locally and DONE')
      : pair.status === 'awaiting_brain_decision'
        ? 'executor reported completion without an auditor; decide with pair_close (action=done force=true, or action=cancel) for this taskId'
      : pair.flags.length > 0
        ? pair.flags.join(', ')
        : pair.status;
    return `- ${pair.taskId}${pair.title ? ` "${pair.title}"` : ''}: ${reason} (executor ${pair.executor ?? '-'}, auditor ${pair.auditor ?? '-'})`;
  });
  return [
    `[IM.codes task pairs] Brain heartbeat: ${pairs.length} pair(s) need action.`,
    ...lines,
    TASK_PAIR_BRAIN_REPLY_RESOLUTION_RULE,
    `Resolve each pair with the MCP tools (for example pair_close action=done force=true, pair_reassign, or pair_close action=cancel).`,
    TASK_PAIR_BRAIN_CLOSE_REMINDER,
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * One combined, rate-limited notice for queued pairs that have been unable
 * to start for a long time (owner correction: an ordinary, self-resolving
 * queue miss gets no per-pair notice at all; see scheduler.ts#checkQueueStalls).
 */
export function buildQueueStallNoticeMessage(pairs: readonly Pick<TaskPairState, 'taskId' | 'title' | 'executor' | 'auditor' | 'updatedAt'>[], now: number): string {
  const lines = pairs.map((pair) => {
    const minutes = Math.max(1, Math.round((now - pair.updatedAt) / 60_000));
    const waitingFor = !pair.executor ? 'an executor' : (!pair.auditor || pair.auditor === TASK_PAIR_NO_AUDITOR) ? 'an auditor' : 'a session';
    return `- ${pair.taskId}${pair.title ? ` "${pair.title}"` : ''}: waiting ~${minutes}m for ${waitingFor} from the pool.`;
  });
  return [
    `[IM.codes task pairs] ${pairs.length} queued pair(s) have been unable to start for a while:`,
    ...lines,
    'Check Settings → execution pool (pool roles, capacity) if this persists, or name a session/model on the pair directly with pair_reassign.',
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * Several queued pairs found brief-less in the same heartbeat (typically a
 * legacy import that skipped straight-forward status mapping): their ids,
 * plus ONE example of the fix-up marker -- not the same marker repeated once
 * per pair, which is what actually spammed 215 (owner report).
 */
export function buildNoBriefDigestMessage(taskIds: readonly string[]): string {
  return [
    `[IM.codes task pairs] ${taskIds.length} pairs are queued without a brief: ${taskIds.join(', ')}.`,
    TASK_PAIR_TITLE_RULE,
    `Give one a brief with pair_task_update (taskId, markdown, title), then start it with pair_dispatch (taskId); or create it afresh with pair_create (title, brief, executor, auditor). No further reminders until each pair's state changes.`,
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * Digest for multiple pairs emitting the same non-`brain-no_brief` Brain line notice
 * in one heartbeat, preserving each pair's header/title and actual notice text.
 */
export function buildBrainLineDigestMessage(
  reason: string,
  entries: readonly { pair: TaskPairState; text: string }[],
): string {
  const lines = entries.map(({ pair, text }) => `- ${buildBrainLine(pair, text)}`);
  return [
    `[IM.codes task pairs] ${entries.length} pairs reported ${reason}:`,
    ...lines,
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * One combined, rate-limited notice per project: no execution pool is
 * configured, one or more pairs have a role with no named model either, and
 * the no-pool default (idle same-vendor secondary-tier sub-sessions) has no
 * session left for it, so nothing was picked or provisioned. `gap` says what
 * is missing and how to fix it. Every such pair is listed together, not one
 * message per pair.
 */
export function buildNoPoolAskMessage(project: string, pairs: readonly Pick<TaskPairState, 'taskId' | 'title' | 'executor' | 'executorModel' | 'auditor' | 'auditorModel'>[], gap?: string): string {
  const lines = pairs.map((pair) => {
    const needs: string[] = [];
    if (!pair.executor && !pair.executorModel) needs.push('an executor model');
    if (!pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR && !pair.auditorModel) needs.push('an auditor model');
    return `- ${pair.taskId}${pair.title ? ` "${pair.title}"` : ''}: needs ${needs.join(' and ') || 'a model'}.`;
  });
  return [
    `[IM.codes task pairs] project ${project} cannot start ${pairs.length} pair(s): ${gap ?? 'no execution pool is configured and no default same-vendor secondary-tier sub-session is available'}`,
    TASK_PAIR_TITLE_RULE,
    ...lines,
    'Each starts automatically once a pool is configured, a matching sub-session exists, or the missing model is named on it -- no further reminders until then.',
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/** One queued pair with no brief: how Brain can give it one. */
export function buildNoBriefLine(taskId: string): string {
  return `${TASK_PAIR_TITLE_RULE} ${taskId} is queued without a brief: give it one with pair_task_update (taskId=${taskId}, markdown, title), then start it with pair_dispatch (taskId=${taskId}); or create it afresh with pair_create (title, brief, executor, auditor).`;
}

/**
 * Legacy tasks skipped on import (never turned into a pair): their only
 * objective is the old send_message wrapper's placeholder, so there is no
 * real brief to give them. Brain gets one digest, not one per task.
 */
export function buildLegacyPlaceholderDigestMessage(taskIds: readonly string[]): string {
  return [
    `[IM.codes task pairs] ${taskIds.length} legacy task(s) were not imported as pairs: their only objective is the old wrapper's placeholder, so there is no real brief to recover: ${taskIds.join(', ')}.`,
    TASK_PAIR_TITLE_RULE,
    `Give one a real brief with pair_task_update (taskId, markdown, title) and start it with pair_dispatch (taskId); or create it afresh with pair_create (title, brief, executor, auditor) if you already know who should do it.`,
  ].join('\n');
}

/** To the executor of a pair that was imported as passed without any audit. */
export function buildLegacyImportCorrectionMessage(pair: TaskPairState): string {
  const auditor = pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? `auditor ${pair.auditor}` : 'the auditor being assigned';
  return [
    header(pair),
    'Correction: this task was imported from the old supervision engine as passed, but it never had an audit PASS. Disregard any earlier "PASS received: local commit" message for it and do not commit it yet.',
    `Send your validation to ${auditor} with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${readyMarker(pair)}. After the auditor's PASS, commit locally in the worktree (never push any branch), report the worktree path and HEAD to Brain, then write DONE; Brain merges into dev and pushes dev.`,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    contracts(pair.blocking),
  ].join('\n');
}

/** One line to Brain listing the imports corrected on this pass. */
export function buildLegacyImportCorrectionBrainLine(taskIds: readonly string[]): string {
  return `[IM.codes task pairs] ${taskIds.length} imported legacy task(s) were marked passed without any audit PASS and are now back in audit: ${taskIds.join(', ')}. Each gets an auditor from the pool within your concurrency limit; no action needed.`;
}

/** Bare, never backtick-wrapped: see {@link marker}. */
export interface DiskPressureNoticeInput {
  level: 'low' | 'critical';
  freeBeforeBytes: number;
  freeAfterBytes: number;
  totalBytes: number;
  strippedPairs: number;
}

const GIB = 1024 ** 3;

/** One notice per crossing of a disk-space threshold on the worktree volume. */
export function buildDiskPressureMessage(input: DiskPressureNoticeInput): string {
  const gib = (bytes: number) => (bytes / GIB).toFixed(1);
  const percent = (bytes: number) => ((bytes / input.totalBytes) * 100).toFixed(1);
  return [
    `[IM.codes task pairs] Disk space on the worktree volume is ${input.level === 'critical' ? 'critically low' : 'low'}: ${gib(input.freeBeforeBytes)} GiB free (${percent(input.freeBeforeBytes)}%).`,
    input.strippedPairs > 0
      ? `Stripped rebuildable ignored directories (node_modules, build outputs) from ${input.strippedPairs} finished pair(s), oldest first: now ${gib(input.freeAfterBytes)} GiB free (${percent(input.freeAfterBytes)}%). Commits, tracked files and uncommitted work were not touched.`
      : `No finished pair had anything left to strip; ${gib(input.freeAfterBytes)} GiB free (${percent(input.freeAfterBytes)}%).`,
    "An open pair's files are never removed by the daemon. If space stays low, finish or cancel pairs that are done, or have their executors delete their own node_modules. A reopened pair's executor reinstalls what it needs.",
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

export function buildBriefEndHint(taskId: string): string {
  return `<!-- ${TASK_PAIR_BRIEF_END_TAG} ${taskId} -->`;
}

export { marker as formatTaskPairMarker };

export function buildNudgeMessage(pair: TaskPairState, side: 'executor' | 'auditor', unresolvedHint?: string): string {
  const lines = [header(pair)];
  if (side === 'auditor') {
    lines.push(`Audit pending for executor ${pair.executor}. Judge the executor's workspace and their reported validation, then submit pair_verdict ONCE with structured findings (or, only if pair_verdict is unavailable, write ${marker('PASS', pair.taskId, `blocking=${pair.blocking.join(',')}`)} or ${marker('REWORK', pair.taskId, `blocking=${pair.blocking.join(',')} p0=<n> ...`)} with findings in your final reply); do not send a duplicate send_im_message copy to ${pair.executor}, and do not repeat findings in your final reply after calling pair_verdict.`);
    lines.push(TASK_PAIR_AUDITOR_AUTHORITY_RULE);
    lines.push(TASK_PAIR_AUDITOR_PROPOSAL_RULE);
    lines.push(TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE);
    lines.push(TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE);
    const where = materialLine(pair.material);
    if (where) lines.push(where);
    lines.push(TASK_PAIR_INTERSESSION_SEND_RULE);
    lines.push(`${NO_LEGACY_ARTIFACTS} If the material cannot be reached, write ${marker('NEEDS_INPUT', pair.taskId, 'note="..."')} and wait; that is never a P0.`);
    if (pair.round > 1 && pair.lastVerdict?.verb === 'REWORK') {
      lines.push(`Re-audit (round ${pair.round}): check only closure of the previous blocking classes (${formatTaskPairSeverityCounts(pair.lastVerdict.counts)}) plus regressions; do not raise new non-blocking items to REWORK.`);
    }
  } else {
    const next = pair.status === 'passed'
      ? `PASS received: commit locally in the worktree (never push any branch), report the worktree path and HEAD to Brain, then write ${marker('DONE', pair.taskId)}; Brain merges into dev and pushes dev.`
      : pair.status === 'awaiting_audit'
        ? `DONE without a PASS is not complete: send your validation to auditor ${pair.auditor} with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${readyMarker(pair)}.`
        : pair.status === 'rework'
          ? `Address the auditor's blocking findings for their whole class, resend your validation via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${marker('READY_FOR_AUDIT', pair.taskId)}.`
          : pair.auditor === 'none'
            ? `Continue the task; commit locally in the worktree (never push any branch), report the worktree path and HEAD to Brain, then write ${marker('DONE', pair.taskId)}; Brain merges into dev and pushes dev.`
            : `Continue the task. When ready, send your validation to auditor ${pair.auditor} with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${readyMarker(pair)}.`;
    lines.push(`Idle with no progress. ${next} If stuck write ${marker('BLOCKED', pair.taskId, 'note="..."')}. ${NO_LEGACY_ARTIFACTS}`);
    lines.push(TASK_PAIR_INTERSESSION_SEND_RULE);
  }
  if (unresolvedHint) lines.push(unresolvedHint);
  lines.push(contracts(pair.blocking));
  return lines.join('\n');
}

export function buildAuditorHandoffMessage(pair: TaskPairState): string {
  const previous = pair.lastVerdict ? ` Previous verdict: ${pair.lastVerdict.verb} (${formatTaskPairSeverityCounts(pair.lastVerdict.counts)}).` : '';
  const where = materialLine(pair.material);
  return [
    header(pair),
    `You are now the auditor of this task for executor ${pair.executor} (round ${Math.max(1, pair.round)}; blocking=${pair.blocking.join(',')}).${previous}`,
    `The material is the executor's workspace named on READY_FOR_AUDIT (a worktree at a head, or a task-directory path; relayed to you), plus the validation they send you. Judge it by ${AUDIT_CONVERGENCE_CONTRACT_ID}, then submit pair_verdict ONCE with structured findings (or, only if pair_verdict is unavailable, write ${marker('PASS', pair.taskId, `blocking=${pair.blocking.join(',')}`)} or ${marker('REWORK', pair.taskId, `blocking=${pair.blocking.join(',')} p0=<n> ...`)} with findings in your final reply); do not send a duplicate send_im_message copy to ${pair.executor}, and do not repeat findings in your final reply after calling pair_verdict.`,
    TASK_PAIR_AUDITOR_AUTHORITY_RULE,
    TASK_PAIR_AUDITOR_PROPOSAL_RULE,
    TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE,
    TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
    TASK_PAIR_VALIDATION_REPORT_RULE,
    TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    blockingSummaryLine(pair),
    TASK_PAIR_IDENTITY_HANDOFF_RULE,
    ...(where ? [where] : []),
    `${NO_LEGACY_ARTIFACTS} If the material cannot be reached, write ${marker('NEEDS_INPUT', pair.taskId, 'note="..."')} and wait; that is never a P0.`,
    contracts(pair.blocking),
  ].join('\n');
}

/** An audit round opened: exactly where the material is, resolved by the daemon. */
/** How to review a non-git pair: the clone's comparison and per-file diff (cow), or the listed files in the project itself (in-place). */
function nonGitReviewLines(material: ResolvedTaskPairMaterial): string[] {
  if (material.nonGit?.mode === 'cow') {
    const review = material.review;
    const list = review?.changes.length ? review.changes.map((change) => `${change.kind} ${change.path}`).join('; ') : 'none: the clone is unchanged';
    return [
      `Material: copy-on-write CLONE ${material.path} of the project ${material.nonGit.projectRoot} (not a git repository: there is no HEAD or base). Changed files, computed by the daemon by comparing the clone with the manifest taken when it was cloned: ${list}.`,
      ...(review?.summaries.length ? [`Not shown as text: ${review.summaries.join('; ')}.`] : []),
      ...(review?.diff ? [`Per-file diff, clone vs the project original${review.diffTruncated ? ` (cut; the whole diff is in ${review.diffFile})` : review.diffFile ? ` (also in ${review.diffFile})` : ''}:`, '```diff', review.diff.replace(/```/g, "'''"), '```'] : []),
    ];
  }
  if (material.nonGit?.mode === 'in_place') {
    return [
      `Material: the project directory ${material.nonGit.projectRoot}, edited IN PLACE (it is not a git repository and could not be cloned, so there is no HEAD, base or diff). Review the changed files where they are.`,
      material.files ? `Changed files stated by the executor: ${material.files}.` : 'The executor did not list the changed files: ask for the list before judging.',
    ];
  }
  return [];
}

export function buildAuditRequestMessage(pair: TaskPairState, material: ResolvedTaskPairMaterial, warning?: string): string {
  if (material.nonGit) {
    return [
      header(pair),
      TASK_PAIR_TITLE_RULE,
      `Audit request, round ${Math.max(1, pair.round)}, from executor ${pair.executor} (blocking=${pair.blocking.join(',')}).`,
      ...nonGitReviewLines(material),
      ...(warning ? [warning] : []),
      `Their validation (full suites for code) comes from them via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool. Judge by ${AUDIT_CONVERGENCE_CONTRACT_ID}, then submit pair_verdict ONCE with structured findings (or, only if pair_verdict is unavailable, write ${marker('PASS', pair.taskId, `blocking=${pair.blocking.join(',')}`)} or ${marker('REWORK', pair.taskId, `blocking=${pair.blocking.join(',')} p0=<n> ...`)} with findings in your final reply); do not send a duplicate send_im_message copy to ${pair.executor} (the daemon relays verdict findings automatically), and do not repeat findings in your final reply after calling pair_verdict.`,
      TASK_PAIR_AUDITOR_AUTHORITY_RULE,
      TASK_PAIR_AUDITOR_PROPOSAL_RULE,
      TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE,
      TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
      TASK_PAIR_VALIDATION_REPORT_RULE,
      TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE,
      TASK_PAIR_INTERSESSION_SEND_RULE,
      `${NO_LEGACY_ARTIFACTS} If the material cannot be reached (executor limited/offline, workspace unreadable), write ${marker('NEEDS_INPUT', pair.taskId, 'note="..."')} and wait; that is never a P0 or REWORK.`,
      contracts(pair.blocking),
    ].join('\n');
  }
  const where = materialLine(material)
    ?? `Material: the executor did not name a workspace and none could be resolved; ask ${pair.executor} for its worktree path and head, or its task-directory path.`;
  return [
    header(pair),
    TASK_PAIR_TITLE_RULE,
    `Audit request, round ${Math.max(1, pair.round)}, from executor ${pair.executor} (blocking=${pair.blocking.join(',')}).`,
    `${where}${material.source === 'workspace' ? ' (resolved by the daemon from the executor session)' : ''}`,
    ...(warning ? [warning] : []),
    `Their validation (full suites for code) comes from them via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool. Judge by ${AUDIT_CONVERGENCE_CONTRACT_ID}, then submit pair_verdict ONCE with structured findings (or, only if pair_verdict is unavailable, write ${marker('PASS', pair.taskId, `blocking=${pair.blocking.join(',')}`)} or ${marker('REWORK', pair.taskId, `blocking=${pair.blocking.join(',')} p0=<n> ...`)} with findings in your final reply); do not send a duplicate send_im_message copy to ${pair.executor} (the daemon relays verdict findings automatically), and do not repeat findings in your final reply after calling pair_verdict.`,
    TASK_PAIR_AUDITOR_AUTHORITY_RULE,
    TASK_PAIR_AUDITOR_PROPOSAL_RULE,
    TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE,
    TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
    TASK_PAIR_VALIDATION_REPORT_RULE,
    TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    `${NO_LEGACY_ARTIFACTS} If the material cannot be reached (executor limited/offline, workspace unreadable), write ${marker('NEEDS_INPUT', pair.taskId, 'note="..."')} and wait; that is never a P0 or REWORK.`,
    contracts(pair.blocking),
  ].join('\n');
}

/**
 * Sent to the executor when Brain opens a pair (DISPATCH marker or a plain
 * dispatch) -- every path OTHER than the queue runner's own auto-dispatch
 * (scheduler.ts sends `${pair.brief}${trailer}` directly there). Without the
 * stored brief here too, a DISPATCH on an already-queued pair, a REASSIGN of
 * the executor, or a re-dispatch of a cancelled/done pair left the executor
 * with only the title and boilerplate -- the actual brief Brain wrote never
 * reached them (owner report, tsk_cd_upgrade_starvation: QUEUE with a brief,
 * then REASSIGN, then DISPATCH named windows -- brief never arrived).
 */
export function buildExecutorPairBrief(pair: TaskPairState): string {
  const auditor = pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? `auditor ${pair.auditor}` : pair.auditor === TASK_PAIR_NO_AUDITOR ? 'no auditor' : 'an auditor the daemon is assigning';
  return [
    header(pair),
    TASK_PAIR_TITLE_RULE,
    ...(pair.brief ? [pair.brief] : []),
    TASK_PAIR_CHECKLIST_RULE,
    `You are the executor of this task pair, with ${auditor}. Write ${marker('STARTED', pair.taskId)} when you begin.`,
    blockingSummaryLine(pair),
    workplaceLine(pair),
    pair.auditor === TASK_PAIR_NO_AUDITOR
      ? `No audit window for this pair -- do proportionate self-validation instead (full suites for code), then commit locally in the worktree (never push any branch). Report straight to Brain in the same closing reply as your ${marker('DONE', pair.taskId)}: what changed, your worktree path and HEAD (or file paths for non-code work), and your validation result. Brain merges commits into dev and pushes dev; the daemon relays that reply to Brain as the completion notice, so write it as if Brain will read only that.`
      : `When done, send the auditor your validation (full suites for code) with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool and write ${readyMarker(pair)}; the daemon relays that to the auditor. ${afterPassLine(pair)}`,
    TASK_PAIR_WORKSPACE_RULES,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    TASK_PAIR_VALIDATION_REPORT_RULE,
    TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE,
    NO_LEGACY_ARTIFACTS,
    TASK_PAIR_IDENTITY_HANDOFF_RULE,
    TASK_PAIR_ASK_DONT_JUST_REPLY_RULE,
    TASK_PAIR_AUDITOR_PROPOSAL_RULE,
    TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
    contracts(pair.blocking),
  ].join('\n');
}

/** Brain, once per pair: which way a non-git project is handled, and why not the ones before it. */
export function buildNonGitModeLine(pair: TaskPairState, nonGit: NonNullable<NonNullable<TaskPairState['workspace']>['nonGit']>): string | undefined {
  const header0 = header(pair);
  if (nonGit.mode === 'git_init' || nonGit.mode === 'plain_dir') return undefined; // git_init: the repo-created notice is sent once, when it is made; plain_dir: the container notice
  const why = nonGit.fallbackReason ? ` (a local git repo was not used: ${nonGit.fallbackReason})` : '';
  if (nonGit.mode === 'cow') {
    const clone = nonGit.clone;
    return `${header0} Non-git project ${nonGit.projectRoot}${why}: the pair works on a copy-on-write clone${clone ? ` (${clone.files} files, ${Math.round(clone.logicalBytes / 1024 / 1024)} MiB logical, cloned in ${clone.ms} ms${clone.extraDiskBytes !== undefined ? `, extra disk used about ${Math.round(clone.extraDiskBytes / 1024)} KiB` : ''})` : ''}. Changes are copied back to the project at DONE; conflicts are refused and reported, overwritten files are backed up.`;
  }
  return `${header0} Non-git project ${nonGit.projectRoot}${why}: NO isolated copy could be made, so the pair edits the project directory in place (no undo). Pairs on this project run one at a time; pass parallel=true on DISPATCH to override.`;
}

/** Brain: how bringing a non-git pair's work into the project went. */
export function buildNonGitFinishLine(pair: TaskPairState, mode: 'git_init' | 'cow', outcome: { status: 'applied' | 'noop' | 'conflict' | 'failed'; files: string[]; detail?: string }): string {
  const root = pair.workspace?.nonGit?.projectRoot ?? 'the project';
  const shown = outcome.files.slice(0, 12).join(', ') + (outcome.files.length > 12 ? `, +${outcome.files.length - 12} more` : '');
  const how = mode === 'git_init' ? 'merge of the pair branch into the project' : 'copy-back of the clone into the project';
  if (outcome.status === 'applied') return `${header(pair)} DONE: ${how} succeeded${outcome.detail ? ` (${outcome.detail})` : ''}: ${outcome.files.length} file(s) in ${root}${shown ? `: ${shown}` : ''}.${mode === 'cow' ? ' Every overwritten or deleted project file is backed up in the task directory and can be restored.' : ''}`;
  if (outcome.status === 'noop') return `${header(pair)} DONE: nothing to bring into ${root}${outcome.detail ? ` (${outcome.detail})` : ''}.`;
  if (outcome.status === 'conflict') {
    return `${header(pair)} DONE, but the ${how} was REFUSED and nothing was written: ${mode === 'git_init' ? 'the project has uncommitted edits in (or staged changes touching) files the pair changed, or the commits conflict' : 'these project files changed since the clone was made, or are in the way'}: ${shown}. Nothing in ${root} was overwritten. Resolve it (commit or move your edits, or redo the change on the current files); the daemon retries hourly and tells you when it lands. The pair's work is kept in ${pair.workspace?.path}.`;
  }
  return `${header(pair)} DONE, but the ${how} FAILED${outcome.detail ? `: ${outcome.detail}` : ''}. The pair's work is kept in ${pair.workspace?.path}; the daemon retries hourly.`;
}

/** What happens after PASS, for the executor's closing instruction. */
function afterPassLine(pair: TaskPairState): string {
  if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE) {
    return `After their PASS, report to Brain in your closing reply (what you did, what you found, the evidence) and write ${marker('DONE', pair.taskId)}; this pair has no workspace, so there is nothing to commit and no output= to copy.`;
  }
  const nonGit = pair.workspace?.nonGit;
  const done = marker('DONE', pair.taskId);
  if (nonGit?.mode === 'git_init') return `After their PASS, commit locally in the worktree (never push any branch) and write ${done}; the daemon merges your branch into the project (refusing any file with uncommitted user edits) and tells Brain.`;
  if (nonGit?.mode === 'cow') return `After their PASS, write ${done}; the daemon copies your changed files back into the project (conflicts refused and reported, overwritten files backed up).`;
  if (nonGit?.mode === 'in_place') return `After their PASS, write ${done}; your edits are already in the project, so report the changed files to Brain in the same reply.`;
  return `After their PASS, commit locally in the worktree (never push any branch), report the worktree path and HEAD to Brain, and write ${done}; Brain merges into dev and pushes dev.`;
}

/**
 * Where the executor works: the workspace the daemon created for the pair (a
 * worktree or a task directory), or, if none could be created, its own.
 */
function upstreamDependencyNote(pair: TaskPairState): string {
  const sources = pair.scheduling?.resolvedDependencySources ?? [];
  const depBase = pair.scheduling?.resolvedDependencyBase;
  const workspace = pair.workspace;
  if (workspace?.kind === 'worktree' && workspace.base && depBase && sameTaskPairCommit(workspace.base, depBase)) {
    const matching = sources.find((src) => src.head && sameTaskPairCommit(src.head, depBase));
    const label = matching ? `${matching.taskId}` : 'dependency';
    return ` Workspace stacked on upstream ${label} (${depBase.slice(0, 12)}); base=${workspace.base}.`;
  }
  if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE || pair.workspaceKind === 'dir' || workspace?.kind === 'dir') {
    const useful = sources.filter((src) => !src.dismissed && (src.head || src.worktree));
    if (useful.length === 0) return '';
    const summary = useful.map((src) => {
      const parts = [
        src.head ? `head=${src.head}` : undefined,
        src.worktree ? `worktree=${src.worktree}` : undefined,
        src.integrated === false ? 'unintegrated' : src.integrated === true ? 'integrated' : undefined,
      ].filter(Boolean).join(', ');
      return `${src.taskId} (${parts})`;
    }).join('; ');
    return ` Upstream references: ${summary}.`;
  }
  return '';
}

function workplaceLine(pair: TaskPairState): string {
  const upstreamNote = upstreamDependencyNote(pair);
  if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE) {
    return `This pair has NO workspace (Brain chose workspace=none): the daemon created no worktree and no directory. Work wherever the brief says (a remote machine, a service, a read-only inspection of the project); do not create a worktree, and keep scratch files in a temp directory outside the project main checkout. Send your validation report and evidence to the auditor with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool and write ${marker('READY_FOR_AUDIT', pair.taskId)} with no worktree, path or head: your report is the audit material.${upstreamNote}`;
  }
  const workspace = pair.workspace;
  const nonGit = workspace?.status === 'active' ? workspace.nonGit : undefined;
  if (workspace && nonGit?.mode === 'cow') {
    return `Work in the copy-on-write CLONE of the project the daemon made for this pair: ${workspace.path} (the project ${nonGit.projectRoot} is not a git repository, so there is no git here). Heavy directories such as node_modules were not cloned: install or link what you need. The project itself is not touched while you work: the daemon finds your changed files by comparing the clone with the manifest it took, sends the auditor a per-file diff against the original, and after PASS copies your changes back at DONE (any file the project changed meanwhile is refused and reported, never overwritten; overwritten files are backed up). Write READY_FOR_AUDIT with path=${workspace.path}. This absolute path is authoritative; never use cwd or write into ${nonGit.projectRoot}. On runtimes whose shell resets to the main checkout on each call, prefix every shell command with cd "${workspace.path}" && ... (or use git -C "${workspace.path}"), and file tools must use absolute paths under ${workspace.path}.`;
  }
  if (workspace && nonGit?.mode === 'in_place') {
    return `Work DIRECTLY in the project directory: ${nonGit.projectRoot}. It is not a git repository and this machine could not make it one or clone it (${nonGit.fallbackReason ?? 'no reason recorded'}), so there is no isolated copy and no undo: make deliberate edits and keep a list of every file you change. ${workspace.path} is only for scratch, evidence and deliverables. Write READY_FOR_AUDIT with path=${nonGit.projectRoot} files=<comma separated changed files>. Pairs on this project run one at a time unless Brain passed parallel=true.`;
  }
  if (workspace && workspace.status === 'active') {
    const latestHead = workspace.lastHead ?? pair.material?.head;
    const where = workspace.branch ? `on branch ${workspace.branch}` : 'detached';
    const revision = workspace.kind === 'worktree'
      ? `${where}, base ${workspace.base ?? pair.material?.base ?? 'unknown'}; latest head ${latestHead ?? 'unknown'}`
      : `base ${workspace.base ?? pair.material?.base ?? 'unknown'}; latest head ${latestHead ?? 'unknown'}`;
    const runtimeGuidance = ` On runtimes whose shell resets to the main checkout on each call, prefix every shell command with cd "${workspace.path}" && ... (or use git -C "${workspace.path}"), and file tools must use absolute paths under ${workspace.path}.`;
    const line = workspace.kind === 'dir'
      ? `Work in the task directory the daemon created for this pair: ${workspace.path} (${revision}). This absolute path is authoritative; never use cwd or the project main checkout. Write your results there.${runtimeGuidance}${upstreamNote}`
      : `Work in the worktree the daemon created for this pair: ${workspace.path} (${revision}; ${workspace.branch ? 'keep committing on that branch' : 'make a local branch there if useful'}, commit locally, never push any branch, report the worktree path plus HEAD, and let Brain merge into dev and push dev). This absolute path is authoritative; never use cwd or the project main checkout.${runtimeGuidance}${upstreamNote}`;
    const moved = workspace.previousPaths?.length
      ? ` The previous executor's worktree was moved here from ${workspace.previousPaths[workspace.previousPaths.length - 1]}; that old path no longer exists, and any material naming it now resolves to this path.`
      : '';
    const initNote = nonGit?.mode === 'git_init'
      ? ` ${nonGit.projectRoot} was not a git repository: IM.codes made it a LOCAL git repo (no remote, never push). Do not commit in ${nonGit.projectRoot} yourself; after PASS and DONE the daemon merges your branch into the project (it refuses any file the user has uncommitted edits in and tells Brain).`
      : '';
    const depsNote = workspace.kind === 'worktree'
      ? ' Matching node_modules may be symlinked from the main checkout; if you change dependencies, remove the symlink first (rm node_modules) before running npm install/ci so the main checkout is never mutated.'
      : '';
    return line + initNote + moved + depsNote + duplicateWorktreeWarning(workspace);
  }
  return `No workspace could be created for this pair: use your own git worktree under ~/.imcodes/worktrees for code in a git project, else a task directory under ~/.imcodes/${TASK_PAIR_WORKS_DIR}/<project>/${pair.taskId}/, and name it on READY_FOR_AUDIT.`;
}

/** Compact age for a wait reason: 45s, 12m, 3h. */
function formatWaitAge(ageMs: number): string {
  const age = Math.max(0, ageMs);
  return age < 60_000 ? `${Math.floor(age / 1_000)}s`
    : age < 3_600_000 ? `${Math.floor(age / 60_000)}m`
      : `${Math.floor(age / 3_600_000)}h`;
}

/**
 * The queue wait reason for a pair whose named session is held by another open
 * pair. The one wording: the scheduler's queue run and the participant-conflict
 * note on arrival both use it, so the reason cannot drift between them.
 */
export function buildHeldWaitReason(
  session: string,
  holder: { taskId: string; status: string; updatedAt: number } | undefined,
  now: number,
): string {
  return `waiting for ${session} (busy in ${holder?.taskId ?? 'another open pair'}${holder ? `, status ${holder.status}, age ${formatWaitAge(now - holder.updatedAt)}` : ''})`;
}

/** The participant that ran (or tried) a git write in the main checkout. */
export function buildMainCheckoutWriteParticipantNotice(
  hit: { taskId: string; verb: string; dir: string; root: string; command: string },
  blocked: boolean,
  workspace: string | undefined,
): string {
  return `[IM.codes task ${hit.taskId}] ${blocked ? 'REFUSED' : 'WARNING'}: \`git ${hit.verb}\` in the project's main checkout (${hit.dir}) while you hold this pair. ${blocked ? 'It did not run.' : 'It already ran: undo it now (tell Brain what changed) and do not repeat it.'} `
    + `The main checkout is Brain's integration space and the owner's checkout; a pair works only in its own workspace${workspace ? `: ${workspace}` : ''}. Read-only git there (status, log, diff, show) is fine. Command: ${hit.command}`;
}

/** Brain: a pair participant wrote git state in the main checkout. */
export function buildMainCheckoutWriteBrainLine(
  hit: { taskId: string; session: string; role: string; verb: string; dir: string; command: string },
  blocked: boolean,
): string {
  return `[IM.codes task ${hit.taskId}] ${hit.role} ${hit.session} ran \`git ${hit.verb}\` in the main checkout (${hit.dir}): ${blocked ? 'refused before it ran' : 'it ran; check the checkout (git status / reflog) before you merge'}. The participant was told at once. Command: ${hit.command}`;
}

/** Warning for a workspace that has other worktrees for the same task next to it. */
function duplicateWorktreeWarning(workspace: NonNullable<TaskPairState['workspace']>): string {
  if (!workspace.duplicatePaths?.length) return '';
  return ` WARNING: another worktree for this task exists at ${workspace.duplicatePaths.join(', ')}. It is NOT this pair's workspace: do not work, commit or audit there; if it holds changes you need, copy them into ${workspace.path} (read-only look with git -C is fine).`;
}

/** Executor/auditor: the worktree moved under the new executor (heartbeat-time move; a brief carries the path itself). */
export function buildWorkspaceMovedNotice(pair: TaskPairState, from: string, to: string, adopted: boolean): string {
  const head = pair.workspace?.lastHead ?? pair.material?.head;
  return `${header(pair)} The pair's worktree ${adopted ? 'is now' : 'was moved to'} ${to}${adopted ? ` (the previous location ${from} is gone)` : ` from ${from}`}. That is the single authoritative workspace${head ? ` (latest head ${head})` : ''}: branch, commits and uncommitted work are unchanged. Use ${to} from now on; any material naming the old path resolves to the new one.${pair.workspace ? duplicateWorktreeWarning(pair.workspace) : ''}`;
}

/** Brain (and the executor): another worktree for the same task exists next to the authoritative one. */
export function buildWorkspaceDuplicateNotice(pair: TaskPairState): string {
  const workspace = pair.workspace;
  return `${header(pair)} ${workspace ? `The authoritative worktree is ${workspace.path}.` : ''}${workspace ? duplicateWorktreeWarning(workspace) : ''} The daemon registered it and does not touch it; ask the executor to copy anything needed into the authoritative worktree, and remove the duplicate yourself once it holds nothing unsaved.`;
}

/** Brain: moving the worktree under the new executor failed; the old path stays authoritative. */
export function buildWorkspaceMoveFailedLine(pair: TaskPairState, detail: string): string {
  return `${header(pair)} The daemon could not move the worktree ${pair.workspace?.path ?? ''} under executor ${pair.executor ?? ''}: ${detail}. The recorded path stays authoritative and unchanged; the executor can keep using it.`;
}

/** What the daemon read from a kept worktree (read-only) so Brain can judge without opening it. */
export interface WorkspaceKeptDetail {
  now: number;
  /** Commits after the pair's base that no local or remote branch has (patch-equivalent copies count as integrated). */
  unintegratedCommits?: number;
  /** `<short sha> <subject>` of the worktree HEAD. */
  lastCommit?: string;
}

const DAY_MS = 24 * 60 * 60_000;

function endedAgo(pair: TaskPairState, now: number): string {
  const endedAt = pair.workspace?.endedAt ?? pair.updatedAt;
  const days = Math.max(0, Math.floor((now - endedAt) / DAY_MS));
  return days === 1 ? '1 day' : `${days} days`;
}

/**
 * Brain: a finished pair's worktree still held unsaved work at removal time, so it was kept. What to do with it is
 * Brain's call for each task: the options are listed, none is taken for it.
 */
export function buildWorkspaceKeptLine(pair: TaskPairState, reason: string, detail?: WorkspaceKeptDetail): string {
  const why = reason === 'unapplied' ? 'holds work that never reached the project (see the merge / copy-back notice)' : reason === 'unpushed' ? 'has commits not yet integrated into any branch' : reason === 'dirty' ? 'has uncommitted changes' : reason === 'untracked' ? 'has untracked files' : `could not be checked (${reason})`;
  const facts = [
    `status ${pair.status}`,
    detail ? `ended ${endedAgo(pair, detail.now)} ago` : undefined,
    detail?.unintegratedCommits !== undefined ? `${detail.unintegratedCommits} commit${detail.unintegratedCommits === 1 ? '' : 's'} not in any branch` : undefined,
    detail?.lastCommit ? `HEAD ${detail.lastCommit}` : undefined,
    pair.executor ? `executor ${pair.executor}` : undefined,
  ].filter(Boolean).join('; ');
  const path = pair.workspace?.path ?? '';
  return [
    `${header(pair)} Its worktree ${path} ${why}, so the daemon kept it instead of deleting it (${facts}). Whether it matters is your call for this task; you are told once.`,
    `Options: (a) integrate it yourself (cherry-pick the HEAD into dev) -- it is removed on a later sweep once every commit is in a branch; (b) have ${pair.executor ?? 'the executor'} commit locally what should survive and report its worktree plus HEAD; (c) discard it yourself after checking it holds nothing you need (git worktree remove); (d) leave it: it stays on disk and the daemon never deletes unsaved work.`,
    taskPairBrainEndedPairNote(pair.status === 'cancelled' ? 'cancelled' : 'done'),
  ].join('\n');
}

/** Brain: more kept workspaces exist than the daemon announces at once; one summary instead of one message each. */
export function buildWorkspaceKeptDigestLine(input: {
  deferred: ReadonlyArray<{ taskId: string; title?: string; reason: string; endedDays: number }>;
  announcedOpen: ReadonlyArray<{ taskId: string; title?: string }>;
  maxListed: number;
}): string {
  const line = (entry: { taskId: string; title?: string }, suffix = '') => `- ${entry.taskId}${entry.title ? ` "${entry.title}"` : ''}${suffix}`;
  const listed = input.deferred.slice(0, input.maxListed).map((entry) => line(entry, `: ${entry.reason}, ended ${entry.endedDays}d ago`));
  const more = input.deferred.length - listed.length;
  const open = input.announcedOpen.slice(0, input.maxListed).map((entry) => line(entry));
  return [
    `[IM.codes workspaces] ${input.deferred.length} more finished pair${input.deferred.length === 1 ? ' has' : 's have'} a worktree kept with unsaved work that the daemon has not announced one by one yet: you already have ${input.announcedOpen.length} announced workspace${input.announcedOpen.length === 1 ? '' : 's'} still open, and it will not queue more messages for you until some of them are resolved (integrated, committed by the executor, or discarded). Each is announced with its own options when its turn comes; nothing is deleted meanwhile.`,
    'Waiting:',
    ...listed,
    ...(more > 0 ? [`- ... and ${more} more`] : []),
    ...(open.length > 0 ? ['Announced and still open:', ...open, ...(input.announcedOpen.length > open.length ? [`- ... and ${input.announcedOpen.length - open.length} more`] : [])] : []),
    taskPairBrainEndedPairNote('mixed'),
  ].join('\n');
}

const OUTPUT_FAILURES: Record<string, string> = {
  no_workspace: 'the pair has no workspace to copy from',
  no_project: 'the project directory is unknown',
  missing: 'the named output does not exist in the workspace',
  outside_workspace: 'the named output is outside the workspace',
  outside_project: 'the destination is outside the project directory',
  exists: 'every destination name is taken',
  copy_failed: 'the copy failed',
};

/** Brain: DONE asked to keep a deliverable and it could not be copied. */
export function buildOutputFailedLine(pair: TaskPairState, reason: string): string {
  const output = pair.output ? `${pair.output.path}${pair.output.dest ? ` -> ${pair.output.dest}` : ''}` : '';
  return `${header(pair)} The deliverable ${output} was not copied into the project: ${OUTPUT_FAILURES[reason] ?? reason}. It stays in ${pair.workspace?.path ?? 'the workspace'} for 48 hours; copy it yourself or have the executor fix the path.`;
}

function readyMarker(pair: TaskPairState): string {
  if (pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE) return marker('READY_FOR_AUDIT', pair.taskId);
  const nonGit = pair.workspace?.nonGit;
  if (nonGit?.mode === 'cow' && pair.workspace) return marker('READY_FOR_AUDIT', pair.taskId, `path=${pair.workspace.path}`);
  if (nonGit?.mode === 'in_place') return marker('READY_FOR_AUDIT', pair.taskId, `path=${nonGit.projectRoot} files=<comma separated changed files>`);
  return pair.workspace?.kind === 'dir'
    ? marker('READY_FOR_AUDIT', pair.taskId, 'path=<the task directory or the result files>')
    : marker('READY_FOR_AUDIT', pair.taskId, 'worktree=<absolute path> head=<commit> base=<commit>');
}

export function buildExecutorResendMessage(pair: TaskPairState, previousAuditor: string | undefined): string {
  return [
    header(pair),
    `Your auditor changed${previousAuditor ? ` from ${previousAuditor}` : ''} to ${pair.auditor}. Resend your validation to ${pair.auditor} with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${readyMarker(pair)} if you have not already.`,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    contracts(pair.blocking),
  ].join('\n');
}

/** Sent to a new executor taking over an in-progress pair (e.g. the previous executor hit a provider limit). */
export function buildExecutorHandoffMessage(pair: TaskPairState, previousExecutor: string | undefined, reason: string): string {
  const auditor = pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? `, auditor ${pair.auditor}` : '';
  const next = pair.status === 'rework'
    ? `Address the auditor's blocking findings for their whole class, resend your validation via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool, then write ${marker('READY_FOR_AUDIT', pair.taskId)}.`
    : pair.status === 'in_audit' || pair.status === 'awaiting_audit'
      ? `The audit is already underway on your predecessor's material. If you need to change it materially, tell the auditor via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool and write ${marker('READY_FOR_AUDIT', pair.taskId)} again once it is updated.`
      : `Continue the task. When ready, send the auditor your validation (full suites for code) with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool and write ${readyMarker(pair)}.`;
  return [
    header(pair),
    `You are now the executor of this task${previousExecutor ? `, taking over from ${previousExecutor}` : ''} (${reason}). Round ${Math.max(1, pair.round)}, status ${pair.status}${auditor}.`,
    TASK_PAIR_TITLE_RULE,
    workplaceLine(pair),
    next,
    TASK_PAIR_WORKSPACE_RULES,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    TASK_PAIR_IDENTITY_HANDOFF_RULE,
    NO_LEGACY_ARTIFACTS,
    contracts(pair.blocking),
  ].join('\n');
}

export function buildDispatchTrailer(pair: TaskPairState): string {
  return [
    '',
    TASK_PAIR_TITLE_RULE,
    `[IM.codes task ${pair.taskId} · auditor: ${pair.auditor ?? 'none'}] Write ${marker('STARTED', pair.taskId)} when you begin and finish with ${readyMarker(pair)}; follow ${TASK_PAIR_CONTRACT_ID} and ${AUDIT_CONVERGENCE_CONTRACT_ID} (blocking=${pair.blocking.join(',')}). ${workplaceLine(pair)} ${TASK_PAIR_WORKSPACE_RULES} ${NO_LEGACY_ARTIFACTS}`,
    ...(pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE ? [workplaceLine(pair)] : []),
    TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE,
    TASK_PAIR_BRAIN_REPORTING_RULE,
    TASK_PAIR_CHECKLIST_RULE,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    TASK_PAIR_IDENTITY_HANDOFF_RULE,
    ...(pair.auditor && pair.auditor !== TASK_PAIR_NO_AUDITOR ? [TASK_PAIR_AUDITOR_PROPOSAL_RULE] : []),
  ].join('\n');
}

export function buildAuditorAssignmentMessage(pair: TaskPairState): string {
  return [
    header(pair),
    TASK_PAIR_TITLE_RULE,
    ...(pair.brief ? [pair.brief] : []),
    pair.workspaceKind === TASK_PAIR_WORKSPACE_NONE
      ? `You are the auditor of this task for executor ${pair.executor}. This pair has NO workspace (Brain chose workspace=none): there is no worktree, directory, HEAD or diff. On READY_FOR_AUDIT the material is the report and evidence the executor sends you with the IM.codes imcodes-memory MCP send_im_message (or send_message) tool; judge it by ${AUDIT_CONVERGENCE_CONTRACT_ID} (blocking=${pair.blocking.join(',')}), re-check what you can of the evidence it names, and submit pair_verdict ONCE with structured findings (or PASS/REWORK markers if pair_verdict is unavailable) without duplicating findings via send_im_message or repeating them in your final reply.`
      : `You are the auditor of this task for executor ${pair.executor}. On READY_FOR_AUDIT the daemon relays their workspace (worktree and head, or task-directory path), and they send you their validation via the IM.codes imcodes-memory MCP send_im_message (or send_message) tool; judge that by ${AUDIT_CONVERGENCE_CONTRACT_ID} (blocking=${pair.blocking.join(',')}) and submit pair_verdict ONCE with structured findings (or PASS/REWORK markers if pair_verdict is unavailable) without duplicating findings via send_im_message or repeating them in your final reply.`,
    TASK_PAIR_AUDITOR_AUTHORITY_RULE,
    TASK_PAIR_AUDITOR_PROPOSAL_RULE,
    TASK_PAIR_AUDITOR_VERDICT_FORMAT_RULE,
    TASK_PAIR_CONVERGENCE_CHECKPOINT_RULE,
    TASK_PAIR_VALIDATION_REPORT_RULE,
    TASK_PAIR_NO_INTERMEDIATE_BRAIN_UPDATES_RULE,
    TASK_PAIR_INTERSESSION_SEND_RULE,
    TASK_PAIR_CHECKLIST_RULE,
    blockingSummaryLine(pair),
    NO_LEGACY_ARTIFACTS,
    TASK_PAIR_IDENTITY_HANDOFF_RULE,
    TASK_PAIR_ASK_DONT_JUST_REPLY_RULE,
    contracts(pair.blocking),
    TASK_PAIR_PROJECT_PRECEDENCE_CLAUSE,
    TASK_PAIR_BRAIN_REPORTING_RULE,
  ].join('\n');
}

export function buildBrainLine(pair: TaskPairState, text: string): string {
  return `${header(pair)} ${text}`;
}

/**
 * Relayed to Brain when the executor writes DONE on a pair with no auditor:
 * there is no PASS to report instead, so this is the only completion notice
 * Brain gets and the daemon sends it without being asked, so Brain never has
 * to poll a no-auditor pair to learn it finished.
 */
export function buildNoAuditorDoneNotice(pair: TaskPairState, executorSummary: string): string {
  const summary = executorSummary.trim();
  return `${header(pair)} Executor ${pair.executor ?? '(unknown)'} reported DONE; no auditor was assigned. The pair is open and awaiting your decision. Accept with pair_close (taskId=${pair.taskId}, action=done, force=true), cancel with pair_close (action=cancel), or dispatch/brief/message more work to return it to working.${
    summary ? `\n\n${summary}` : ' (no summary text in the closing reply)'
  }\n${TASK_PAIR_BRAIN_CLOSE_REMINDER}`;
}

/**
 * Sent once when Brain's turn ended without deciding a pair that awaits its
 * decision (see brain-decision-followup.ts). Says plainly that a plain reply
 * is not an answer. It names the MCP tools only: a marker -- above all a
 * "nothing to do" one, which is not a marker at all -- is never taught here.
 */
export function buildBrainDecisionFollowUpMessage(pairs: readonly TaskPairState[]): string {
  const lines = pairs.map((pair) => (
    `- ${pair.taskId}${pair.title ? ` "${pair.title}"` : ''}: executor ${pair.executor ?? '-'} reported completion${pair.auditor === TASK_PAIR_NO_AUDITOR ? ' without an auditor' : ''}`
  ));
  return [
    `[IM.codes task pairs] Your last turn ended and ${pairs.length} pair(s) still await YOUR decision:`,
    ...lines,
    'Decide each now with the MCP tools: accept with pair_close action=done force=true, end it with pair_close action=cancel, or continue it with pair_next_round or pair_reassign (new work: pair_create). A plain text reply is NOT an answer for a pair that awaits your decision: it stays open and holds its slot.',
    TASK_PAIR_BRAIN_CLOSE_REMINDER,
    `[Contract: ${TASK_PAIR_CONTRACT_ID}]`,
  ].join('\n');
}

/**
 * Relayed to Brain the moment an audited pair PASSes (or, as a backstop if
 * that notice was somehow missed, again when it reaches DONE): owner report,
 * two PASSed pairs sat unintegrated for hours because Brain relied on the
 * executor remembering to say so. Exactly one per pair per round; whichever
 * transition catches it first (see service.ts's dedup).
 */
export function buildPassDoneNoticeMessage(pair: TaskPairState): string {
  const verdict = pair.lastVerdict;
  const verdictLine = verdict
    ? `Auditor ${pair.auditor} verdict: ${verdict.verb} (${formatTaskPairSeverityCounts(verdict.counts)}; blocking=${pair.blocking.join(',')}).`
    : `Auditor ${pair.auditor} verdict: PASS.`;
  const where = materialLine(pair.material);
  return [
    header(pair),
    `Audited pair ${pair.status === 'done' ? 'done' : 'passed'}: executor ${pair.executor ?? '-'}.`,
    verdictLine,
    ...(pair.workspace?.path ? [`Worktree: ${pair.workspace.path}.${pair.workspace.lastHead ? ` Head: ${pair.workspace.lastHead}.` : ''}`] : []),
    ...(where ? [where] : []),
    pairHasNoWorktree(pair)
      ? 'This pair has no worktree, so there is nothing to merge: read the executor\'s closing report and close the pair.'
      : 'Brain integrates the reported commit into dev, runs the proportionate Final-HEAD Pre-Push Gate on the exact combined HEAD being pushed (never reusing an older worktree run for other merged commits; judging combined blast radius and coupling for batched or substantial/high-risk merges without a magic n), and only then pushes dev; the executor never pushes any branch.',
    ...(pair.status === 'passed' ? [`More rounds planned? Call pair_next_round (taskId=${pair.taskId}, optional base=<commit>, optional note="...") on this pair instead of closing it: it returns to working with the same workspace and participants. A closed (DONE) pair cannot open another round.`] : []),
    // A done pair is already closed (the backstop report): only an open (passed) pair still has something to close.
    pair.status === 'done' ? taskPairBrainEndedPairNote('done') : TASK_PAIR_BRAIN_CLOSE_REMINDER,
  ].join('\n');
}

function formatDriftAge(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = minutes / 60;
  return hours < 48 ? `${hours.toFixed(1).replace(/\.0$/u, '')} h` : `${Math.round(hours / 24)} d`;
}

export interface IntegrationDriftLine {
  taskId: string;
  title?: string;
  head: string;
  worktree: string;
  ageMs: number;
  /** The integration ref the check started from (may be empty when the repository has none). */
  ref: string;
  missing: number;
  /** Short names of the branches the commits were looked for in, the integration ref first. */
  checked?: readonly string[];
  /** How many local and remote branches the repository has (0 = not known). */
  branchCount?: number;
}

function describeCheckedBranches(line: IntegrationDriftLine): string {
  const names = line.checked?.length ? line.checked : (line.ref ? [line.ref] : []);
  const listed = names.slice(0, TASK_PAIR_INTEGRATION_LISTED_BRANCHES);
  const total = Math.max(line.branchCount ?? 0, names.length);
  const more = total - listed.length;
  if (listed.length === 0) return `${total} branch${total === 1 ? '' : 'es'}`;
  return `${listed.join(', ')}${more > 0 ? ` and ${more} more branch${more === 1 ? '' : 'es'} by ancestry` : ''}`;
}

/**
 * The unintegrated-DONE reminder: ONE message per Brain, ONE line per finished pair whose commits are on no branch of the repository
 * (taskId, head, worktree, age, the branches that were checked). "Merged" means present on any local or remote branch, whichever
 * branch the project integrates on. Brain merges every PASSed pair (owner rule); dismiss one it will not merge.
 */
export function buildIntegrationDriftDigest(lines: readonly IntegrationDriftLine[]): string {
  const body = lines.map((line) => `- ${line.taskId}${line.title ? ` "${line.title}"` : ''}: head ${line.head.slice(0, 12)} (${line.missing} commit${line.missing === 1 ? '' : 's'} not found on any branch of this repository; checked ${describeCheckedBranches(line)}), worktree ${line.worktree}, finished ${formatDriftAge(line.ageMs)} ago`).join('\n');
  return `Finished pair${lines.length === 1 ? '' : 's'} not yet merged into this repository (cherry-picked equivalents on any branch count as merged):\n${body}\n`
    + `Merge ${lines.length === 1 ? 'it' : 'them'} (cherry-pick the PASSed head onto the branch you integrate on, run the proportionate Final-HEAD Pre-Push Gate on the exact combined HEAD being pushed without reusing older-worktree runs — judging combined blast radius and coupling for batched or substantial/high-risk merges without a magic n — then push that branch). ${taskPairBrainEndedPairNote(lines.length === 1 ? 'done' : 'mixed')}`;
}

const STALE_STAGE_LABEL = { ready: 'READY_FOR_AUDIT', pass: 'PASS' } as const;
const STALE_STAGE_DEADLINE = { ready: 'before audit', pass: 'before the final round' } as const;

export interface StaleBaseOverlapFile { path: string; kind: 'modified' | 'deleted' | 'added'; subjects: string[] }

/** What the stale-base warning reports: how far behind the base is, and/or the files the integration ref changed that the pair changed too. */
export interface StaleBaseReport {
  ref: string;
  behind: number;
  ageMs: number;
  /** The base is more than the commit/age limit behind. */
  stale: boolean;
  overlap?: { total: number; files: StaleBaseOverlapFile[] };
}

function describeStaleBase(head: string, stale: StaleBaseReport): string {
  const parts: string[] = [];
  if (stale.stale) parts.push(`head ${head.slice(0, 12)} builds on a base ${stale.behind} commit${stale.behind === 1 ? '' : 's'} (${formatDriftAge(stale.ageMs)}) behind ${stale.ref}`);
  if (stale.overlap) {
    const { files, total } = stale.overlap;
    const listed = files.map((file) => {
      const kind = file.kind === 'modified' ? '' : ` [${file.kind} in ${stale.ref}]`;
      const why = file.subjects.length ? ` <- ${file.subjects.map((subject) => `"${subject.length > 80 ? `${subject.slice(0, 77)}...` : subject}"`).join('; ')}` : '';
      return `${file.path}${kind}${why}`;
    });
    parts.push(`${stale.ref} changed ${total} of the files head ${head.slice(0, 12)} changed since its base (${stale.behind} commit${stale.behind === 1 ? '' : 's'} behind): ${listed.join(' | ')}${total > files.length ? ` | +${total - files.length} more` : ''}`);
  }
  return parts.join('. ');
}

export function buildStaleBaseExecutorNotice(pair: TaskPairState, head: string, stale: StaleBaseReport, stage: 'ready' | 'pass'): string {
  return `${header(pair)} At ${STALE_STAGE_LABEL[stage]}: ${describeStaleBase(head, stale)}. Rebase onto ${stale.ref} ${STALE_STAGE_DEADLINE[stage]}, re-run the affected tests and send a new READY_FOR_AUDIT with the new head. This is a warning, not a gate.`;
}

export function buildStaleBaseBrainLine(pair: TaskPairState, head: string, stale: StaleBaseReport, stage: 'ready' | 'pass'): string {
  return `${header(pair)} At ${STALE_STAGE_LABEL[stage]}: ${describeStaleBase(head, stale)}; executor ${pair.executor ?? '-'} was told to rebase ${STALE_STAGE_DEADLINE[stage]} (a warning, not a gate).`;
}
