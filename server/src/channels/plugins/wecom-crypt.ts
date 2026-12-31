/**
 * Official WeCom (Enterprise WeChat) WXBizMsgCrypt helper.
 * Implements SHA-1 signature verification, 32-byte PKCS#7 padding,
 * AES-256-CBC encryption/decryption (IV = first 16 bytes of decoded AES key),
 * and minimal XML tag extraction without external dependencies.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { timingSafeStringEqual } from '../security.js';

const PKCS7_BLOCK_SIZE = 32;

export function decodeWeComAesKey(encodingAesKey: string): Buffer {
  const trimmed = encodingAesKey.trim();
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(trimmed)) {
    throw new Error('wecom_invalid_aes_key');
  }
  const padded = trimmed.endsWith('=') ? trimmed : `${trimmed}=`;
  const key = Buffer.from(padded, 'base64');
  if (key.length !== 32) {
    throw new Error('wecom_invalid_aes_key_length');
  }
  return key;
}

export function computeWeComSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  const sorted = [token, timestamp, nonce, encrypt].sort().join('');
  return createHash('sha1').update(sorted, 'utf8').digest('hex');
}

export function verifyWeComSignature(
  token: string | undefined,
  timestamp: string | null | undefined,
  nonce: string | null | undefined,
  encrypt: string | null | undefined,
  signature: string | null | undefined,
): boolean {
  if (!token || !timestamp || !nonce || !encrypt || !signature) return false;
  const provided = signature.trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(provided)) return false;
  const expected = computeWeComSignature(token, timestamp, nonce, encrypt);
  return timingSafeStringEqual(provided, expected);
}

export function pkcs7Pad32(data: Buffer): Buffer {
  const rem = data.length % PKCS7_BLOCK_SIZE;
  const padLen = rem === 0 ? PKCS7_BLOCK_SIZE : PKCS7_BLOCK_SIZE - rem;
  return Buffer.concat([data, Buffer.alloc(padLen, padLen)]);
}

export function pkcs7Unpad32(data: Buffer): Buffer {
  if (data.length === 0 || data.length % PKCS7_BLOCK_SIZE !== 0) {
    throw new Error('wecom_invalid_pkcs7_block_length');
  }
  const padLen = data[data.length - 1]!;
  if (padLen < 1 || padLen > PKCS7_BLOCK_SIZE || padLen > data.length) {
    throw new Error('wecom_invalid_pkcs7_padding');
  }
  for (let i = data.length - padLen; i < data.length; i++) {
    if (data[i] !== padLen) {
      throw new Error('wecom_invalid_pkcs7_padding_bytes');
    }
  }
  return data.subarray(0, data.length - padLen);
}

export function encryptWeComMessage(plaintext: string, encodingAesKey: string, receiveId: string): string {
  const key = decodeWeComAesKey(encodingAesKey);
  const iv = key.subarray(0, 16);
  const randomPrefix = randomBytes(16);
  const msgBuf = Buffer.from(plaintext, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const receiveIdBuf = Buffer.from(receiveId, 'utf8');
  const padded = pkcs7Pad32(Buffer.concat([randomPrefix, lenBuf, msgBuf, receiveIdBuf]));

  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

export function decryptWeComMessage(encryptBase64: string, encodingAesKey: string, expectedReceiveId: string): string {
  const key = decodeWeComAesKey(encodingAesKey);
  const iv = key.subarray(0, 16);
  const cipherBuf = Buffer.from(encryptBase64.trim(), 'base64');
  if (cipherBuf.length === 0 || cipherBuf.length % PKCS7_BLOCK_SIZE !== 0) {
    throw new Error('wecom_invalid_ciphertext_length');
  }
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const decrypted = pkcs7Unpad32(Buffer.concat([decipher.update(cipherBuf), decipher.final()]));
  if (decrypted.length < 20) {
    throw new Error('wecom_decrypted_payload_too_short');
  }
  const msgLen = decrypted.readUInt32BE(16);
  const msgStart = 20;
  const msgEnd = msgStart + msgLen;
  if (msgEnd > decrypted.length) {
    throw new Error('wecom_invalid_message_length');
  }
  const msg = decrypted.subarray(msgStart, msgEnd).toString('utf8');
  const receiveId = decrypted.subarray(msgEnd).toString('utf8');
  if (expectedReceiveId && receiveId !== expectedReceiveId) {
    throw new Error('wecom_receive_id_mismatch');
  }
  return msg;
}

export function extractWeComXmlTag(xml: string, tag: string): string | undefined {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cdataRe = new RegExp(`<${escapedTag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${escapedTag}>`, 'i');
  const cdataMatch = xml.match(cdataRe);
  if (cdataMatch) return cdataMatch[1]!;
  const plainRe = new RegExp(`<${escapedTag}>([\\s\\S]*?)</${escapedTag}>`, 'i');
  const plainMatch = xml.match(plainRe);
  if (!plainMatch) return undefined;
  return plainMatch[1]!
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

export interface WeComMessageFields {
  fromUserName?: string;
  toUserName?: string;
  msgType?: string;
  content?: string;
  msgId?: string;
  mediaId?: string;
  picUrl?: string;
  fileName?: string;
  event?: string;
  eventKey?: string;
  optionId?: string;
  raw: Record<string, unknown> | { xml: string };
}

function pickStr(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

/**
 * Parse decrypted WeCom callback plaintext supporting both XML and JSON formats.
 */
