/**
 * Lightweight Quick-Collab attachment reference helpers.
 *
 * The browser/mobile client uploads attachments ONCE to the active host server.
 * When sending `@all`/`@member` across servers, it sends ONLY lightweight JSON
 * `originAttachments` metadata — remote target daemons pull directly from the
 * host via P2P (or R2 presigned relay when enabled), with zero browser re-upload
 * and zero IM.codes HTTP Server byte relay.
 */
import type { QuickCollabOriginAttachment } from '@shared/quick-collab-agents.js';

export interface QuickCollabComposerAttachment {
  path: string;
  name?: string;
  seq: number;
  id?: string;
}

export function formatQuickCollabAttachmentRefs(
  attachments: readonly Pick<QuickCollabComposerAttachment, 'seq' | 'path'>[],
): string {
  return attachments.map((a) => `#${a.seq}:(${a.path})`).join(' ');
}

export function prependAttachmentRefsToBody(
  body: string,
  attachments: readonly Pick<QuickCollabComposerAttachment, 'seq' | 'path'>[],
): string {
  if (attachments.length === 0) return body;
  const refs = formatQuickCollabAttachmentRefs(attachments);
  return body ? `${refs} ${body}` : refs;
}

/**
 * Place `#1:(<hostPath>)` right before the body text while keeping any leading
 * `@(<serverId>/<sessionKey>)-(<alias>)` capsules at the very start of `displayText`.
 * When `body` is empty (pure-image send), appends refs after the mention capsule.
 */
export function injectAttachmentRefsIntoDisplayText(
  displayText: string,
  body: string,
  attachments: readonly Pick<QuickCollabComposerAttachment, 'seq' | 'path'>[],
): string {
  if (attachments.length === 0) return displayText;
  const refs = formatQuickCollabAttachmentRefs(attachments);
  if (!body) {
    return displayText ? `${displayText} ${refs}` : refs;
  }
  if (displayText.endsWith(body)) {
    const prefix = displayText.slice(0, displayText.length - body.length);
    if (prefix.length > 0) {
      return `${prefix}${refs} ${body}`;
    }
  }
  return displayText ? `${refs} ${displayText}` : refs;
}

export function buildQuickCollabOriginAttachments(
  attachments: readonly QuickCollabComposerAttachment[],
): QuickCollabOriginAttachment[] {
  return attachments.map((a) => ({
    seq: a.seq,
    path: a.path,
    ...(a.name ? { name: a.name } : {}),
    ...(a.id ? { attachmentId: a.id } : {}),
  }));
}
