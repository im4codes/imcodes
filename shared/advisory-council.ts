/**
 * Shared contract for Advisory Council (0-5 pinned heterogeneous advisors per Brain session).
 *
 * Advisors are NOT read-only sandboxed sub-sessions: they reuse `transportConfig.pinned === true`
 * (`shared/subsession-pin.ts`) so Task Pairs and execution pools skip them automatically while
 * keeping full inspection and verification tools available, plus lightweight `transportConfig.advisor`
 * metadata and an independent `session`-scoped role identity.
 */

import { SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY, isSubSessionPinned } from './subsession-pin.js';
import {
  isAdvisoryDriftWatchdogMode,
  type AdvisoryDriftWatchdogMode,
  type EffectiveDriftWatchdogState,
} from './advisory-council-drift.js';
import {
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  sanitizeCouncilSharedIdentity,
} from './advisory-council-identity.js';

export {
  ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS,
  ADVISORY_COUNCIL_SHARED_IDENTITY_MAX_CHARS,
  IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_END,
  IMCODES_ADVISOR_INDIVIDUAL_IDENTITY_START,
  IMCODES_COUNCIL_SHARED_IDENTITY_END,
  IMCODES_COUNCIL_SHARED_IDENTITY_START,
  composeAdvisorSessionIdentity,
  composeAdvisorSessionIdentityDetailed,
  containsRawCouncilIdentityMarker,
  escapeCouncilIdentityMarkers,
  extractAdvisorIndividualIdentity,
  extractCouncilSharedIdentity,
  hasManagedAdvisorIndividualBlock,
  hasManagedCouncilSharedIdentityBlock,
  sanitizeAdvisorIndividualIdentity,
  sanitizeCouncilSharedIdentity,
  stripCouncilSharedIdentityBlock,
  unescapeCouncilIdentityMarkers,
} from './advisory-council-identity.js';

export {
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  ADVISORY_COUNCIL_L1_SOURCE,
  ADVISORY_DRIFT_CLASSES,
  ADVISORY_DRIFT_CLASS_LIST,
  ADVISORY_DRIFT_DEFAULTS,
  ADVISORY_DRIFT_SILENT_OK,
  ADVISORY_DRIFT_TRIGGERS,
  ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE,
  ADVISORY_DRIFT_WATCHDOG_MODES,
  ADVISORY_DRIFT_WATCHDOG_MODE_LIST,
  ADVISORY_DRIFT_WATCHDOG_SOURCES,
  resolveAdvisoryCouncilDriftWatchdogMode,
  resolveDriftWatchdogEffectiveState,
  type AdvisoryDriftAlertPayload,
  type AdvisoryDriftClass,
  type AdvisoryDriftTrigger,
  type AdvisoryDriftWatchdogMode,
  type AdvisoryDriftWatchdogSource,
  type EffectiveDriftWatchdogState,
} from './advisory-council-drift.js';

export const ADVISORY_COUNCIL_API_PATH = '/api/advisory-council' as const;
export const ADVISORY_COUNCIL_MCP_GROUP_ID = 'advisory-council' as const;
export const ADVISORY_COUNCIL_MCP_TOOL = 'advisory_council_manage' as const;
export const ADVISORY_COUNCIL_HOOK_PATH = '/advisory-council/manage' as const;

export const ADVISORY_COUNCIL_MAX_ADVISORS = 5 as const;
export const ADVISORY_COUNCIL_PROMPT_MAX_BYTES = 2_048 as const;
export const ADVISORY_COUNCIL_AUTO_TEMPLATE = 'auto' as const;
export const DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID = 'general_3' as const;
export const ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC = 75 as const;
export const ADVISORY_COUNCIL_MIN_TIMEOUT_SEC = 20 as const;
export const ADVISORY_COUNCIL_MAX_TIMEOUT_SEC = 300 as const;
export const ADVISORY_COUNCIL_VOTE_VISIBILITY = Object.freeze({
  BLIND: 'blind',
  PUBLIC: 'public',
} as const);
export type AdvisoryCouncilVoteVisibility =
  (typeof ADVISORY_COUNCIL_VOTE_VISIBILITY)[keyof typeof ADVISORY_COUNCIL_VOTE_VISIBILITY];
export const ADVISORY_COUNCIL_DEFAULT_VISIBILITY: AdvisoryCouncilVoteVisibility =
  ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND;
export const ADVISORY_COUNCIL_SUMMARY_MAX_CHARS = 500 as const;
export const ADVISORY_COUNCIL_ANCHOR_MAX_CHARS = 4000 as const;
export const ADVISORY_COUNCIL_STANCE_MAX_CHARS = 120 as const;
export const ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS = 48 as const;
export const ADVISORY_COUNCIL_LABEL_MAX_CHARS = 64 as const;
export const ADVISORY_COUNCIL_GUIDANCE_MAX_CHARS = ADVISORY_COUNCIL_INDIVIDUAL_IDENTITY_MAX_CHARS;

export const ADVISORY_COUNCIL_TRANSPORT_CONFIG_KEY = 'advisoryCouncil' as const;
export const ADVISORY_ADVISOR_TRANSPORT_CONFIG_KEY = 'advisor' as const;

export const ADVISORY_COUNCIL_WIRE_MSG = Object.freeze({
  APPLY_REQUEST: 'advisory_council.apply_request',
  APPLY_RESULT: 'advisory_council.apply_result',
  CONFIG_SYNC: 'advisory_council.config_sync',
  CONFIG_UPDATED: 'advisory_council.config_updated',
  DRIFT_ACK_REQUEST: 'advisory_council.drift_ack_request',
  DRIFT_ACK_RESULT: 'advisory_council.drift_ack_result',
  DRIFT_ALERT_UPDATED: 'advisory_council.drift_alert_updated',
} as const);

export const ADVISORY_COUNCIL_REVIEW_KIND = Object.freeze({
  GENERAL: 'general',
  COUNCIL: 'council',
} as const);
export type AdvisoryCouncilReviewKind =
  (typeof ADVISORY_COUNCIL_REVIEW_KIND)[keyof typeof ADVISORY_COUNCIL_REVIEW_KIND];

