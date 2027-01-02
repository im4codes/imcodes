/**
 * Prefix-cache-safe `<advisory_council>` directory and blind-vote review
 * contract injected into `<imcodes-agent-identity>` for Brain sessions that
 * have at least one valid configured advisor seat.
 *
 * Design invariants:
 *   - Activates ONLY when >= 1 slot has a non-empty `sessionName` and its live
 *     session record (when lookup is available) is NOT explicitly `stopped`.
 *   - Contains strictly static configuration fields (`templateId`,
 *     `defaultVisibility`, `timeoutSec`, `roleLabel`, `stance`, `agentType`,
 *     `model`, `sessionName`) — ZERO volatile fields (`idle`, `running`,
 *     `updatedAt`, PIDs, timestamps) so routine turn/state churn never
 *     invalidates the host Brain's prompt prefix cache.
 *   - Deterministically sorted by `(slotId, roleKey, sessionName)` and XML-escaped.
 *   - Strictly bounded to `<= ADVISORY_COUNCIL_PROMPT_MAX_BYTES` (2,048 UTF-8 bytes)
 *     by shrinking optional text and dropping whole trailing advisor lines,
 *     never slicing mid-tag or dropping the closing `</advisory_council>` tag.
 */

import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_PROMPT_MAX_BYTES,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
} from '../../shared/advisory-council.js';
import { sha256HexSync } from '../../shared/sha256.js';

export interface AdvisoryCouncilPromptSection {
  content: string;
  hash: string;
  advisorCount: number;
}

export interface BuildAdvisoryCouncilSectionOptions {
  /** Optional session lookup used to exclude stopped (and optionally missing) seats. */
  getSession?: (sessionName: string) => { state?: string | null } | null | undefined;
  /** When true, treat an authoritative `undefined`/`null` lookup result as a removed seat. */
  treatMissingAsRemoved?: boolean;
  /** Optional byte budget override for testing (defaults to `ADVISORY_COUNCIL_PROMPT_MAX_BYTES`). */
  maxBytes?: number;
}

const OPEN_TAG_PREFIX = '<advisory_council';
const CLOSE_TAG = '</advisory_council>';

function truncateCodePoints(raw: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const chars = [...raw];
  return chars.length <= maxChars ? raw : chars.slice(0, maxChars).join('');
}

