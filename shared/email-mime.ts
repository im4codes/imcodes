/**
 * Pure runtime-neutral RFC-2822 / MIME parsing and construction helpers
 * shared between daemon and server email channel plugins.
 */

export interface ParsedEmailAttachment {
  name: string;
  mimeType: string;
  contentBase64: string;
  sizeBytes: number;
}

export interface ParsedEmailMessage {
  headers: Record<string, string>;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  fromAddress: string;
  fromName?: string;
  toAddress: string;
  subject: string;
  text: string;
  attachments: ParsedEmailAttachment[];
}

export interface OutboundEmailAttachment {
  name: string;
  mimeType: string;
  contentBase64: string;
}

export interface BuildEmailMessageInput {
  from: string;
  to: string;
  subject: string;
  text: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: OutboundEmailAttachment[];
}

const APPROVAL_SUBJECT_TAG_RE = /\[IMCodes-Approval:([A-Za-z0-9_-]{6,128})\]/i;

export function formatEmailApprovalSubject(subject: string, token: string): string {
  const cleanSubject = sanitizeEmailHeaderValue(subject || 'IM.codes Approval');
  if (APPROVAL_SUBJECT_TAG_RE.test(cleanSubject)) return cleanSubject;
  return `${cleanSubject} [IMCodes-Approval:${token}]`;
}

export function extractEmailApprovalToken(subject: string | undefined): string | null {
  if (!subject) return null;
  const match = subject.match(APPROVAL_SUBJECT_TAG_RE);
  return match ? match[1]! : null;
}

export function sanitizeEmailHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