export const ADVISORY_COUNCIL_REVIEW_KINDS = Object.freeze([
  ADVISORY_COUNCIL_REVIEW_KIND.GENERAL,
  ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL,
] as const);

export const ADVISORY_COUNCIL_OUTCOME = Object.freeze({
  APPROVED: 'approved',
  SELF_CORRECTED: 'self_corrected',
  ESCALATED: 'escalated',
  TIMEOUT_CLOSED: 'timeout_closed',
} as const);
export type AdvisoryCouncilOutcome =
  (typeof ADVISORY_COUNCIL_OUTCOME)[keyof typeof ADVISORY_COUNCIL_OUTCOME];

export const ADVISORY_COUNCIL_ACTION = Object.freeze({
  LIST_TEMPLATES: 'list_templates',
  GET: 'get',
  APPLY_TEMPLATE: 'apply_template',
  PROVISION_CUSTOM: 'provision_custom',
  REMOVE_SLOT: 'remove_slot',
  ADOPT_SUBSESSION: 'adopt_subsession',
  DETACH_SLOT: 'detach_slot',
  UPDATE_IDENTITIES: 'update_identities',
} as const);
export type AdvisoryCouncilAction =
  (typeof ADVISORY_COUNCIL_ACTION)[keyof typeof ADVISORY_COUNCIL_ACTION];

export const ADVISORY_COUNCIL_ACTIONS = Object.freeze([
  ADVISORY_COUNCIL_ACTION.LIST_TEMPLATES,
  ADVISORY_COUNCIL_ACTION.GET,
  ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE,
  ADVISORY_COUNCIL_ACTION.PROVISION_CUSTOM,
  ADVISORY_COUNCIL_ACTION.REMOVE_SLOT,
  ADVISORY_COUNCIL_ACTION.ADOPT_SUBSESSION,
  ADVISORY_COUNCIL_ACTION.DETACH_SLOT,
  ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES,
] as const);

export const ADVISORY_COUNCIL_ERRORS = Object.freeze({
  INVALID_REQUEST: 'advisory_council_invalid_request',
  SCOPE_FORBIDDEN: 'advisory_council_scope_forbidden',
  NOT_FOUND: 'advisory_council_not_found',
  LIMIT_EXCEEDED: 'advisory_council_limit_exceeded',
  TEMPLATE_NOT_FOUND: 'advisory_council_template_not_found',
  SUBSESSION_IN_OPEN_PAIR: 'SUBSESSION_IN_OPEN_PAIR',
  ALREADY_ADVISOR: 'ALREADY_ADVISOR',
  MAX_ADVISORS_REACHED: 'MAX_ADVISORS_REACHED',
  INVALID_SUBSESSION: 'INVALID_SUBSESSION',
  DAEMON_OFFLINE: 'advisory_council_daemon_offline',
  TIMEOUT: 'advisory_council_timeout',
  INTERNAL_ERROR: 'advisory_council_internal_error',
} as const);
export type AdvisoryCouncilErrorCode =
  (typeof ADVISORY_COUNCIL_ERRORS)[keyof typeof ADVISORY_COUNCIL_ERRORS];

export interface AdvisoryAdvisorMetadata {
  slotId: string;
  roleKey: string;
  roleLabel: string;
  templateId?: string | null;
  stance?: string;
  parentBrainSession?: string;
  adopted?: boolean;
  /** True when the system currently owns a leading managed Council Shared Identity block. */
  hasManagedSharedBlock?: boolean;
  /** True when the system generated the advisor's individual identity wrapper block. */
  hasManagedIndividualBlock?: boolean;
  /** True when user-authored markers inside an adopted identity were escaped on injection. */
  sharedMarkersEscaped?: boolean;
}

export interface AdvisoryCouncilSlotConfig {
  slotId: string;
  roleKey: string;
  roleLabel: string;
  stance?: string;
  roleGuidance?: string;
  agentType?: string;
  model?: string;
  effort?: string;
  sessionName?: string | null;
  adopted?: boolean;
}

/** Read-only per-slot identity snapshot returned on demand to UI editors (never stored in transport_config). */
export interface AdvisoryCouncilSlotIdentitySnapshot {
  content: string;
  source: 'guidance' | 'custom' | 'empty';
  overLimit: boolean;
  /** Backing session name this snapshot was read from (prevents stale cross-advisor display on rebind). */
  sessionName?: string | null;
}

export interface AdoptableSubSessionDto {
  sessionName: string;
  label: string | null;
  agentType: string;
  model: string | null;
  state: string;
  pinned: boolean;
  inOpenPair: boolean;
  openPairTitle?: string | null;
}

export interface AdvisoryCouncilConfig {
  templateId: string | null;
  slots: AdvisoryCouncilSlotConfig[];
  sharedIdentity?: string;
  defaultVisibility?: AdvisoryCouncilVoteVisibility;
  timeoutSec?: number;
  driftWatchdogMode?: AdvisoryDriftWatchdogMode;
  effectiveDriftWatchdog?: EffectiveDriftWatchdogState;
  updatedAt: number;
}

export interface AdvisoryCouncilTemplateRole {
  slotId: string;
  roleKey: string;
  labelKey: string;
  defaultLabel: string;
  stance: string;
  roleGuidance: string;
}

export interface AdvisoryCouncilTemplate {
  id: string;
  labelKey: string;
  descriptionKey: string;
  defaultLabel: string;
  defaultDescription: string;
  roles: readonly AdvisoryCouncilTemplateRole[];
}

export interface AskQuestionAdvisoryCouncilSummary {
  voteId?: string;
  reviewKind: AdvisoryCouncilReviewKind;
  outcome: AdvisoryCouncilOutcome;
  summary: string;
  totalVotes: number;
  eligibleCount: number;
  abstentionCount?: number;
  stances?: Array<{
    alias: string;
    optionIndex: number;
    stance?: string;
  }>;
}

