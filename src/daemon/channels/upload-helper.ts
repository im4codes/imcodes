import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import {
  CHANNEL_LIMITS,
  type ChannelAttachment,
} from '../../../shared/channel-plugins.js';

export interface ReadyChannelFileUpload {
  name: string;
  bytes: Buffer;
  mimeType: string;
}

export interface PreparedChannelAttachments {
  uploads: ReadyChannelFileUpload[];
  links: ChannelAttachment[];
  unreadable: string[];
}

function safeUploadName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/')).replace(/[\r\n"]/g, '_').trim();
  return base.slice(0, 120) || 'attachment';
}

/**
 * Resolve outbound attachments into real uploadable file buffers (from localPath
 * or contentBase64), real remote links (http(s) URL or cloudDocId), and any
 * unreadable local-only entries so senders never claim success while dropping files.
 */
export function prepareChannelAttachments(attachments?: readonly ChannelAttachment[]): PreparedChannelAttachments {
  const uploads: ReadyChannelFileUpload[] = [];
  const links: ChannelAttachment[] = [];
  const unreadable: string[] = [];

  if (!attachments || attachments.length === 0) {
    return { uploads, links, unreadable };
  }

  for (const att of attachments.slice(0, CHANNEL_LIMITS.MAX_ATTACHMENTS)) {
    const name = safeUploadName(att.name || att.localPath || 'attachment');
    const mimeType = att.mimeType?.trim() || 'application/octet-stream';

    if (att.url && (att.url.startsWith('http://') || att.url.startsWith('https://'))) {
      links.push(att);
      continue;
    }

    if (att.contentBase64) {
      try {
        const bytes = Buffer.from(att.contentBase64, 'base64');
        if (bytes.byteLength > 0 && bytes.byteLength <= CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) {
          uploads.push({ name, bytes, mimeType });
          continue;
        }
        unreadable.push(name);
      } catch {
        unreadable.push(name);
      }
      continue;
    }

    if (att.localPath) {
      try {
        const st = statSync(att.localPath);
        if (st.isFile() && st.size > 0 && st.size <= CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) {
          const bytes = readFileSync(att.localPath);
          uploads.push({ name, bytes, mimeType });
          continue;
        }
        unreadable.push(name);
      } catch {
        unreadable.push(name);
      }
      continue;
    }

    if (att.cloudDocId) {
      links.push(att);
      continue;
    }

    unreadable.push(name);
  }

  return { uploads, links, unreadable };
}

export function attachBase64ToLocalAttachments(attachments?: readonly ChannelAttachment[]): ChannelAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.slice(0, CHANNEL_LIMITS.MAX_ATTACHMENTS).map((att) => {
    if (att.url || att.contentBase64 || !att.localPath) return att;
    try {
      const st = statSync(att.localPath);
      if (!st.isFile() || st.size <= 0 || st.size > CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) return att;
      return {
        ...att,
        contentBase64: readFileSync(att.localPath).toString('base64'),
        sizeBytes: st.size,
      };
    } catch {
      return att;
    }
  });
}