export function encodeBase64Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/[\s\r\n]+/g, '');
  if (!cleaned) return new Uint8Array(0);
  try {
    const binary = atob(cleaned);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeBytesWithCharset(bytes: Uint8Array, charset = 'utf-8'): string {
  const normalized = charset.trim().toLowerCase().replace(/^["']|["']$/g, '') || 'utf-8';
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

export function decodeQuotedPrintableToBytes(input: string): Uint8Array {
  const unfolded = input.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    const ch = unfolded[i]!;
    if (ch === '=' && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(ch.charCodeAt(0) & 0xff);
  }
  return new Uint8Array(out);
}

export function decodeMimeEncodedWords(value: string): string {
  if (!value) return '';
  // RFC 2047: collapse linear whitespace between adjacent encoded words.
  const collapsed = value.replace(/(\?=)[\r\n \t]+(=\?)/g, '$1$2');
  return collapsed.replace(/=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g, (_m, charset: string, enc: string, payload: string) => {
    const upper = enc.toUpperCase();
    if (upper === 'B') {
      return decodeBytesWithCharset(decodeBase64ToBytes(payload), charset);
    }
    const qText = payload.replace(/_/g, ' ');
    return decodeBytesWithCharset(decodeQuotedPrintableToBytes(qText), charset);
  });
}

export function encodeMimeHeaderUtf8(value: string): string {
  const clean = sanitizeEmailHeaderValue(value);
  if (!clean) return '';
  // Pure printable ASCII needs no RFC 2047 wrapping.
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${encodeBase64Utf8(clean)}?=`;
}

export function extractEmailAddress(raw: string): { address: string; name?: string } {
  const decoded = decodeMimeEncodedWords(raw).trim();
  const angle = decoded.match(/^(.*?)<([^>]+)>/);
  if (angle) {
    const name = angle[1]!.trim().replace(/^["']|["']$/g, '').trim();
    const address = angle[2]!.trim().toLowerCase();
    return name ? { address, name } : { address };
  }
  const bare = decoded.match(/[^\s,;<>]+@[^\s,;<>]+/);
  return { address: (bare ? bare[0]! : decoded).trim().toLowerCase() };
}

export function extractMessageIdList(raw: string | undefined): string[] {
  if (!raw) return [];
  const matches = raw.match(/<[^>]+>/g);
  if (matches && matches.length > 0) {
    return matches.map((m) => m.trim());
  }
  const trimmed = raw.trim();
  return trimmed ? [trimmed] : [];
}

function splitHeaderAndBody(raw: string): { headerBlock: string; bodyBlock: string } {
  const crlfIdx = raw.indexOf('\r\n\r\n');
  const lfIdx = raw.indexOf('\n\n');
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headerBlock: raw.slice(0, crlfIdx), bodyBlock: raw.slice(crlfIdx + 4) };
  }
  if (lfIdx !== -1) {
    return { headerBlock: raw.slice(0, lfIdx), bodyBlock: raw.slice(lfIdx + 2) };
  }
  return { headerBlock: raw, bodyBlock: '' };
}

function parseHeaders(headerBlock: string): Record<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }
  return headers;
}

function getHeaderParam(headerValue: string | undefined, paramName: string): string | undefined {
  if (!headerValue) return undefined;
  const re = new RegExp(`(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const match = headerValue.match(re);
  const val = (match?.[1] ?? match?.[2] ?? '').trim();
  return val ? decodeMimeEncodedWords(val) : undefined;
}

function decodeBodyContent(rawBody: string, encoding: string | undefined, charset: string | undefined): Uint8Array {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    return decodeBase64ToBytes(rawBody);
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableToBytes(rawBody);
  }
  const bytes = new TextEncoder().encode(rawBody);
  if (charset && charset.toLowerCase() !== 'utf-8') {
    return bytes;
  }
  return bytes;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .trim();
}

function parseMimeEntity(
  raw: string,
  textParts: string[],
  htmlParts: string[],
  attachments: ParsedEmailAttachment[],
  maxAttachmentBytes: number,
  maxAttachments: number,
): void {
  const { headerBlock, bodyBlock } = splitHeaderAndBody(raw);
  const headers = parseHeaders(headerBlock);
  const contentType = headers['content-type'] ?? 'text/plain; charset=utf-8';
  const baseType = contentType.split(';')[0]!.trim().toLowerCase();
  const charset = getHeaderParam(contentType, 'charset') ?? 'utf-8';
  const transferEncoding = headers['content-transfer-encoding'];
  const disposition = headers['content-disposition'] ?? '';
  const isAttachment = disposition.toLowerCase().includes('attachment');
  const filename = getHeaderParam(disposition, 'filename') ?? getHeaderParam(contentType, 'name');

  if (baseType.startsWith('multipart/')) {
    const boundary = getHeaderParam(contentType, 'boundary');
    if (boundary) {
      const delimiter = `--${boundary}`;
      const segments = bodyBlock.split(delimiter);
      for (let i = 1; i < segments.length; i += 1) {
        const seg = segments[i]!;
        if (seg.startsWith('--')) break;
        const cleaned = seg.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
        if (!cleaned.trim()) continue;
        parseMimeEntity(cleaned, textParts, htmlParts, attachments, maxAttachmentBytes, maxAttachments);
      }
      return;
    }
  }

  if (isAttachment || (filename && baseType !== 'text/plain' && baseType !== 'text/html')) {
    if (attachments.length >= maxAttachments) return;
    const rawBytes = decodeBodyContent(bodyBlock.trim(), transferEncoding, charset);
    if (rawBytes.byteLength > 0 && rawBytes.byteLength <= maxAttachmentBytes) {
      attachments.push({
        name: (filename || 'attachment').replace(/[\r\n"]/g, '_').slice(0, 120),
        mimeType: baseType || 'application/octet-stream',
        contentBase64: bytesToBase64(rawBytes),
        sizeBytes: rawBytes.byteLength,
      });
    }
    return;
  }

  const bytes = decodeBodyContent(bodyBlock, transferEncoding, charset);
  const decoded = decodeBytesWithCharset(bytes, charset).trim();
  if (!decoded) return;
  if (baseType === 'text/html') {
    htmlParts.push(decoded);
  } else {
    textParts.push(decoded);
  }
}

export function parseMimeEmail(
  raw: string,
  opts?: { maxAttachmentBytes?: number; maxAttachments?: number },
): ParsedEmailMessage {
  const { headerBlock } = splitHeaderAndBody(raw);
  const headers = parseHeaders(headerBlock);
  const textParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: ParsedEmailAttachment[] = [];

  parseMimeEntity(
    raw,
    textParts,
    htmlParts,
    attachments,
    opts?.maxAttachmentBytes ?? 10 * 1024 * 1024,
    opts?.maxAttachments ?? 10,
  );

  const from = extractEmailAddress(headers.from ?? '');
  const to = extractEmailAddress(headers.to ?? '');
  const subject = decodeMimeEncodedWords(headers.subject ?? '').trim();
  const messageId = extractMessageIdList(headers['message-id'])[0];
  const inReplyTo = extractMessageIdList(headers['in-reply-to'])[0];
  const references = extractMessageIdList(headers.references);
  const text = textParts.length > 0
    ? textParts.join('\n\n')
    : htmlParts.length > 0
      ? stripHtmlTags(htmlParts.join('\n\n'))
      : '';

  return {
    headers,
    messageId,
    inReplyTo,
    references,
    fromAddress: from.address,
    fromName: from.name,
    toAddress: to.address,
    subject,
    text,
    attachments,
  };
}

export function stripQuotedEmailReply(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) break;
    if (/^On .+ wrote:\s*$/i.test(trimmed)) break;
    if (/^在.+写道[:：]\s*$/u.test(trimmed)) break;
    if (/^在.+寫道[:：]\s*$/u.test(trimmed)) break;
    if (/^-{2,}\s*(?:Original Message|原始邮件|原始郵件)\s*-{2,}$/i.test(trimmed)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

function wrapBase64Lines(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join('\r\n');
}

export function buildMimeEmail(input: BuildEmailMessageInput): string {
  const headers: string[] = [
    `From: ${sanitizeEmailHeaderValue(input.from)}`,
    `To: ${sanitizeEmailHeaderValue(input.to)}`,
    `Subject: ${encodeMimeHeaderUtf8(input.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
  ];
  if (input.messageId) {
    headers.push(`Message-ID: ${sanitizeEmailHeaderValue(input.messageId)}`);
  }
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${sanitizeEmailHeaderValue(input.inReplyTo)}`);
  }
  if (input.references && input.references.length > 0) {
    headers.push(`References: ${input.references.map(sanitizeEmailHeaderValue).join(' ')}`);
  }

  const attachments = input.attachments ?? [];
  if (attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset=UTF-8');
    headers.push('Content-Transfer-Encoding: base64');
    return `${headers.join('\r\n')}\r\n\r\n${wrapBase64Lines(encodeBase64Utf8(input.text))}\r\n`;
  }

  const boundary = `imcodes_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts: string[] = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64Lines(encodeBase64Utf8(input.text)),
  ];

  for (const att of attachments) {
    const safeName = sanitizeEmailHeaderValue(att.name || 'attachment').replace(/["\\]/g, '_');
    const safeMime = sanitizeEmailHeaderValue(att.mimeType || 'application/octet-stream');
    const encodedName = encodeMimeHeaderUtf8(safeName);
    parts.push(
      `--${boundary}`,
      `Content-Type: ${safeMime}; name="${encodedName}"`,
      `Content-Disposition: attachment; filename="${encodedName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64Lines(att.contentBase64.replace(/[\s\r\n]+/g, '')),
    );
  }
  parts.push(`--${boundary}--`, '');
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
}
