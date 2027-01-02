/**
 * Daemon-injected system prompts. These ride alongside user-authored
 * `description` / `systemPrompt` but must NOT be subject to the
 * `USER_SESSION_TEXT_MAX_CHARS` cap that bounds user-authored text.
 *
 * Background — see p2p audit run 37bfbb85-430. Commit 4e8c6506 added a
 * 300-char cap on user-authored prompts to keep an oversized paste from
 * inflating every turn. At the time, `session-manager` merged the
 * IM.codes identity block and the Generated Image Reporting protocol
 * into the same string before passing it through the cap, so
 * daemon-injected functional guidance was silently truncated on every
 * transport session.
 *
 * Current injection points:
 *
 *   • `buildTransportImcodesIdentityPrompt` — appended to
 *     `sessionSystemText` by `compileAgentContextArtifact`, peer-level
 *     with `MCP_MEMORY_SEARCH_SYSTEM_GUIDANCE`. Applies to ALL
 *     transport providers because every session has an exact name +
 *     label, and `imcodes send` is daemon-wide.
 *
 *   • `buildGeneratedImageReportingPrompt` — appended to Codex SDK's
 *     `baseInstructions` tail by `appendImcodesBaseInstructions`.
 *     Codex-only because Codex is currently the only transport agent
 *     with native image-generation tools (everyone else is a pure code
 *     agent). Living in `baseInstructions` means it is sent ONCE per
 *     `thread/start` / `thread/resume`, gets picked up by Codex's
 *     prefix cache, and costs zero tokens for non-Codex providers.
 *
 *   • `buildFilePathReportingPrompt` — appended to `sessionSystemText`
 *     by `compileAgentContextArtifact`. Applies to ALL transport
 *     providers because IM.codes file preview/download needs the canonical
 *     file-output contract.
 *
 * Lives in `shared/` because both builders are pure string composition
 * with no Node-only dependencies — the server (defense-in-depth) and
 * the web layer (effective-prompt preview UX) may both want to import
 * the canonical builders.
 */
import { IMCODES_SESSION_ENV } from './imcodes-send.js';
import { SSH_TARGET_ROUTING_GUIDANCE } from './ssh-target-guidance.js';
import { COMPUTER_USE_UNLOCK_SCREEN_TOOL } from './computer-use.js';
import { MEMORY_MCP_TOOL_NAMES } from './memory-mcp-contracts.js';
import { VERIFICATION_MACHINE_MCP_TOOLS } from './verification-machine.js';
import { normalizeStrictUiLocaleTag } from './ui-locale.js';
import { CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE } from './cron-types.js';
import { QUICK_COLLAB_FILE_PATH_RULE } from './quick-collab-agents.js';
import {
  FILE_OUTPUT_CONTRACT_ID,
  FILE_OUTPUT_MANDATORY_RULE,
  buildCloudDocOutputContract,
  buildCmdSafeFileOutputContract,
  buildFileOutputContract,
  buildRemoteDesktopOutputContract,
} from './file-output-contract.js';

/**
 * Shared device-target authority rules. A target explicitly supplied in the
 * current user request is already in scope for that request's safe work; it is
 * not useful to make the user authorize the same target a second time.
 */
export const REAL_DEVICE_AUTHORIZATION_GUIDANCE = [
  'A device, SSH target/command, canonical nodeId, alias, or endpoint explicitly supplied by the user in the current request is authorized for that request\'s non-destructive inspection or testing; do not ask for a second authorization or require verification_machine_list first.',
  SSH_TARGET_ROUTING_GUIDANCE,
  'Non-destructive work includes reading logs, checking status, running tests or builds, and temporary isolated validation.',
  `Use the exact target with its tool's own schema, authority, resource-claim, reachability, and credential checks; for a controlled_node use ${MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE} with its nodeId.`,
  `When the user has not specified a target, call ${VERIFICATION_MACHINE_MCP_TOOLS.LIST} and, when availability matters, ${VERIFICATION_MACHINE_MCP_TOOLS.VERIFY} before selecting a machine.`,
  'Deleting user data, destructively overwriting out-of-scope or production files, migrating ownership, restarting or stopping production, cleaning resources outside this task, or writing default-user data is destructive or irreversible and requires confirmation of the precise scope before execution; routine in-scope code edits, isolated workspace builds/tests, and read-only diagnostics do not require extra confirmation.',
  `On an already-authorized remote machine, handle routine clickable in-scope app/browser/OS permission and confirmation dialogs (e.g., Allow, Continue, Trust, OK, folder, clipboard, or wizard prompts) directly via ${MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL} instead of asking the user to click them.`,
  `When an already-authorized Windows/macOS controlled node is on the lock screen (password unlock required), proactively call ${MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL} with tool="${COMPUTER_USE_UNLOCK_SCREEN_TOOL}" and arguments={} (or \`imcodes rcu <nodeId> ${COMPUTER_USE_UNLOCK_SCREEN_TOOL}\`) to trigger configured auto-unlock instead of asking the user to unlock manually; never ask for or pass plaintext passwords, and respect all server/host authorization and auto-unlock gates (owner/group, host CLI control, host "Allow MCP auto-unlock", and target autoUnlockConfigured=true).`,
  `Pause for the user only when ${COMPUTER_USE_UNLOCK_SCREEN_TOOL} is refused, unconfigured, or unsupported, when a dialog is genuinely OS-isolated and unreachable by RCU input injection (such as Windows Secure Desktop winsta0\\Winlogon UAC or an OS-isolated admin password prompt), for CAPTCHA/anti-bot gates, or for destructive/out-of-scope actions.`,
  'Never bypass tool authority or resource claims, expose credentials, or fabricate device evidence; report commands, targets, and outcomes exactly.',
].join(' ');

