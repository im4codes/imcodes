import { parseDelegationProtocolMessage } from '@shared/agent-delegation-markers.js';
import { parseCollabInboundMessage } from '@shared/cross-server-collab-markers.js';
import {
  formatOrgDispatchPreviewText,
  parseOrgDispatchDeliveryMessage,
} from '@shared/org-dispatches.js';
import { parseTimelineDisplayText } from '../../timeline-display-text.js';

/**
 * Return a clean single-line human summary if `raw` represents an inbound
 * org-dispatch message (same-server, cross-server, or raw delivery text),
 * otherwise `null` so non-dispatch messages render unchanged.
 */
export function extractOrgDispatchPreviewFromMessage(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const collab = parseCollabInboundMessage(raw);
  const candidate = collab ? collab.body : parseDelegationProtocolMessage(raw).prose;
  const parsed = parseOrgDispatchDeliveryMessage(parseTimelineDisplayText(candidate));
  if (!parsed) return null;
  return formatOrgDispatchPreviewText(parsed);
}
