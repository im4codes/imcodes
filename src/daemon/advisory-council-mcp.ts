/**
 * Compact MCP helper & error mapping for `advisory_council_manage` (`group:advisory-council`).
 */

import {
  ADVISORY_COUNCIL_ACTION,
  ADVISORY_COUNCIL_ACTIONS,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  resolveAdvisoryCouncilDriftWatchdogMode,
  sanitizeAdvisorIndividualIdentity,
  sanitizeCouncilSharedIdentity,
  type AdvisoryCouncilAction,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryDriftWatchdogMode,
} from '../../shared/advisory-council.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import type { AdvisoryCouncilManageInput, AdvisoryCouncilManageResult } from './advisory-council-provision.js';

export function normalizeAdvisoryCouncilMcpInput(
  args: Record<string, unknown>,
): { ok: true; value: AdvisoryCouncilManageInput } | { ok: false; message: string } {
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  if (!(ADVISORY_COUNCIL_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, message: `action must be one of ${ADVISORY_COUNCIL_ACTIONS.join(', ')}` };
  }
  const templateId = typeof args.templateId === 'string' && args.templateId.trim()
    ? args.templateId.trim()
    : undefined;
  const slotId = typeof args.slotId === 'string' && args.slotId.trim()
    ? args.slotId.trim()
    : undefined;
  const subSessionName = typeof args.subSessionName === 'string' && args.subSessionName.trim()
    ? args.subSessionName.trim()
    : undefined;
  const roleLabel = typeof args.roleLabel === 'string' && args.roleLabel.trim()
    ? args.roleLabel.trim()
    : undefined;
  const targetSession = typeof args.targetSession === 'string' && args.targetSession.trim()
    ? args.targetSession.trim()
    : undefined;
  let slots: AdvisoryCouncilSlotConfig[] | undefined;
  if (args.slots !== undefined) {
    if (!Array.isArray(args.slots)) {
      return { ok: false, message: 'slots must be an array' };
    }
    if (args.slots.length > ADVISORY_COUNCIL_MAX_ADVISORS) {
      return { ok: false, message: `slots supports at most ${ADVISORY_COUNCIL_MAX_ADVISORS} advisors` };
    }
    slots = args.slots as AdvisoryCouncilSlotConfig[];
  }
  let driftWatchdogMode: AdvisoryDriftWatchdogMode | undefined;
  if (args.driftWatchdogMode !== undefined) {
    if (args.driftWatchdogMode === null) {
      return { ok: false, message: 'driftWatchdogMode must be "auto", "on", or "off"' };
    }
    const modeRes = resolveAdvisoryCouncilDriftWatchdogMode(args.driftWatchdogMode);
    if (!modeRes.ok) {
      return { ok: false, message: modeRes.message };
    }
    driftWatchdogMode = modeRes.driftWatchdogMode;
  }
  let sharedIdentity: string | undefined;
  if (args.sharedIdentity !== undefined) {
    const sharedRes = sanitizeCouncilSharedIdentity(args.sharedIdentity);
    if (!sharedRes.ok) {
      return { ok: false, message: sharedRes.message };
    }
    // Preserve empty string so daemon clears instead of treating it as omitted.
    sharedIdentity = sharedRes.value ?? '';
  }
  const hasRawGuidance = Object.prototype.hasOwnProperty.call(args, 'roleGuidance')
    && args.roleGuidance !== undefined;
  let roleGuidance: string | undefined;
  if (hasRawGuidance) {
    const indRes = sanitizeAdvisorIndividualIdentity(args.roleGuidance);
    if (!indRes.ok) {
      return { ok: false, message: indRes.message };
    }
    roleGuidance = indRes.value ?? '';
  }
  if (action === ADVISORY_COUNCIL_ACTION.APPLY_TEMPLATE && !templateId) {
    return { ok: false, message: 'templateId is required for action="apply_template"' };
  }
  if (action === ADVISORY_COUNCIL_ACTION.PROVISION_CUSTOM && !slots) {
    return { ok: false, message: 'slots (0-5) is required for action="provision_custom"' };
  }
  if (action === ADVISORY_COUNCIL_ACTION.REMOVE_SLOT && !slotId) {
    return { ok: false, message: 'slotId is required for action="remove_slot"' };
  }
  if (action === ADVISORY_COUNCIL_ACTION.ADOPT_SUBSESSION && !subSessionName) {
    return { ok: false, message: 'subSessionName is required for action="adopt_subsession"' };
  }
  if (action === ADVISORY_COUNCIL_ACTION.DETACH_SLOT && !slotId && !subSessionName) {
    return { ok: false, message: 'slotId or subSessionName is required for action="detach_slot"' };
  }
  if (action === ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES && sharedIdentity === undefined && !slotId) {
    return { ok: false, message: 'sharedIdentity or slotId is required for action="update_identities"' };
  }
  if (action === ADVISORY_COUNCIL_ACTION.UPDATE_IDENTITIES && slotId && roleGuidance === undefined) {
    return { ok: false, message: 'roleGuidance is required when slotId is set for action="update_identities"' };
  }
  return {
    ok: true,
    value: {
      action: action as AdvisoryCouncilAction,
      ...(templateId !== undefined ? { templateId } : {}),
      ...(slots !== undefined ? { slots } : {}),
      ...(slotId !== undefined ? { slotId } : {}),
      ...(subSessionName !== undefined ? { subSessionName } : {}),
      ...(roleLabel !== undefined ? { roleLabel } : {}),
      ...(roleGuidance !== undefined ? { roleGuidance } : {}),
      ...(sharedIdentity !== undefined ? { sharedIdentity } : {}),
      ...(targetSession !== undefined ? { targetSession } : {}),
      ...(driftWatchdogMode !== undefined ? { driftWatchdogMode } : {}),
    },
  };
}

export function mapAdvisoryCouncilErrorReason(
  result: Extract<AdvisoryCouncilManageResult, { ok: false }>,
): MCPErrorReason {
  switch (result.error) {
    case ADVISORY_COUNCIL_ERRORS.SCOPE_FORBIDDEN:
      return MCP_ERROR_REASONS.SCOPE_FORBIDDEN;
    case ADVISORY_COUNCIL_ERRORS.NOT_FOUND:
    case ADVISORY_COUNCIL_ERRORS.TEMPLATE_NOT_FOUND:
      return MCP_ERROR_REASONS.MACHINE_NOT_FOUND;
    case ADVISORY_COUNCIL_ERRORS.INVALID_REQUEST:
    case ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED:
    case ADVISORY_COUNCIL_ERRORS.INVALID_SUBSESSION:
    case ADVISORY_COUNCIL_ERRORS.ALREADY_ADVISOR:
    case ADVISORY_COUNCIL_ERRORS.MAX_ADVISORS_REACHED:
    case ADVISORY_COUNCIL_ERRORS.SUBSESSION_IN_OPEN_PAIR:
      return MCP_ERROR_REASONS.VALIDATION_FAILED;
    default:
      return MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
  }
}