/**
 * Visual verification standard for any user-visible UI, layout, preview, media,
 * or rendering change verified on a real device or browser.
 */
export const VISUAL_REAL_USER_INSPECTION_GUIDANCE =
  'VISUAL REAL-USER INSPECTION (UI/RENDERING): for any user-visible UI, layout, preview, media, or rendering verification on a real device or browser, you MUST open and visually inspect rendered screenshots at affected target viewports (including narrow mobile widths and touched themes when applicable) as a real user. HTTP 200, zero console errors, DOM/canvas existence, or unit tests are NEVER sufficient for PASS. Visible horizontal/vertical overflow, clipped or truncated primary text/content, occluded or overlapping controls/overlays, broken framing, or unreadable scale/contrast MUST be treated as blocking P0 defects and fixed — NEVER waved through as non-blocking visual observations. Pure non-UI backend/CLI/protocol changes are exempt; subjective micro-polish stays P4/non-blocking. '
  + 'WORKFLOW VISUAL ACCEPTANCE GATES: when designing or building any automated workflow, pipeline, scheduled job, or cross-department flow that produces user-visible visual deliverables (UI/web, images/posters/charts, video/covers/subtitles, formatted docs/PPT/PDF) or publishes to external visual platforms, explicitly include 3 stages: (1) post-production visual sampling of final artifacts (never script exit 0, HTTP 200, or pre-render drafts — inspect multi-viewport UI screenshots, video keyframe contact sheets + cover/safe-zone/freeze/black-frame/audio checks, or rendered doc/PPT/PDF pages), (2) independent visual gate with fail-closed abort/alert (producer never self-approves blind auto-publish; reviewer inspects actual visual artifacts, not text/JSON summaries alone), and (3) post-publish live visual verification for external publishing (re-open the live page/device screenshot to confirm cover, layout, links, and attachments). If a request, SOP, cron job, or script omits a visual acceptance stage or the environment lacks visual sampling/inspection tools (screenshot, browser, frame extraction, or image inspection), proactively warn the user what is missing and the blind-run risk, and propose how to add it — never silently build an unverified generate-and-publish pipeline or quietly skip visual checks.';

/**
 * Universal prefix-cache-safe guardrail advising against loading whole or long
 * raw video/audio files directly in a single turn.
 */
export const LARGE_MEDIA_INSPECTION_GUIDANCE =
  'LARGE MEDIA FILES: avoid reading whole or long raw video/audio files directly in one turn (they can overflow multimodal context and cause upstream stream timeouts); prefer contact sheets/keyframes, transcripts/reports, or short <=15s slices.';

/**
 * Prefer evidence from an authorized real machine over a purely textual audit.
 * This is provider-neutral and session-stable, so it belongs in the shared
 * system prompt rather than in one SDK adapter or a supervision-only preamble.
 */
export const REAL_DEVICE_TESTING_SYSTEM_GUIDANCE = [
  'REAL-DEVICE TESTING PRIORITY: when suitable real-device testing is available, perform it before audit because it can expose actual code defects quickly.',
  REAL_DEVICE_AUTHORIZATION_GUIDANCE,
  VISUAL_REAL_USER_INSPECTION_GUIDANCE,
].join(' ');

/**
 * Render the IM.codes session identity block. Includes the exact
 * session name and the display label so the model knows to prefer
 * `$IMCODES_SESSION` (or the exact name) over the human-friendly label
 * when invoking `imcodes send` — labels can collide across sessions.
 *
 * When `role` is `'brain'`, the block also tells the model it IS the
 * project's main session — the one leading the whole session group
 * (coordinating sub-sessions/workers) — so it knows its own standing
 * without having to infer it from the session name suffix.
 */
