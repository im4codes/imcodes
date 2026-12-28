/**
 * Pure helper building the optional out-of-band `resolvedQuickCollabAgents`
 * hint carried on `session.send` for mid-sentence `@alias` or canonical
 * `@(<serverId>/<sessionKey>)-(<alias>)` mentions.
 */
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_SEND_FIELD,
  extractQuickCollabReferences,
  isQuickCollabSubSessionKey,
  sanitizeQuickCollabAlias,
  type QuickCollabAgentDto,
  type ResolvedQuickCollabAgentHint,
} from '@shared/quick-collab-agents.js';

function textMentionsPlainAlias(text: string, alias: string): boolean {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`@${escaped}(?=$|[\\s,.;:!?()\\[\\]{}<>"'\`，。；：！？、（）【】《》])`, 'iu');
  return re.test(text);
}

/**
 * Resolve quick-collab agent hints referenced in `text` (canonical capsule
 * markers first, then plain `@alias` / `@defaultName` mentions). Returns `{}`
 * when no agent is referenced so ordinary sends stay byte-identical.
 */
export function buildQuickCollabSendExtra(
  text: string,
  agents: readonly QuickCollabAgentDto[],
): Record<string, unknown> {
  if (!text || (!text.includes('@') && agents.length === 0)) {
    return {};
  }
  const byId = new Map<string, QuickCollabAgentDto>();
  for (const a of agents) {
    byId.set(`${a.targetServerId}\0${a.targetSessionKey}`, a);
  }

  const out: ResolvedQuickCollabAgentHint[] = [];
  const seen = new Set<string>();

  for (const ref of extractQuickCollabReferences(text)) {
    const key = `${ref.serverId}\0${ref.sessionKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const known = byId.get(key);
    const alias = sanitizeQuickCollabAlias(known?.effectiveAlias ?? ref.alias) ?? ref.sessionKey;
    out.push({
      alias,
      serverId: ref.serverId,
      sessionKey: ref.sessionKey,
      kind: known?.targetKind ?? (isQuickCollabSubSessionKey(ref.sessionKey) ? 'sub' : 'main'),
      ...(known?.defaultName ? { defaultName: known.defaultName } : {}),
      ...(known ? { online: known.online } : {}),
    });
    if (out.length >= QUICK_COLLAB_LIMITS.MAX_RESOLVED_HINTS) {
      return { [QUICK_COLLAB_SEND_FIELD]: out };
    }
  }

  if (text.includes('@')) {
    for (const a of agents) {
      const key = `${a.targetServerId}\0${a.targetSessionKey}`;
      if (seen.has(key)) continue;
      const eff = sanitizeQuickCollabAlias(a.effectiveAlias);
      const def = sanitizeQuickCollabAlias(a.defaultName);
      if (
        (eff && textMentionsPlainAlias(text, eff))
        || (def && (!eff || def.toLowerCase() !== eff.toLowerCase()) && textMentionsPlainAlias(text, def))
      ) {
        seen.add(key);
        out.push({
          alias: eff ?? a.targetSessionKey,
          serverId: a.targetServerId,
          sessionKey: a.targetSessionKey,
          kind: a.targetKind,
          defaultName: a.defaultName,
          online: a.online,
        });
        if (out.length >= QUICK_COLLAB_LIMITS.MAX_RESOLVED_HINTS) break;
      }
    }
  }

  return out.length > 0 ? { [QUICK_COLLAB_SEND_FIELD]: out } : {};
}
