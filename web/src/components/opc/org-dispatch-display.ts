import { parseDelegationProtocolMessage } from '@shared/agent-delegation-markers.js';
import { parseCollabInboundMessage } from '@shared/cross-server-collab-markers.js';
import {
  formatOrgDispatchPreviewText,
  formatOrgDispatchReportPreviewText,
  parseOrgDispatchDeliveryMessage,
  parseOrgDispatchReportMessage,
} from '@shared/org-dispatches.js';
import { parseTimelineDisplayText } from '../../timeline-display-text.js';

/**
 * Return a clean single-line human summary if `raw` represents an inbound
 * org-dispatch task or upward `[OrgDispatchReport]` notification (same-server,
 * cross-server, or raw delivery text), otherwise `null` so non-dispatch
 * messages render unchanged.
 */
export function extractOrgDispatchPreviewFromMessage(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const collab = parseCollabInboundMessage(raw);
  const candidate = collab ? collab.body : parseDelegationProtocolMessage(raw).prose;
  const normalized = parseTimelineDisplayText(candidate);
  const parsed = parseOrgDispatchDeliveryMessage(normalized);
  if (parsed) return formatOrgDispatchPreviewText(parsed);
  const report = parseOrgDispatchReportMessage(normalized);
  if (report) return formatOrgDispatchReportPreviewText(report);
  return null;
}
