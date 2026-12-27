/**
 * Unified linear scanner for all 5 reusable inline reference token families:
 * - Cloud Doc: `[CloudDoc: <name> | id=<docId>]`
 * - Remote Desktop / controlled node: `[RemoteDesktop: <name> | id=<id>]`, `^^(<id>)`, `^^(<id>)-(<name>)`
 * - Server: `::(<serverId>)`, `::(<serverId>)-(<name>)`
 * - Agent Skill: `$$(<name>)`, `$$(<name>@<source>)`
 * - Alias: `;;(<name>)`
 *
 * Reuses the canonical shared/web scanners with zero duplicated regexes.
 */
import { CLOUD_DOC_CITATION_PREFIX } from '@shared/cloud-docs.js';
import { REMOTE_DESKTOP_CITATION_PREFIX } from '@shared/remote-desktop-reference.js';
import {
  MACHINE_MARKER_PREFIX,
  splitTextByRemoteDesktopAndMachineReferences,
} from '@shared/machine-reference.js';
import {
  SERVER_MARKER_PREFIX,
  splitTextByServerReferences,
} from '@shared/server-reference.js';
import {
  AGENT_SKILL_REFERENCE_MARKER,
  splitTextByAgentSkillReferences,
} from '@shared/agent-skill-references.js';
import {
  ALIAS_MARKER_PREFIX,
  splitTextByAliasReferences,
} from '@shared/alias-types.js';
import {
  QUICK_COLLAB_MARKER_PREFIX,
  splitTextByQuickCollabReferences,
} from '@shared/quick-collab-agents.js';
import { splitTextByCloudDocQuoteTags } from '../cloud-docs-reference.js';

export type InlineReferenceTokenKind =
  | 'cloud_doc'
  | 'remote_desktop'
  | 'server_ref'
  | 'quick_collab_ref'
  | 'skill'
  | 'alias';

export interface InlineReferenceTokenSegment {
  type: 'token';
  kind: InlineReferenceTokenKind;
  raw: string;
  label: string;
  id?: string;
  sessionKey?: string;
  source?: string;
  start: number;
  end: number;
}

export interface InlineReferenceTextSegment {
  type: 'text';
  raw: string;
  start: number;
  end: number;
}

export type InlineReferenceSegment = InlineReferenceTextSegment | InlineReferenceTokenSegment;

/** Fast check for whether text may contain any supported inline reference token prefix. */
export function mayContainInlineReferenceToken(text: string): boolean {
  if (!text) return false;
  return (
    text.includes(CLOUD_DOC_CITATION_PREFIX)
    || text.includes(REMOTE_DESKTOP_CITATION_PREFIX)
    || text.includes(MACHINE_MARKER_PREFIX)
    || text.includes(SERVER_MARKER_PREFIX)
    || text.includes(QUICK_COLLAB_MARKER_PREFIX)
    || text.includes(AGENT_SKILL_REFERENCE_MARKER)
    || text.includes(ALIAS_MARKER_PREFIX)
  );
}

function pushTextSegment(
  out: InlineReferenceSegment[],
  raw: string,
  start: number,
  end: number,
): void {
  if (!raw || start >= end) return;
  const prev = out[out.length - 1];
  if (prev && prev.type === 'text' && prev.end === start) {
    prev.raw += raw;
    prev.end = end;
    return;
  }
  out.push({ type: 'text', raw, start, end });
}

/**
 * Split `text` into contiguous text and inline reference token segments with
 * exact `[start, end)` UTF-16 offsets in strict O(n) linear time.
 */
