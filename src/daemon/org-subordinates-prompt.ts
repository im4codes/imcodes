/**
 * Prefix-cache-safe `<org_subordinates>` directory and delegation contract for
 * org-unit head sessions that manage direct subordinate units.
 *
 * Design invariants:
 *   - Activates ONLY for exact `headServerId === serverId && headSessionKey === sessionName`
 *     with at least one direct child unit (`parentId === headUnit.id`).
 *   - Contains strictly static fields (`name | duty | unitId | head coordinate or unstarted`)
 *     — ZERO dynamic online/busy/version fields so routine runtime churn never invalidates
 *     the CEO / division head prompt prefix cache.
 *   - Deterministically sorted, capped at `ORG_SUBORDINATES_MAX_ITEMS` (12), and hard-bounded
 *     to `<= ORG_SUBORDINATES_MAX_BYTES` (2,048 UTF-8 bytes).
 */

import {
  ORG_SUBORDINATES_MAX_BYTES,
  ORG_SUBORDINATES_MAX_ITEMS,
  ORG_SUBORDINATE_DUTY_MAX_CHARS,
  escapeOrgUnitXmlAttr,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { sha256HexSync } from '../../shared/sha256.js';

export interface OrgSubordinatesPromptSection {
  headUnitId: string;
  content: string;
  hash: string;
  subordinateCount: number;
  truncatedCount: number;
}

const DELEGATION_CONTRACT_LINES = [
  'Delegation & Reporting Rules:',
  '1. Category A (department domain work): Delegate to the owning subordinate head via `org_units_manage(action="dispatch_task")` or `send_im_message`; do not perform department execution yourself.',
  '2. Category B (cross-department coordination): Split and dispatch one task per owning department, then synthesize outcomes.',
  '3. Category C (unstarted department): Run `org_units_manage(action="provision_department")` before delegating; equip needed Skills/MCP once active.',
  '4. Category D (owner-level decision/approval): Ask the owner directly via `ask_user`.',
  'Upward & anti-loop: Report final outcomes, blockers, or escalations concisely; never re-dispatch on receipts or start ping-pong loops.',
].join('\n');

function truncateCodePoints(raw: string, maxChars: number): string {
  const chars = [...raw];
  return chars.length <= maxChars ? raw : chars.slice(0, maxChars).join('');
}

function escapeXmlText(raw: string): string {
  return raw.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

/** Extract a concise, single-line static duty summary (`<= 40` code points). */
export function summarizeOrgUnitDuty(
  identityContent: string | null | undefined,
  maxChars: number = ORG_SUBORDINATE_DUTY_MAX_CHARS,
): string {
  if (typeof identityContent !== 'string') return '';
  const cleaned = identityContent
    .replace(/<[^>]*>/gu, ' ')
    .replace(/^#+\s*/gmu, '')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateCodePoints(cleaned, maxChars);
}

function formatSubordinateLine(unit: OrgUnitRecord, dutyMaxChars: number): string {
  const name = escapeXmlText(truncateCodePoints(unit.name.trim(), 32));
  const duty = escapeXmlText(summarizeOrgUnitDuty(unit.identityContent, dutyMaxChars) || 'general');
  const head = unit.headServerId?.trim() && unit.headSessionKey?.trim()
    ? `${unit.headServerId.trim()}:${unit.headSessionKey.trim()}`
    : 'unstarted';
  return `- ${name} | ${duty} | ${unit.id} | ${escapeXmlText(head)}`;
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function renderEnvelope(
  headUnit: OrgUnitRecord,
  lines: readonly string[],
  omittedCount: number,
): string {
  const tail = omittedCount > 0 ? [`- ... (+${omittedCount} more)`] : [];
  const attrs = `headUnitId="${escapeOrgUnitXmlAttr(headUnit.id)}" headUnitName="${escapeOrgUnitXmlAttr(headUnit.name)}"`;
  return `<org_subordinates ${attrs}>\n${[...lines, ...tail].join('\n')}\n\n${DELEGATION_CONTRACT_LINES}\n</org_subordinates>`;
}

/**
 * Build the static `<org_subordinates>` identity section for an org-unit head session,
 * or return `null` for non-head / leaf sessions (zero prompt overhead).
 */
export function buildOrgSubordinatesSection(
  snapshot: OrgUnitTreeSnapshot | null | undefined,
  target: { serverId: string; sessionName: string },
): OrgSubordinatesPromptSection | null {
  const cleanServerId = target.serverId.trim();
  const cleanSessionName = target.sessionName.trim();
  if (!snapshot || !cleanServerId || !cleanSessionName || snapshot.units.length === 0) {
    return null;
  }

  const headUnits = snapshot.units
    .filter((u) => u.headServerId?.trim() === cleanServerId && u.headSessionKey?.trim() === cleanSessionName)
    .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  if (headUnits.length === 0) return null;

  let chosenHead: OrgUnitRecord | null = null;
  let directChildren: OrgUnitRecord[] = [];
  for (const candidate of headUnits) {
    const children = snapshot.units
      .filter((u) => u.parentId === candidate.id)
      .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    if (children.length > 0) {
      chosenHead = candidate;
      directChildren = children;
      break;
    }
  }
  if (!chosenHead || directChildren.length === 0) return null;

  const initialCount = Math.min(directChildren.length, ORG_SUBORDINATES_MAX_ITEMS);
  let selected = directChildren.slice(0, initialCount);
  let dutyLimit = ORG_SUBORDINATE_DUTY_MAX_CHARS;
  let content = renderEnvelope(
    chosenHead,
    selected.map((u) => formatSubordinateLine(u, dutyLimit)),
    directChildren.length - selected.length,
  );

  // Shrink duty summaries first, then drop trailing entries if needed to strictly respect 2,048 bytes.
  while (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && dutyLimit > 8) {
    dutyLimit = Math.max(8, dutyLimit - 8);
    content = renderEnvelope(
      chosenHead,
      selected.map((u) => formatSubordinateLine(u, dutyLimit)),
      directChildren.length - selected.length,
    );
  }
  while (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && selected.length > 1) {
    selected = selected.slice(0, selected.length - 1);
    content = renderEnvelope(
      chosenHead,
      selected.map((u) => formatSubordinateLine(u, dutyLimit)),
      directChildren.length - selected.length,
    );
  }
  if (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES) {
    // Final hard safety trim for extreme multi-byte unit names.
    const clipped = Buffer.from(content, 'utf8').subarray(0, ORG_SUBORDINATES_MAX_BYTES).toString('utf8');
    content = clipped;
  }

  return {
    headUnitId: chosenHead.id,
    content,
    hash: sha256HexSync(content),
    subordinateCount: selected.length,
    truncatedCount: directChildren.length - selected.length,
  };
}