export function parseDecryptedWeComPayload(plaintext: string): WeComMessageFields | null {
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      parsed = obj as Record<string, unknown>;
    } catch {
      return null;
    }
    const textObj = parsed.text as Record<string, unknown> | undefined;
    const imageObj = parsed.image as Record<string, unknown> | undefined;
    const fileObj = parsed.file as Record<string, unknown> | undefined;
    const voiceObj = parsed.voice as Record<string, unknown> | undefined;
    const cardEvent = parsed.template_card_event as Record<string, unknown> | undefined;
    const nestedEvent = parsed.event as Record<string, unknown> | undefined;
    return {
      fromUserName: pickStr(parsed, 'FromUserName', 'from_user_name', 'fromUserName')
        ?? (typeof parsed.from === 'object' && parsed.from ? pickStr(parsed.from as Record<string, unknown>, 'userid', 'user_id') : undefined),
      toUserName: pickStr(parsed, 'ToUserName', 'to_user_name', 'toUserName'),
      msgType: pickStr(parsed, 'MsgType', 'msg_type', 'msgtype'),
      content: pickStr(parsed, 'Content', 'content') ?? (textObj ? pickStr(textObj, 'content') : undefined),
      msgId: pickStr(parsed, 'MsgId', 'msg_id', 'msgid'),
      mediaId: pickStr(parsed, 'MediaId', 'media_id', 'mediaId')
        ?? (imageObj ? pickStr(imageObj, 'media_id', 'mediaId') : undefined)
        ?? (fileObj ? pickStr(fileObj, 'media_id', 'mediaId') : undefined)
        ?? (voiceObj ? pickStr(voiceObj, 'media_id', 'mediaId') : undefined),
      picUrl: pickStr(parsed, 'PicUrl', 'pic_url', 'picUrl')
        ?? (imageObj ? pickStr(imageObj, 'url', 'pic_url') : undefined),
      fileName: pickStr(parsed, 'FileName', 'file_name', 'fileName')
        ?? (fileObj ? pickStr(fileObj, 'name', 'file_name', 'filename') : undefined),
      event: pickStr(parsed, 'Event', 'event_type')
        ?? (typeof parsed.event === 'string' ? parsed.event : undefined)
        ?? (nestedEvent ? pickStr(nestedEvent, 'eventtype', 'event_type', 'event') : undefined)
        ?? (cardEvent ? 'template_card_event' : undefined),
      eventKey: pickStr(parsed, 'EventKey', 'event_key', 'eventKey')
        ?? (cardEvent ? pickStr(cardEvent, 'event_key', 'eventKey') : undefined)
        ?? (nestedEvent ? pickStr(nestedEvent, 'event_key', 'eventKey') : undefined),
      optionId: pickStr(parsed, 'OptionId', 'option_id', 'optionId')
        ?? (cardEvent ? pickStr(cardEvent, 'option_id', 'optionId') : undefined),
      raw: parsed,
    };
  }
  return {
    fromUserName: extractWeComXmlTag(trimmed, 'FromUserName'),
    toUserName: extractWeComXmlTag(trimmed, 'ToUserName'),
    msgType: extractWeComXmlTag(trimmed, 'MsgType'),
    content: extractWeComXmlTag(trimmed, 'Content'),
    msgId: extractWeComXmlTag(trimmed, 'MsgId'),
    mediaId: extractWeComXmlTag(trimmed, 'MediaId'),
    picUrl: extractWeComXmlTag(trimmed, 'PicUrl'),
    fileName: extractWeComXmlTag(trimmed, 'FileName'),
    event: extractWeComXmlTag(trimmed, 'Event'),
    eventKey: extractWeComXmlTag(trimmed, 'EventKey'),
    optionId: extractWeComXmlTag(trimmed, 'OptionId'),
    raw: { xml: trimmed },
  };
}

export function parseWeComEncryptedEnvelope(rawBody: string): string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as { encrypt?: unknown; Encrypt?: unknown };
      if (typeof obj.encrypt === 'string' && obj.encrypt.trim()) return obj.encrypt.trim();
      if (typeof obj.Encrypt === 'string' && obj.Encrypt.trim()) return obj.Encrypt.trim();
      return null;
    } catch {
      return null;
    }
  }
  return extractWeComXmlTag(trimmed, 'Encrypt') ?? null;
}