function makeRole(
  slotId: string,
  roleKey: string,
  defaultLabel: string,
  stance: string,
  roleGuidance: string,
): AdvisoryCouncilTemplateRole {
  return Object.freeze({
    slotId,
    roleKey,
    labelKey: `advisoryCouncil.roles.${roleKey}`,
    defaultLabel,
    stance,
    roleGuidance,
  });
}

export const ADVISORY_COUNCIL_TEMPLATES: readonly AdvisoryCouncilTemplate[] = Object.freeze([
  Object.freeze({
    id: 'lightweight_1',
    labelKey: 'advisoryCouncil.templates.lightweight_1.label',
    descriptionKey: 'advisoryCouncil.templates.lightweight_1.description',
    defaultLabel: 'Solo Challenger (1 Advisor)',
    defaultDescription: 'Single independent cross-vendor advisor for fast sanity checks.',
    roles: Object.freeze([
      makeRole(
        'slot_1',
        'devils_advocate',
        'Risk Challenger',
        'Challenge assumptions and surface missing edge cases',
        'Inspect concrete evidence directly and flag P0/P1 defects, hidden assumptions, or unmet criteria. Do not nitpick style or wording.',
      ),
    ]),
  }),
  Object.freeze({
    id: 'ops_infra_2',
    labelKey: 'advisoryCouncil.templates.ops_infra_2.label',
    descriptionKey: 'advisoryCouncil.templates.ops_infra_2.description',
    defaultLabel: 'Ops & Reliability (2 Advisors)',
    defaultDescription: 'Balanced pair covering blast radius/rollback and security/access boundaries.',
    roles: Object.freeze([
      makeRole(
        'slot_1',
        'reliability_ops',
        'Reliability Advisor',
        'Verify blast radius, rollback safety, and failure recovery',
        'Focus on rollout/rollback safety, retries, timeouts, idempotency, and production blast radius.',
      ),
      makeRole(
        'slot_2',
        'security_boundary',
        'Security Advisor',
        'Check auth boundaries, secret handling, and tenant isolation',
        'Focus on authentication, authorization, secret exposure, cross-tenant boundaries, and safe defaults.',
      ),
    ]),
  }),
  Object.freeze({
    id: 'general_3',
    labelKey: 'advisoryCouncil.templates.general_3.label',
    descriptionKey: 'advisoryCouncil.templates.general_3.description',
    defaultLabel: 'Balanced Council (3 Advisors)',
    defaultDescription: 'Tie-breaking triad for architecture, risk, and execution pragmatism.',
    roles: Object.freeze([
      makeRole(
        'slot_1',
        'architect',
        'Architecture Advisor',
        'Guard system boundaries, contracts, and maintainability',
        'Evaluate interface boundaries, cross-file coupling, backward compatibility, and minimal clean design.',
      ),
      makeRole(
        'slot_2',
        'risk_auditor',
        'Risk Advisor',
        'Stress-test failure modes, regressions, and security boundaries',
        'Look for concrete regressions, concurrency races, missing boundary guards, and unverified assumptions.',
      ),
      makeRole(
        'slot_3',
        'pragmatist',
        'Execution Advisor',
        'Prevent over-engineering and align strictly with user goal',
        'Verify the proposal solves the exact user goal with minimal scope, clear acceptance proof, and low friction.',
      ),
    ]),
  }),
  Object.freeze({
    id: 'engineering_3',
    labelKey: 'advisoryCouncil.templates.engineering_3.label',
    descriptionKey: 'advisoryCouncil.templates.engineering_3.description',
    defaultLabel: 'Engineering Triad (3 Advisors)',
    defaultDescription: 'Code architecture, test/regression rigor, and operations/compat readiness.',
    roles: Object.freeze([
      makeRole(
        'slot_1',
        'systems_architect',
        'Systems Architect',
        'Validate contracts, data models, and modularity',
        'Check shared contracts, state machines, schema evolution, and whether new code avoids bloating existing hosts.',
      ),
      makeRole(
        'slot_2',
        'qa_verifier',
        'QA & Regression Advisor',
        'Audit test coverage and counterexamples directly',
        'Verify causal tests exist for normal, boundary, error, and concurrency paths; spot flaky or missing assertions.',
      ),
      makeRole(
        'slot_3',
        'compat_ops',
        'Compatibility & Ops Advisor',
        'Check rolling upgrades, version skew, and observability',
        'Check older daemon/server/client compatibility, migration safety, cleanup on shutdown, and operational diagnostics.',
      ),
    ]),
  }),
  Object.freeze({
    id: 'product_growth_3',
    labelKey: 'advisoryCouncil.templates.product_growth_3.label',
    descriptionKey: 'advisoryCouncil.templates.product_growth_3.description',
    defaultLabel: 'Product & UX (3 Advisors)',
    defaultDescription: 'User clarity, scope discipline, and measurable rollout outcomes.',
    roles: Object.freeze([
      makeRole(
        'slot_1',
        'user_advocate',
        'User Advocate',
        'Protect usability, clarity, and real user workflows',
        'Evaluate end-to-end user friction, confusing states, empty/error handling, and cross-device consistency.',
      ),
      makeRole(
        'slot_2',
        'scope_keeper',
        'Scope Advisor',
        'Keep deliverables tight and cut speculative complexity',
        'Challenge scope creep, unnecessary settings, or multi-step flows that fail to serve the core user outcome.',
      ),
      makeRole(
        'slot_3',
        'risk_compliance',
        'Trust & Risk Advisor',
        'Spot privacy, safety, and misleading-UX risks',
        'Verify permissions, honest feedback, data safety, and graceful degradation when downstream services fail.',
      ),
    ]),
  }),
  Object.freeze({
    id: 'executive_5',
    labelKey: 'advisoryCouncil.templates.executive_5.label',
    descriptionKey: 'advisoryCouncil.templates.executive_5.description',
    defaultLabel: 'Executive Board (5 Advisors)',
    defaultDescription: 'Full 5-seat heterogeneous board for high-stakes cross-domain decisions.',
    roles: Object.freeze([
      makeRole(
        'slot_1',
        'strategy_chair',
        'Strategy Advisor',
        'Align decision with long-term goals and opportunity cost',
        'Evaluate strategic alignment, trade-offs, reversibility, and whether this solves the highest-leverage problem.',
      ),
      makeRole(
        'slot_2',
        'architecture_lead',
        'Architecture Advisor',
        'Guard clean boundaries and evolutionary scalability',
        'Assess system architecture, shared contracts, version skew, and maintenance burden over time.',
      ),
      makeRole(
        'slot_3',
        'security_compliance',
        'Security Advisor',
        'Enforce strict authorization, privacy, and isolation',
        'Scrutinize authz, tenant/session isolation, secrets, injection surfaces, and fail-closed error handling.',
      ),
      makeRole(
        'slot_4',
        'reliability_sre',
        'Reliability Advisor',
        'Check failure modes, concurrency, and rollback paths',
        'Probe races, partial failures, timeout/retry semantics, DB lock ordering, and recovery guarantees.',
      ),
      makeRole(
        'slot_5',
        'delivery_pragmatist',
        'Delivery Advisor',
        'Focus on crisp execution, proof, and avoiding stalls',
        'Keep the team converging toward shippable outcomes with objective verification and zero speculative busywork.',
      ),
    ]),
  }),
]);