function escapeXmlText(raw: string): string {
  return raw.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function escapeXmlAttr(raw: string): string {
  return escapeXmlText(raw).replace(/"/gu, '&quot;');
}

function cleanSingleLine(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function formatAdvisorLine(
  slot: AdvisoryCouncilSlotConfig,
  sessionName: string,
  limits: { roleMaxChars: number; stanceMaxChars: number; modelMaxChars: number },
): string {
  const roleLabel = escapeXmlText(
    truncateCodePoints(cleanSingleLine(slot.roleLabel) || cleanSingleLine(slot.roleKey) || 'advisor', limits.roleMaxChars),
  );
  const stanceRaw = limits.stanceMaxChars > 0
    ? truncateCodePoints(cleanSingleLine(slot.stance), limits.stanceMaxChars)
    : '';
  const agentType = cleanSingleLine(slot.agentType);
  const model = truncateCodePoints(cleanSingleLine(slot.model), limits.modelMaxChars);
  const runtimeSpec = [agentType, model].filter(Boolean).join('/') || 'auto';
  const parts = [roleLabel];
  if (stanceRaw) parts.push(escapeXmlText(stanceRaw));
  parts.push(escapeXmlText(runtimeSpec));
  parts.push(escapeXmlText(sessionName));
  return `- ${parts.join(' | ')}`;
}

function buildReviewContractLine(visibility: string): string {
  return `Review contract: For plan, risk, architecture, or scheduling trade-offs, invoke quick_collab_vote(action="create", reviewKind="council", visibility="${visibility}", includeHost=true, ...) to gather an independent council review and decide autonomously without disturbing the owner over low-risk execution details.`;
}

function buildOpenTag(opts: {
  templateId: string | null;
  defaultVisibility: string;
  timeoutSec: number;
  includeTemplateId: boolean;
  templateMaxChars: number;
}): string {
  const attrs: string[] = [];
  if (opts.includeTemplateId && opts.templateId) {
    const trimmed = truncateCodePoints(opts.templateId, opts.templateMaxChars);
    if (trimmed) attrs.push(`templateId="${escapeXmlAttr(trimmed)}"`);
  }
  attrs.push(`defaultVisibility="${escapeXmlAttr(opts.defaultVisibility)}"`);
  attrs.push(`timeoutSec="${escapeXmlAttr(String(opts.timeoutSec))}"`);
  return `${OPEN_TAG_PREFIX} ${attrs.join(' ')}>`;
}

function renderEnvelope(
  openTag: string,
  lines: readonly string[],
  contractLine: string,
  omittedCount: number,
): string {
  const tail = omittedCount > 0 ? [`- ... (+${omittedCount} more)`] : [];
  const bodyLines = [...lines, ...tail];
  const body = bodyLines.length > 0 ? `${bodyLines.join('\n')}\n` : '';
  return `${openTag}\n${body}${contractLine}\n${CLOSE_TAG}`;
}

/**
 * Build a deterministic, prefix-cache-safe `<advisory_council>` identity block
 * for a Brain session config, or return `null` when no valid advisor seat exists.
 */
export function buildAdvisoryCouncilSection(
  config: AdvisoryCouncilConfig | null | undefined,
  options: BuildAdvisoryCouncilSectionOptions = {},
): AdvisoryCouncilPromptSection | null {
  if (!config || !Array.isArray(config.slots) || config.slots.length === 0) {
    return null;
  }

  const lookup = options.getSession;
  const validSlots = config.slots
    .map((slot) => {
      const sessionName = typeof slot.sessionName === 'string' ? slot.sessionName.trim() : '';
      return { slot, sessionName };
    })
    .filter(({ sessionName }) => {
      if (!sessionName) return false;
      if (!lookup) return true;
      try {
        const record = lookup(sessionName);
        if (!record) return options.treatMissingAsRemoved !== true;
        if (record.state === 'stopped') return false;
      } catch {
        // Keep configured seat if lookup fails transiently.
      }
      return true;
    })
    .sort((a, b) => (
      a.slot.slotId.localeCompare(b.slot.slotId)
      || a.slot.roleKey.localeCompare(b.slot.roleKey)
      || a.sessionName.localeCompare(b.sessionName)
    ));

  if (validSlots.length === 0) return null;

  const maxBytes = typeof options.maxBytes === 'number' && options.maxBytes > 0
    ? Math.trunc(options.maxBytes)
    : ADVISORY_COUNCIL_PROMPT_MAX_BYTES;
  const visibility = config.defaultVisibility === ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC
    ? ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC
    : ADVISORY_COUNCIL_DEFAULT_VISIBILITY;
  const timeoutSec = typeof config.timeoutSec === 'number' && Number.isFinite(config.timeoutSec) && config.timeoutSec > 0
    ? Math.trunc(config.timeoutSec)
    : ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC;
  const templateId = cleanSingleLine(config.templateId) || null;
  const contractLine = buildReviewContractLine(visibility);

  let includeTemplateId = Boolean(templateId);
  let templateMaxChars = 48;
  let roleMaxChars = 32;
  let stanceMaxChars = 48;
  let modelMaxChars = 40;
  let selected = validSlots.slice();

  const tryRender = () => {
    const openTag = buildOpenTag({
      templateId,
      defaultVisibility: visibility,
      timeoutSec,
      includeTemplateId,
      templateMaxChars,
    });
    const lines = selected.map(({ slot, sessionName }) => formatAdvisorLine(slot, sessionName, {
      roleMaxChars,
      stanceMaxChars,
      modelMaxChars,
    }));
    return renderEnvelope(openTag, lines, contractLine, validSlots.length - selected.length);
  };

  let content = tryRender();

  // Phase 1: shrink optional stance text (down to omitting stance).
  while (byteLen(content) > maxBytes && stanceMaxChars > 0) {
    stanceMaxChars = stanceMaxChars <= 16 ? 0 : stanceMaxChars - 16;
    content = tryRender();
  }

  // Phase 2: shrink role label and model display safely.
  while (byteLen(content) > maxBytes && (roleMaxChars > 12 || modelMaxChars > 16)) {
    if (modelMaxChars > 16) modelMaxChars = Math.max(16, modelMaxChars - 8);
    if (roleMaxChars > 12) roleMaxChars = Math.max(12, roleMaxChars - 6);
    content = tryRender();
  }

  // Phase 3: shrink/omit optional templateId attribute.
  while (byteLen(content) > maxBytes && includeTemplateId) {
    if (templateMaxChars > 16) {
      templateMaxChars = Math.max(16, templateMaxChars - 16);
    } else {
      includeTemplateId = false;
    }
    content = tryRender();
  }

  // Phase 4: drop whole trailing advisor lines (never slicing mid-tag or contract).
  while (byteLen(content) > maxBytes && selected.length > 0) {
    selected = selected.slice(0, selected.length - 1);
    content = tryRender();
  }

  return {
    content,
    hash: sha256HexSync(content),
    advisorCount: selected.length,
  };
}