export function splitInlineReferenceTokens(text: string): InlineReferenceSegment[] {
  if (!text) return [];
  if (!mayContainInlineReferenceToken(text)) {
    return [{ type: 'text', raw: text, start: 0, end: text.length }];
  }

  const out: InlineReferenceSegment[] = [];
  for (const quoteSeg of splitTextByCloudDocQuoteTags(text)) {
    if (quoteSeg.type === 'cloud_doc' && quoteSeg.docId) {
      out.push({
        type: 'token',
        kind: 'cloud_doc',
        raw: quoteSeg.value,
        label: quoteSeg.label ?? quoteSeg.docId,
        id: quoteSeg.docId,
        start: quoteSeg.start,
        end: quoteSeg.end,
      });
      continue;
    }

    for (const rdSeg of splitTextByRemoteDesktopAndMachineReferences(quoteSeg.value)) {
      const rdBase = quoteSeg.start + rdSeg.start;
      if (rdSeg.type === 'remote_desktop' && rdSeg.targetId) {
        out.push({
          type: 'token',
          kind: 'remote_desktop',
          raw: rdSeg.value,
          label: rdSeg.label ?? rdSeg.targetId,
          id: rdSeg.targetId,
          start: rdBase,
          end: rdBase + rdSeg.value.length,
        });
        continue;
      }

      for (const skillSeg of splitTextByAgentSkillReferences(rdSeg.value)) {
        const skillBase = rdBase + skillSeg.start;
        if (skillSeg.type === 'skill' && skillSeg.name) {
          out.push({
            type: 'token',
            kind: 'skill',
            raw: skillSeg.value,
            label: skillSeg.name,
            ...(skillSeg.source ? { source: skillSeg.source } : {}),
            start: skillBase,
            end: skillBase + skillSeg.value.length,
          });
          continue;
        }

        for (const serverSeg of splitTextByServerReferences(skillSeg.value)) {
          const serverBase = skillBase + serverSeg.start;
          if (serverSeg.type === 'server_ref' && serverSeg.serverId) {
            out.push({
              type: 'token',
              kind: 'server_ref',
              raw: serverSeg.value,
              label: serverSeg.label ?? serverSeg.serverId,
              id: serverSeg.serverId,
              start: serverBase,
              end: serverBase + serverSeg.value.length,
            });
            continue;
          }

          for (const qcSeg of splitTextByQuickCollabReferences(serverSeg.value)) {
            const qcBase = serverBase + qcSeg.start;
            if (qcSeg.type === 'quick_collab_ref' && qcSeg.serverId && qcSeg.sessionKey) {
              out.push({
                type: 'token',
                kind: 'quick_collab_ref',
                raw: qcSeg.value,
                label: qcSeg.alias ?? qcSeg.sessionKey,
                id: qcSeg.serverId,
                sessionKey: qcSeg.sessionKey,
                start: qcBase,
                end: qcBase + qcSeg.value.length,
              });
              continue;
            }

            for (const aliasSeg of splitTextByAliasReferences(qcSeg.value)) {
              const aliasBase = qcBase + aliasSeg.start;
              if (aliasSeg.type === 'alias' && aliasSeg.name) {
                out.push({
                  type: 'token',
                  kind: 'alias',
                  raw: aliasSeg.value,
                  label: aliasSeg.name,
                  start: aliasBase,
                  end: aliasBase + aliasSeg.value.length,
                });
                continue;
              }
              pushTextSegment(out, aliasSeg.value, aliasBase, aliasBase + aliasSeg.value.length);
            }
          }
        }
      }
    }
  }

  return out;
}

/**
 * Find an inline reference token impacted by a caret offset:
 * - `'backward'`: token covers `start < offset <= end` (Backspace right after or inside token)
 * - `'forward'`: token covers `start <= offset < end` (Delete right before or inside token)
 * - `'inside'`: token covers `start < offset < end` (caret strictly inside token)
 */
export function findInlineReferenceTokenAtOffset(
  text: string,
  offset: number,
  direction: 'backward' | 'forward' | 'inside',
): InlineReferenceTokenSegment | null {
  if (!text || !Number.isFinite(offset) || offset < 0 || offset > text.length) {
    return null;
  }
  if (!mayContainInlineReferenceToken(text)) {
    return null;
  }
  for (const seg of splitInlineReferenceTokens(text)) {
    if (seg.type !== 'token') continue;
    if (direction === 'backward' && seg.start < offset && offset <= seg.end) {
      return seg;
    }
    if (direction === 'forward' && seg.start <= offset && offset < seg.end) {
      return seg;
    }
    if (direction === 'inside' && seg.start < offset && offset < seg.end) {
      return seg;
    }
  }
  return null;
}