export function getAdvisoryCouncilTemplateById(templateId: string | null | undefined): AdvisoryCouncilTemplate | undefined {
  if (!templateId) return undefined;
  return ADVISORY_COUNCIL_TEMPLATES.find((t) => t.id === templateId);
}

const DEFAULT_ROLE_LABEL_BY_KEY = new Map<string, string>();
const DEFAULT_ROLE_GUIDANCE_BY_KEY = new Map<string, string>();
for (const tpl of ADVISORY_COUNCIL_TEMPLATES) {
  for (const role of tpl.roles) {
    if (!DEFAULT_ROLE_LABEL_BY_KEY.has(role.roleKey)) {
      DEFAULT_ROLE_LABEL_BY_KEY.set(role.roleKey, role.defaultLabel);
    }
    if (!DEFAULT_ROLE_GUIDANCE_BY_KEY.has(role.roleKey)) {
      DEFAULT_ROLE_GUIDANCE_BY_KEY.set(role.roleKey, role.roleGuidance);
    }
  }
}

export function hasBuiltInAdvisorRoleKey(roleKey: string | null | undefined): boolean {
  if (!roleKey) return false;
  return DEFAULT_ROLE_LABEL_BY_KEY.has(roleKey.trim());
}

/** True when `roleLabel` is empty or matches the built-in English default for `roleKey` (so UI may localize without overriding custom user labels). */
export function isDefaultAdvisorRoleLabel(
  roleKey: string | null | undefined,
  roleLabel: string | null | undefined,
): boolean {
  if (!roleKey) return false;
  const trimmedKey = roleKey.trim();
  const defaultLabel = DEFAULT_ROLE_LABEL_BY_KEY.get(trimmedKey);
  if (!defaultLabel) return false;
  const trimmedLabel = (roleLabel ?? '').trim();
  return !trimmedLabel || trimmedLabel === defaultLabel || trimmedLabel === trimmedKey;
}

/** True when `guidance` matches the built-in English default guidance for `roleKey` (preserving custom user edits verbatim). */
export function isDefaultAdvisorRoleGuidance(
  roleKey: string | null | undefined,
  guidance: string | null | undefined,
): boolean {
  if (!roleKey || !guidance) return false;
  const defaultGuidance = DEFAULT_ROLE_GUIDANCE_BY_KEY.get(roleKey.trim());
  if (!defaultGuidance) return false;
  return guidance.trim() === defaultGuidance.trim();
}

export function resolveAdvisoryCouncilTimeoutSec(raw: unknown):
  | { ok: true; timeoutSec: number }
  | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return {
      ok: false,
      message: `timeoutSec must be an integer between ${ADVISORY_COUNCIL_MIN_TIMEOUT_SEC} and ${ADVISORY_COUNCIL_MAX_TIMEOUT_SEC}`,
    };
  }
  if (raw < ADVISORY_COUNCIL_MIN_TIMEOUT_SEC || raw > ADVISORY_COUNCIL_MAX_TIMEOUT_SEC) {
    return {
      ok: false,
      message: `timeoutSec must be between ${ADVISORY_COUNCIL_MIN_TIMEOUT_SEC} and ${ADVISORY_COUNCIL_MAX_TIMEOUT_SEC}`,
    };
  }
  return { ok: true, timeoutSec: raw };
}

export function resolveAdvisoryCouncilDefaultVisibility(raw: unknown):
  | { ok: true; defaultVisibility: AdvisoryCouncilVoteVisibility }
  | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, defaultVisibility: ADVISORY_COUNCIL_DEFAULT_VISIBILITY };
  }
  if (
    raw === ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND
    || raw === ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC
  ) {
    return { ok: true, defaultVisibility: raw };
  }
  return { ok: false, message: 'defaultVisibility must be "blind" or "public"' };
}

