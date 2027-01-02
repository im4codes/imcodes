/**
 * Prefix-cache-safe `<org_subordinates>` directory and delegation contract for
 * org-unit head sessions that manage direct subordinate units.
 *
 * Design invariants:
 *   - Activates ONLY for exact `headServerId === serverId && headSessionKey === sessionName`
 *     with at least one direct child unit (`parentId === headUnit.id`).
 *   - Collects direct subordinates across ALL matching head units led by that coordinate.
 *   - Contains strictly static fields (`name | duty | unitId | head coordinate or unstarted`)
 *     — ZERO dynamic online/busy/version fields so routine runtime churn never invalidates
 *     the CEO / division head prompt prefix cache.
 *   - NEVER truncates `unit.id` or `headServerId:headSessionKey` coordinates, and ALWAYS keeps
 *     a non-empty static duty for every displayed subordinate.
 *   - Deterministically sorted, capped at `ORG_SUBORDINATES_MAX_ITEMS` (12), and strictly
 *     bounded to `<= ORG_SUBORDINATES_MAX_BYTES` (2,048 UTF-8 bytes) by dropping whole lines
 *     and reserving budget for the delegation contract, omitted counter, and closing tag.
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
  '1. Category A (dept): dispatch via `org_units_manage(action="dispatch_task")` or `send_im_message`.',
  '2. Category B (cross-dept): split/dispatch per dept, synthesize.',
  '3. Category C (unstarted): `org_units_manage(action="provision_department")` first; equip Skills/MCP.',
  '4. Autonomous / Advisory Council tier: low-risk reversible choices -> decide or `quick_collab_vote(action="create",reviewKind="council",visibility="blind",includeHost=true,...)`, note briefly; no `ask_user`/`ask_question`.',
  '5. Category D (owner): ONLY major strategy,large budget/pay,external contracts/launch,irreversible high-risk -> `ask_user`.',
  'Visual gate: actual visual proof for visual/publishing; flag missing gates/tools to the owner.',
  'Anti-loop: `report_dispatch` auto-notifies; parent/ancestor heads reachable via `send_im_message`; never re-dispatch on receipts.',
].join('\n');

const OPEN_TAG_PREFIX = '<org_subordinates';
const CLOSE_TAG = '</org_subordinates>';
const MIN_DUTY_MAX_CHARS = 12;

function truncateCodePoints(raw: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const chars = [...raw];
  return chars.length <= maxChars ? raw : chars.slice(0, maxChars).join('');
}

function escapeXmlText(raw: string): string {
  return raw.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, 'utf8');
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

interface SubordinateEntry {
  unit: OrgUnitRecord;
  sourceHead: OrgUnitRecord;
}

function formatSubordinateLine(
  entry: SubordinateEntry,
  opts: {
    nameMaxChars: number;
    dutyMaxChars: number;
    includeSource: boolean;
    compactCoords?: boolean;
  },
): string {
  const { unit, sourceHead } = entry;
  const headRaw = unit.headServerId?.trim() && unit.headSessionKey?.trim()
    ? `${unit.headServerId.trim()}:${unit.headSessionKey.trim()}`
    : 'unstarted';
  if (opts.compactCoords) {
    return `- ${escapeXmlText(unit.id)}|${escapeXmlText(headRaw)}`;
  }
  const parts: string[] = [];
  if (opts.nameMaxChars > 0) {
    const name = escapeXmlText(truncateCodePoints(unit.name.trim(), opts.nameMaxChars));
    if (name) parts.push(name);
  }
  if (opts.dutyMaxChars > 0) {
    parts.push(escapeXmlText(summarizeOrgUnitDuty(unit.identityContent, opts.dutyMaxChars) || 'general'));
  }
  parts.push(escapeXmlText(unit.id));
  parts.push(escapeXmlText(headRaw));
  if (opts.includeSource) {
    parts.push(`via:${escapeXmlText(truncateCodePoints(sourceHead.name.trim(), 20))}`);
  }
  return `- ${parts.join(' | ')}`;
}

function buildOpenTag(activeHeads: readonly OrgUnitRecord[]): string {
  const primary = activeHeads[0]!;
  const headIdAttr = `headUnitId="${escapeOrgUnitXmlAttr(primary.id)}"`;
  const headNameAttr = `headUnitName="${escapeOrgUnitXmlAttr(truncateCodePoints(primary.name.trim(), 48))}"`;
  if (activeHeads.length === 1) {
    return `${OPEN_TAG_PREFIX} ${headIdAttr} ${headNameAttr}>`;
  }
  const idsCsv = activeHeads.map((h) => h.id).join(',');
  return `${OPEN_TAG_PREFIX} ${headIdAttr} ${headNameAttr} headUnitIds="${escapeOrgUnitXmlAttr(idsCsv)}">`;
}

function renderEnvelope(
  openTag: string,
  lines: readonly string[],
  omittedCount: number,
): string {
  const tail = omittedCount > 0 ? [`- ... (+${omittedCount} more)`] : [];
  const bodyLines = [...lines, ...tail];
  const body = bodyLines.length > 0 ? `${bodyLines.join('\n')}\n\n` : '';
  return `${openTag}\n${body}${DELEGATION_CONTRACT_LINES}\n${CLOSE_TAG}`;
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

  // Collect direct subordinates across ALL matching head units (multi-hatted leaders).
  const entriesById = new Map<string, SubordinateEntry>();
  const activeHeadsById = new Map<string, OrgUnitRecord>();
  for (const head of headUnits) {
    const children = snapshot.units
      .filter((u) => u.parentId === head.id)
      .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    if (children.length > 0) {
      activeHeadsById.set(head.id, head);
      for (const child of children) {
        if (!entriesById.has(child.id)) {
          entriesById.set(child.id, { unit: child, sourceHead: head });
        }
      }
    }
  }
  const allEntries = [...entriesById.values()].sort((a, b) => (
    (a.unit.sortOrder - b.unit.sortOrder)
    || a.unit.name.localeCompare(b.unit.name)
    || a.unit.id.localeCompare(b.unit.id)
    || a.sourceHead.id.localeCompare(b.sourceHead.id)
  ));
  if (allEntries.length === 0) return null;

  const activeHeads = [...activeHeadsById.values()].sort((a, b) => (
    (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  ));
  const includeSource = activeHeads.length > 1;
  const compactOpenTag = `${OPEN_TAG_PREFIX} headUnitId="${escapeOrgUnitXmlAttr(truncateCodePoints(activeHeads[0]!.id, 32))}">`;
  let openTag = buildOpenTag(activeHeads);
  if (byteLen(renderEnvelope(openTag, [], allEntries.length)) > ORG_SUBORDINATES_MAX_BYTES) {
    openTag = compactOpenTag;
  }

  const initialCount = Math.min(allEntries.length, ORG_SUBORDINATES_MAX_ITEMS);
  let selected = allEntries.slice(0, initialCount);
  let dutyMaxChars = ORG_SUBORDINATE_DUTY_MAX_CHARS;
  let nameMaxChars = 32;
  let showSource = includeSource;
  let compactCoords = false;

  const tryRender = () => renderEnvelope(
    openTag,
    selected.map((entry) => formatSubordinateLine(entry, {
      nameMaxChars,
      dutyMaxChars,
      includeSource: showSource,
      compactCoords,
    })),
    allEntries.length - selected.length,
  );

  let content = tryRender();

  // Phase 1: shrink duty summaries gently down to MIN_DUTY_MAX_CHARS.
  while (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && dutyMaxChars > MIN_DUTY_MAX_CHARS) {
    dutyMaxChars = Math.max(MIN_DUTY_MAX_CHARS, dutyMaxChars - 8);
    content = tryRender();
  }

  // Phase 2: trim overly long display names while keeping unitId and head coordinates verbatim.
  while (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && nameMaxChars > 16) {
    nameMaxChars = Math.max(16, nameMaxChars - 8);
    content = tryRender();
  }

  // Phase 3: reserve bytes for ALL displayed coordinates by dropping optional source,
  // headUnitName, duty text, and display names before ever omitting a coordinate line.
  if (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && showSource) {
    showSource = false;
    content = tryRender();
  }
  if (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && openTag !== compactOpenTag) {
    openTag = compactOpenTag;
    content = tryRender();
  }
  if (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && dutyMaxChars > 0) {
    dutyMaxChars = 0;
    content = tryRender();
  }
  if (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && nameMaxChars > 0) {
    nameMaxChars = 0;
    content = tryRender();
  }
  if (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES) {
    compactCoords = true;
    content = tryRender();
  }

  // Phase 4: drop trailing WHOLE lines only when even bare coordinates exceed the budget.
  while (byteLen(content) > ORG_SUBORDINATES_MAX_BYTES && selected.length > 0) {
    selected = selected.slice(0, selected.length - 1);
    content = tryRender();
  }

  return {
    headUnitId: activeHeads[0]!.id,
    content,
    hash: sha256HexSync(content),
    subordinateCount: selected.length,
    truncatedCount: allEntries.length - selected.length,
  };
}