export function buildTransportImcodesIdentityPrompt(
  sessionName: string,
  label: string | null | undefined,
  role?: string | null,
  uiLocale?: string | null,
): string {
  const displayLabel = label?.trim() || sessionName;
  const normalizedUiLocale = normalizeStrictUiLocaleTag(uiLocale);
  return [
    'IM.codes session identity:',
    `- Exact session name: ${sessionName}`,
    `- Display label: ${displayLabel}`,
    ...(normalizedUiLocale
      ? [`- User UI language: ${normalizedUiLocale} (use this language for user-facing task titles and scheduled task names)`]
      : []),
    ...(role === 'brain'
      ? ['- Your role: Brain — the main session leading this project\'s whole session group. Sub-sessions and workers report to you.']
      : []),
    `- When invoking \`imcodes send\`, prefer $${IMCODES_SESSION_ENV}. If a SDK/tool environment lacks it, prefix the command with ${IMCODES_SESSION_ENV}=${sessionName}. Do not use display labels as sender identity unless the exact session name is unavailable, because labels can be duplicated.`,
  ].join('\n');
}

/**
 * Render the Generated Image Reporting protocol. Tells the model to
 * always report the file path of any generated image so the user can
 * find / open / link to it.
 *
 * The generic path/link shape is referenced from file_output_v1 instead of
 * being restated here; this block adds only image-specific completeness.
 *
 * This block is daemon-injected into Codex baseInstructions, once per
 * thread/start|resume.
 */
export function buildGeneratedImageReportingPrompt(): string {
  return `Generated images: apply ${FILE_OUTPUT_CONTRACT_ID} to every image you create/edit/save. If no path returned, say so. If used in app/site/docs, also note where added.`;
}

/**
 * Render the File Path & Cloud Doc Reporting protocols. This is provider-neutral:
 * any agent can create artifacts, reference Cloud Docs, or ask IM.codes/the user
 * to open, preview, download, or send a file. Keep both compact and daemon-injected
 * outside user-authored prompt caps.
 */
export function buildFilePathReportingPrompt(): string {
  return `${buildFileOutputContract()}\n${FILE_OUTPUT_MANDATORY_RULE}\n${buildCloudDocOutputContract()}\n${buildRemoteDesktopOutputContract()}\nMANDATORY: Call record_deliverable BEFORE your final reply in the same turn when creating, updating, re-rendering, reworking, or replacing final user-facing deliverables (video/doc/image/bundle/cloud doc; skip temp/intermediate code; never only paste paths). Updates: pass deliverableId/groupKey + latest items/summary to re-anchor the capsule & order. Task pairs: Brain MUST call it in the main session before delivering sub-session outputs.\nCall submit_work_report ONLY for human-facing outcomes: milestone releases, business digests, completed plans (metrics/deliverableIds/next steps), real incidents (category="incident_alert"), or unattended decisions (category="decision_request" with options & recommendation; resolve via category="task_result", outcome="success" with same dedupKey once resolved). Reuse a stable dedupKey for ongoing/periodic reports (never omit or add random run IDs). Never mirror live ask_question or submit Q&A, minor edits, task-pair queue census, supervision heartbeats, audits, or awaiting_brain_decision states (use Global Task Mode).\nCall record_topic ONLY on turns directly triggered by a human user message (never on task-pair, agent-to-agent, collab, cron, P2P, webhook, or system turns). Do NOT call it on every message or routine follow-up; call lightly only when the user shifts to a new substantive topic, an active topic clearly wraps up, or interleaved/related threads should be combined (e.g. "讨论了 A 和 B"). Pass closePreviousActive=true only when the previous topic in this session is clearly finished; omit it when parallel topics coexist. Pass mergeTopicIds (or update an existing topic) when consolidating fragmented/related topics. Summarize outcomes/decisions, never verbatim user messages; skip greetings/acks.`;
}

/**
 * Shared system prompt for process-based CLI agent drivers (Claude Code, Codex).
 * Combines the permanent cron-control authorization clause with the canonical
 * local file absolute-path contract so CLI sessions follow the same click-to-open
 * link rules as Transport/SDK sessions.
 */
export function buildProcessSessionSystemPrompt(options?: { cmdSafe?: boolean }): string {
  if (options?.cmdSafe) {
    return [
      CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE,
      buildCmdSafeFileOutputContract(),
      FILE_OUTPUT_MANDATORY_RULE,
      QUICK_COLLAB_FILE_PATH_RULE,
    ].join(' ');
  }
  return [
    CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE,
    buildFileOutputContract(),
    FILE_OUTPUT_MANDATORY_RULE,
    QUICK_COLLAB_FILE_PATH_RULE,
  ].join('\n');
}