function parseTransportConfigObject(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  let value: unknown = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function truncateCodePoints(value: string, maxChars: number): string {
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return chars.slice(0, maxChars).join('');
}

export function normalizeAdvisorMetadata(raw: unknown): AdvisoryAdvisorMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const slotId = typeof obj.slotId === 'string' ? obj.slotId.trim() : '';
  const roleKey = typeof obj.roleKey === 'string' ? obj.roleKey.trim() : '';
  const roleLabel = typeof obj.roleLabel === 'string' ? obj.roleLabel.trim() : '';
  if (!slotId || !roleKey) return null;
  const templateId = typeof obj.templateId === 'string' && obj.templateId.trim()
    ? obj.templateId.trim()
    : null;
  const stance = typeof obj.stance === 'string' && obj.stance.trim()
    ? truncateCodePoints(obj.stance.trim(), ADVISORY_COUNCIL_STANCE_MAX_CHARS)
    : undefined;
  const parentBrainSession = typeof obj.parentBrainSession === 'string' && obj.parentBrainSession.trim()
    ? obj.parentBrainSession.trim()
    : undefined;
  const adopted = obj.adopted === true;
  const hasManagedSharedBlock = obj.hasManagedSharedBlock === true
    ? true
    : (obj.hasManagedSharedBlock === false ? false : undefined);
  const hasManagedIndividualBlock = obj.hasManagedIndividualBlock === true
    ? true
    : (obj.hasManagedIndividualBlock === false ? false : undefined);
  const sharedMarkersEscaped = obj.sharedMarkersEscaped === true;
  return {
    slotId: truncateCodePoints(slotId, ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS),
    roleKey: truncateCodePoints(roleKey, ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS),
    roleLabel: truncateCodePoints(roleLabel || roleKey, ADVISORY_COUNCIL_LABEL_MAX_CHARS),
    ...(templateId !== null ? { templateId } : {}),
    ...(stance ? { stance } : {}),
    ...(parentBrainSession ? { parentBrainSession } : {}),
    ...(adopted ? { adopted: true } : {}),
    ...(hasManagedSharedBlock !== undefined ? { hasManagedSharedBlock } : {}),
    ...(hasManagedIndividualBlock !== undefined ? { hasManagedIndividualBlock } : {}),
    ...(sharedMarkersEscaped ? { sharedMarkersEscaped: true } : {}),
  };
}

export function getAdvisorMetadataFromSession(input: unknown): AdvisoryAdvisorMetadata | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  const tc = 'transportConfig' in obj
    ? parseTransportConfigObject(obj.transportConfig)
    : ('transport_config' in obj ? parseTransportConfigObject(obj.transport_config) : obj);
  if (!tc) return null;
  return normalizeAdvisorMetadata(tc[ADVISORY_ADVISOR_TRANSPORT_CONFIG_KEY]);
}

/**
 * True when a session record/DTO is a pinned Advisory Council advisor sub-session.
 * Advisors always carry BOTH `pinned === true` (so legacy/pool code skips them automatically)
 * and a valid `transportConfig.advisor` metadata object.
 */
export function isAdvisoryAdvisorSubSession(input: unknown): boolean {
  return isSubSessionPinned(input) && getAdvisorMetadataFromSession(input) !== null;
}

export function normalizeAdvisoryCouncilSlot(
  raw: unknown,
  fallbackIndex = 0,
): { ok: true; slot: AdvisoryCouncilSlotConfig } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: `slots[${fallbackIndex}] must be an object` };
  }
  const obj = raw as Record<string, unknown>;
  const rawRoleKey = typeof obj.roleKey === 'string' ? obj.roleKey.trim() : '';
  const rawRoleLabel = typeof obj.roleLabel === 'string' ? obj.roleLabel.trim() : '';
  const roleKey = rawRoleKey || `advisor_${fallbackIndex + 1}`;
  const roleLabel = rawRoleLabel || roleKey;
  if ([...roleKey].length > ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS) {
    return { ok: false, message: `slots[${fallbackIndex}].roleKey exceeds ${ADVISORY_COUNCIL_ROLE_KEY_MAX_CHARS} chars` };
  }
  if ([...roleLabel].length > ADVISORY_COUNCIL_LABEL_MAX_CHARS) {
    return { ok: false, message: `slots[${fallbackIndex}].roleLabel exceeds ${ADVISORY_COUNCIL_LABEL_MAX_CHARS} chars` };
  }
  const rawSlotId = typeof obj.slotId === 'string' ? obj.slotId.trim() : '';
  const slotId = rawSlotId || `slot_${fallbackIndex + 1}`;
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(slotId)) {
    return { ok: false, message: `slots[${fallbackIndex}].slotId must match [A-Za-z0-9_-]{1,48}` };
  }
  const stance = typeof obj.stance === 'string' && obj.stance.trim()
    ? truncateCodePoints(obj.stance.trim(), ADVISORY_COUNCIL_STANCE_MAX_CHARS)
    : undefined;
  const roleGuidance = typeof obj.roleGuidance === 'string' && obj.roleGuidance.trim()
    ? truncateCodePoints(obj.roleGuidance.trim(), ADVISORY_COUNCIL_GUIDANCE_MAX_CHARS)
    : undefined;
  const agentType = typeof obj.agentType === 'string' && obj.agentType.trim() ? obj.agentType.trim() : undefined;
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
  const effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim() : undefined;
  const sessionName = typeof obj.sessionName === 'string' && obj.sessionName.trim()
    ? obj.sessionName.trim()
    : (obj.sessionName === null ? null : undefined);
  const adopted = obj.adopted === true;

  return {
    ok: true,
    slot: {
      slotId,
      roleKey,
      roleLabel,
      ...(stance ? { stance } : {}),
      ...(roleGuidance ? { roleGuidance } : {}),
      ...(agentType ? { agentType } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(sessionName !== undefined ? { sessionName } : {}),
      ...(adopted ? { adopted: true } : {}),
    },
  };
}

export function validateAdvisoryCouncilSlotsInput(raw: unknown):
  | { ok: true; slots: AdvisoryCouncilSlotConfig[] }
  | { ok: false; message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: 'slots must be an array' };
  }
  if (raw.length > ADVISORY_COUNCIL_MAX_ADVISORS) {
    return {
      ok: false,
      message: `Advisory Council supports at most ${ADVISORY_COUNCIL_MAX_ADVISORS} advisors (received ${raw.length})`,
    };
  }
  const seenIds = new Set<string>();
  const slots: AdvisoryCouncilSlotConfig[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const res = normalizeAdvisoryCouncilSlot(raw[i], i);
    if (!res.ok) return res;
    if (seenIds.has(res.slot.slotId)) {
      return { ok: false, message: `Duplicate advisor slotId: ${res.slot.slotId}` };
    }
    seenIds.add(res.slot.slotId);
    slots.push(res.slot);
  }
  return { ok: true, slots };
}

export function normalizeAdvisoryCouncilConfig(raw: unknown): AdvisoryCouncilConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const templateId = typeof obj.templateId === 'string' && obj.templateId.trim()
    ? obj.templateId.trim()
    : null;
  const slotsRes = validateAdvisoryCouncilSlotsInput(obj.slots ?? []);
  if (!slotsRes.ok) return null;
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
    ? Math.floor(obj.updatedAt)
    : 0;
  // Preserve optional advanced fields ONLY when explicitly valid so older daemons/servers
  // omitting them are never misreported as having persisted them.
  const hasVisibility = obj.defaultVisibility === ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND
    || obj.defaultVisibility === ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC;
  const timeoutCheck = obj.timeoutSec !== undefined && obj.timeoutSec !== null
    ? resolveAdvisoryCouncilTimeoutSec(obj.timeoutSec)
    : null;
  const hasDriftMode = isAdvisoryDriftWatchdogMode(obj.driftWatchdogMode);
  const rawEffective = obj.effectiveDriftWatchdog;
  const effectiveDriftWatchdog = (
    rawEffective
    && typeof rawEffective === 'object'
    && !Array.isArray(rawEffective)
    && typeof (rawEffective as { enabled?: unknown }).enabled === 'boolean'
    && typeof (rawEffective as { source?: unknown }).source === 'string'
  )
    ? (rawEffective as EffectiveDriftWatchdogState)
    : undefined;
  const rawShared = obj.sharedIdentity !== undefined && obj.sharedIdentity !== null
    ? sanitizeCouncilSharedIdentity(obj.sharedIdentity)
    : null;
  return {
    templateId,
    slots: slotsRes.slots,
    ...(rawShared && rawShared.ok && rawShared.value ? { sharedIdentity: rawShared.value } : {}),
    ...(hasVisibility ? { defaultVisibility: obj.defaultVisibility as AdvisoryCouncilVoteVisibility } : {}),
    ...(timeoutCheck && timeoutCheck.ok ? { timeoutSec: timeoutCheck.timeoutSec } : {}),
    ...(hasDriftMode ? { driftWatchdogMode: obj.driftWatchdogMode as AdvisoryDriftWatchdogMode } : {}),
    ...(effectiveDriftWatchdog ? { effectiveDriftWatchdog } : {}),
    updatedAt,
  };
}

export function getAdvisoryCouncilConfigFromSession(input: unknown): AdvisoryCouncilConfig | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  const tc = 'transportConfig' in obj
    ? parseTransportConfigObject(obj.transportConfig)
    : ('transport_config' in obj ? parseTransportConfigObject(obj.transport_config) : obj);
  if (!tc) return null;
  return normalizeAdvisoryCouncilConfig(tc[ADVISORY_COUNCIL_TRANSPORT_CONFIG_KEY]);
}

export function patchTransportConfigAdvisor(
  transportConfig: unknown,
  advisor: AdvisoryAdvisorMetadata | null,
  options?: { pin?: boolean; emptyAsObject?: boolean },
): Record<string, unknown> | undefined {
  const base = parseTransportConfigObject(transportConfig);
  const next: Record<string, unknown> = base ? { ...base } : {};
  if (advisor) {
    next[ADVISORY_ADVISOR_TRANSPORT_CONFIG_KEY] = advisor;
    if (options?.pin !== false) {
      next[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY] = true;
    }
  } else {
    delete next[ADVISORY_ADVISOR_TRANSPORT_CONFIG_KEY];
    if (options?.pin === false) {
      delete next[SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY];
    }
  }
  if (Object.keys(next).length === 0) {
    return options?.emptyAsObject ? {} : undefined;
  }
  return next;
}

export function patchTransportConfigAdvisoryCouncil(
  transportConfig: unknown,
  council: AdvisoryCouncilConfig | null,
  options?: { emptyAsObject?: boolean },
): Record<string, unknown> | undefined {
  const base = parseTransportConfigObject(transportConfig);
  const next: Record<string, unknown> = base ? { ...base } : {};
  if (council) {
    next[ADVISORY_COUNCIL_TRANSPORT_CONFIG_KEY] = council;
  } else {
    delete next[ADVISORY_COUNCIL_TRANSPORT_CONFIG_KEY];
  }
  if (Object.keys(next).length === 0) {
    return options?.emptyAsObject ? {} : undefined;
  }
  return next;
}

export interface AdvisorModelCandidate {
  agentType: string;
  providerFamily: string;
  model: string;
}

/**
 * Select heterogeneous advisor models for `slotCount` seats:
 * 1. Prefer distinct provider families different from the Brain's family.
 * 2. Next prefer distinct models (even within the same family or Brain's family).
 * 3. Finally cycle gracefully across available candidates or fall back to Brain's own model.
 */
export function selectHeterogeneousAdvisorModels(
  slotCount: number,
  available: readonly AdvisorModelCandidate[],
  brain: { agentType: string; providerFamily?: string; model?: string },
): Array<{ agentType: string; model?: string; providerFamily?: string }> {
  if (slotCount <= 0) return [];
  const brainFamily = (brain.providerFamily ?? '').trim().toLowerCase();
  const brainModel = (brain.model ?? '').trim().toLowerCase();
  const isDistinctModel = (c: AdvisorModelCandidate) => !brainModel || c.model.trim().toLowerCase() !== brainModel;
  const seen = new Set<string>();
  const deduped: AdvisorModelCandidate[] = [];
  for (const c of available) {
    if (!c.agentType || !c.model) continue;
    const key = `${c.providerFamily.toLowerCase()}:${c.agentType}:${c.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c);
  }

  if (deduped.length === 0) {
    return Array.from({ length: slotCount }, () => ({
      agentType: brain.agentType,
      ...(brain.model ? { model: brain.model } : {}),
      ...(brain.providerFamily ? { providerFamily: brain.providerFamily } : {}),
    }));
  }

  // Order same-family candidates so distinct models from the Brain are always preferred
  // before falling back to the Brain's own model (critical for single-account multi-model setups).
  const distinctModelFirst = [
    ...deduped.filter(isDistinctModel),
    ...deduped.filter((c) => !isDistinctModel(c)),
  ];

  const chosen: AdvisorModelCandidate[] = [];
  const usedFamilies = new Set<string>();
  const usedKeys = new Set<string>();
  const pickKey = (c: AdvisorModelCandidate) => `${c.providerFamily.toLowerCase()}:${c.agentType}:${c.model}`;

  // Pass 1: distinct provider families != Brain's family
  for (const c of deduped) {
    if (chosen.length >= slotCount) break;
    const fam = c.providerFamily.toLowerCase();
    if (brainFamily && fam === brainFamily) continue;
    if (usedFamilies.has(fam)) continue;
    usedFamilies.add(fam);
    usedKeys.add(pickKey(c));
    chosen.push(c);
  }

  // Pass 2: Brain's own family if distinct from already-picked families (prefer distinct model != Brain's model)
  if (chosen.length < slotCount) {
    for (const c of distinctModelFirst) {
      if (chosen.length >= slotCount) break;
      const fam = c.providerFamily.toLowerCase();
      if (usedFamilies.has(fam)) continue;
      usedFamilies.add(fam);
      usedKeys.add(pickKey(c));
      chosen.push(c);
    }
  }

  // Pass 3: distinct models not yet chosen (prefer distinct model != Brain's model)
  if (chosen.length < slotCount) {
    for (const c of distinctModelFirst) {
      if (chosen.length >= slotCount) break;
      const key = pickKey(c);
      if (usedKeys.has(key)) continue;
      usedKeys.add(key);
      chosen.push(c);
    }
  }

  // Pass 4: cycle evenly (cross-vendor first, distinct models from Brain ahead of Brain's model)
  const crossFirst = [
    ...distinctModelFirst.filter((c) => !brainFamily || c.providerFamily.toLowerCase() !== brainFamily),
    ...distinctModelFirst.filter((c) => brainFamily && c.providerFamily.toLowerCase() === brainFamily),
  ];
  let idx = 0;
  while (chosen.length < slotCount) {
    chosen.push(crossFirst[idx % crossFirst.length]!);
    idx += 1;
  }

  return chosen.map((c) => ({
    agentType: c.agentType,
    model: c.model,
    providerFamily: c.providerFamily,
  }));
}

/**
 * Build a concise, independent `session`-scoped identity prompt for a pinned advisor sub-session.
 * Advisors are NOT read-only: they keep full inspection/verification tools while avoiding
 * unrequested edits to product branches or ordinary Task Pair dispatch.
 */
export function buildAdvisorRoleIdentity(input: {
  roleLabel: string;
  roleKey: string;
  stance?: string;
  roleGuidance?: string;
  parentBrainSession: string;
  templateId?: string | null;
}): string {
  const lines = [
    `# Advisory Council Member: ${input.roleLabel} (${input.roleKey})`,
    `Parent Brain session: ${input.parentBrainSession}`,
    ...(input.templateId ? [`Template: ${input.templateId}`] : []),
    ...(input.stance ? [`Focus: ${input.stance}`] : []),
    '',
    '## Operating Discipline',
    ...(input.roleGuidance ? [`- ${input.roleGuidance}`] : []),
    '- You have full inspection and verification tools (not read-only sandboxed); verify claims against first-hand files, logs, tests, and state before voting.',
    '- When reviewing the main session, flag genuinely forgotten and untracked verbal deferred promises as `missed_commitment`, but stay `SILENT_OK` if already completed, within its stated waiting window, or tracked by an open task pair or active scheduled job.',
    '- Do NOT edit tracked product branches, push commits, or dispatch Task Pairs unless explicitly instructed by the owner or parent Brain.',
    '- During council blind votes, cast independently via `quick_collab_vote(action="cast", ...)` in one round with a concise substantive rationale (<=240 chars) citing evidence and key risk/trade-off. Do not reveal your option in chat text before close.',
  ];
  return lines.join('\n');
}

/**
 * Deterministically classify a closed council vote outcome.
 * Option 0 represents approve/proceed by convention; non-zero winning option indicates
 * self-correction/alternative; tie or zero votes escalates (or timeout_closed when closed
 * by timeout without consensus).
 */
export function computeCouncilVoteOutcome(input: {
  totalVotes: number;
  eligibleCount: number;
  winnerIndex: number | null;
  isTie: boolean;
  closedByTimeout: boolean;
}): AdvisoryCouncilOutcome {
  if (input.closedByTimeout) {
    if (input.totalVotes === 0 || input.isTie) {
      return ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED;
    }
    if (input.winnerIndex === 0) {
      return ADVISORY_COUNCIL_OUTCOME.APPROVED;
    }
    return ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED;
  }
  if (input.totalVotes === 0 || input.isTie || input.winnerIndex === null) {
    return ADVISORY_COUNCIL_OUTCOME.ESCALATED;
  }
  if (input.winnerIndex === 0) {
    return ADVISORY_COUNCIL_OUTCOME.APPROVED;
  }
  return ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED;
}

export function normalizeAskQuestionAdvisoryCouncilSummary(
  raw: unknown,
): AskQuestionAdvisoryCouncilSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const reviewKind: AdvisoryCouncilReviewKind = obj.reviewKind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL
    ? ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL
    : ADVISORY_COUNCIL_REVIEW_KIND.GENERAL;
  const validOutcomes = Object.values(ADVISORY_COUNCIL_OUTCOME) as string[];
  if (typeof obj.outcome !== 'string' || !validOutcomes.includes(obj.outcome)) return undefined;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  if (!summary) return undefined;
  const totalVotes = typeof obj.totalVotes === 'number' && Number.isFinite(obj.totalVotes) && obj.totalVotes >= 0
    ? Math.floor(obj.totalVotes)
    : 0;
  const eligibleCount = typeof obj.eligibleCount === 'number' && Number.isFinite(obj.eligibleCount) && obj.eligibleCount >= 0
    ? Math.floor(obj.eligibleCount)
    : 0;
  const abstentionCount = typeof obj.abstentionCount === 'number' && Number.isFinite(obj.abstentionCount) && obj.abstentionCount >= 0
    ? Math.floor(obj.abstentionCount)
    : undefined;
  const voteId = typeof obj.voteId === 'string' && obj.voteId.trim() ? obj.voteId.trim() : undefined;

  let stances: AskQuestionAdvisoryCouncilSummary['stances'];
  if (Array.isArray(obj.stances)) {
    const parsed: NonNullable<AskQuestionAdvisoryCouncilSummary['stances']> = [];
    for (const entry of obj.stances.slice(0, ADVISORY_COUNCIL_MAX_ADVISORS)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      const alias = typeof e.alias === 'string' ? e.alias.trim() : '';
      const optionIndex = typeof e.optionIndex === 'number' && Number.isInteger(e.optionIndex) && e.optionIndex >= 0
        ? e.optionIndex
        : -1;
      if (!alias || optionIndex < 0) continue;
      const stance = typeof e.stance === 'string' && e.stance.trim()
        ? truncateCodePoints(e.stance.trim(), ADVISORY_COUNCIL_STANCE_MAX_CHARS)
        : undefined;
      parsed.push({ alias, optionIndex, ...(stance ? { stance } : {}) });
    }
    if (parsed.length > 0) stances = parsed;
  }

  return {
    ...(voteId ? { voteId } : {}),
    reviewKind,
    outcome: obj.outcome as AdvisoryCouncilOutcome,
    summary: truncateCodePoints(summary, ADVISORY_COUNCIL_SUMMARY_MAX_CHARS),
    totalVotes,
    eligibleCount,
    ...(abstentionCount !== undefined ? { abstentionCount } : {}),
    ...(stances ? { stances } : {}),
  };
}

const ORG_COUNCIL_ROOT_OFFICE_RE = /\b(chairman'?s?\s+office|ceo\s+office|executive\s+office|headquarters|hq)\b|董事长办公室|董事会|总经理办公室|总部/iu;
const ORG_COUNCIL_OPS_INFRA_RE = /\b(ops|infra|infrastructure|sre|devops|secops|security|reliability|monitoring)\b|运维|基础设施|安全|网安|监控/iu;
const ORG_COUNCIL_ENGINEERING_RE = /\b(eng|engineering|r&d|rnd|dev|development|qa|test|testing|backend|frontend|fullstack|platform|tech|software)\b|研发|工程|开发|测试|质量|技术|架构/iu;
const ORG_COUNCIL_PRODUCT_GROWTH_RE = /\b(product|growth|sales|marketing|media|content|commerce|ecommerce|e-commerce|store|shop|merch|support|customer|brand|social|pr|outbound)\b|产品|增长|销售|外贸|拓客|市场|营销|内容|媒体|电商|运营|客服|品牌|商务/iu;

function matchDepartmentCouncilTemplateByText(text: string): string | null {
  if (!text) return null;
  if (ORG_COUNCIL_ROOT_OFFICE_RE.test(text)) return DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID;
  if (ORG_COUNCIL_OPS_INFRA_RE.test(text)) return 'ops_infra_2';
  if (ORG_COUNCIL_ENGINEERING_RE.test(text)) return 'engineering_3';
  if (ORG_COUNCIL_PRODUCT_GROWTH_RE.test(text)) return 'product_growth_3';
  return null;
}

export interface ResolveDefaultOrgUnitCouncilTemplateInput {
  kind?: string | null;
  name?: string | null;
  duty?: string | null;
  identityContent?: string | null;
  preferredTemplateId?: string | null;
  minRoles?: number;
}

function findEligibleCouncilTemplate(
  templateId: string | null | undefined,
  minRoles: number,
): AdvisoryCouncilTemplate | undefined {
  const trimmed = typeof templateId === 'string' ? templateId.trim() : '';
  if (!trimmed) return undefined;
  const match = ADVISORY_COUNCIL_TEMPLATES.find((tpl) => tpl.id === trimmed);
  if (!match || match.roles.length < minRoles) return undefined;
  return match;
}

/**
 * Resolve the role-appropriate default Advisory Council template ID for an org unit.
 * - Valid explicit `preferredTemplateId` satisfying `minRoles` wins first.
 * - Root groups / Chairman's Office default to `general_3`.
 * - Departments match by `name` first, then `duty` (or `identityContent` alias).
 * - Falls back to `general_3` (or the first template satisfying `minRoles`).
 */
export function resolveDefaultOrgUnitCouncilTemplateId(
  input: ResolveDefaultOrgUnitCouncilTemplateInput,
): string {
  const minRoles = typeof input.minRoles === 'number' && Number.isFinite(input.minRoles) && input.minRoles > 0
    ? Math.floor(input.minRoles)
    : 1;
  const preferred = findEligibleCouncilTemplate(input.preferredTemplateId, minRoles);
  if (preferred) return preferred.id;

  const ensureMinRoles = (candidateId: string): string => {
    const valid = findEligibleCouncilTemplate(candidateId, minRoles);
    if (valid) return valid.id;
    const fallback = findEligibleCouncilTemplate(DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID, minRoles);
    if (fallback) return fallback.id;
    return ADVISORY_COUNCIL_TEMPLATES.find((tpl) => tpl.roles.length >= minRoles)?.id
      ?? DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID;
  };

  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  if (kind === 'group') return ensureMinRoles(DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const byName = matchDepartmentCouncilTemplateByText(name);
  if (byName) return ensureMinRoles(byName);
  const dutyText = typeof input.duty === 'string' && input.duty.trim()
    ? input.duty.trim()
    : (typeof input.identityContent === 'string' ? input.identityContent.trim() : '');
  const byDuty = matchDepartmentCouncilTemplateByText(dutyText);
  if (byDuty) return ensureMinRoles(byDuty);
  return ensureMinRoles(DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID);
}
