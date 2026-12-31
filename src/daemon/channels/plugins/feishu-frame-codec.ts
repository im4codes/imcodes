/**
 * Minimal dependency-free Protobuf wire codec for Feishu/Lark WebSocket `pbbp2.Frame`.
 *
 * Proto definition (official Feishu long-connection framing):
 *   message Header { string key = 1; string value = 2; }
 *   message Frame {
 *     uint64 SeqID = 1;
 *     uint64 LogID = 2;
 *     int32  service = 3;
 *     int32  method = 4;             // 0 = control (ping/pong), 1 = data (event/card)
 *     repeated Header headers = 5;
 *     string payload_encoding = 6;
 *     string payload_type = 7;
 *     bytes  payload = 8;
 *     string LogIDNew = 9;
 *   }
 */

export const FEISHU_FRAME_METHOD = {
  CONTROL: 0,
  DATA: 1,
} as const;

export interface FeishuFrameHeader {
  key: string;
  value: string;
}

export interface FeishuFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
  logIdNew?: string;
}

const WIRE_VARINT = 0;
const WIRE_LENGTH_DELIMITED = 2;

function encodeVarint(value: bigint): Buffer {
  let v = BigInt.asUintN(64, value);
  const bytes: number[] = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint(BigInt((fieldNumber << 3) | wireType));
}

function encodeBytesField(fieldNumber: number, data: Buffer): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, WIRE_LENGTH_DELIMITED), encodeVarint(BigInt(data.length)), data]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'));
}

function encodeHeader(header: FeishuFrameHeader): Buffer {
  return Buffer.concat([
    encodeStringField(1, header.key),
    encodeStringField(2, header.value),
  ]);
}

export function encodeFeishuFrame(frame: FeishuFrame): Buffer {
  const parts: Buffer[] = [];
  if (frame.seqId !== 0n) {
    parts.push(encodeTag(1, WIRE_VARINT), encodeVarint(frame.seqId));
  }
  if (frame.logId !== 0n) {
    parts.push(encodeTag(2, WIRE_VARINT), encodeVarint(frame.logId));
  }
  if (frame.service !== 0) {
    parts.push(encodeTag(3, WIRE_VARINT), encodeVarint(BigInt(frame.service)));
  }
  if (frame.method !== 0) {
    parts.push(encodeTag(4, WIRE_VARINT), encodeVarint(BigInt(frame.method)));
  }
  for (const h of frame.headers) {
    parts.push(encodeBytesField(5, encodeHeader(h)));
  }
  if (frame.payloadEncoding) {
    parts.push(encodeStringField(6, frame.payloadEncoding));
  }
  if (frame.payloadType) {
    parts.push(encodeStringField(7, frame.payloadType));
  }
  if (frame.payload && frame.payload.length > 0) {
    parts.push(encodeBytesField(8, frame.payload));
  }
  if (frame.logIdNew) {
    parts.push(encodeStringField(9, frame.logIdNew));
  }
  return Buffer.concat(parts);
}

function readVarint(buf: Buffer, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos]!;
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    if (shift > 63n) {
      throw new Error('feishu_protobuf_varint_overflow');
    }
  }
  throw new Error('feishu_protobuf_truncated_varint');
}

function skipField(buf: Buffer, offset: number, wireType: number): number {
  if (wireType === WIRE_VARINT) {
    return readVarint(buf, offset).nextOffset;
  }
  if (wireType === 1) {
    if (offset + 8 > buf.length) throw new Error('feishu_protobuf_truncated');
    return offset + 8;
  }
  if (wireType === WIRE_LENGTH_DELIMITED) {
    const len = readVarint(buf, offset);
    const next = len.nextOffset + Number(len.value);
    if (next > buf.length || len.value < 0n) throw new Error('feishu_protobuf_truncated');
    return next;
  }
  if (wireType === 5) {
    if (offset + 4 > buf.length) throw new Error('feishu_protobuf_truncated');
    return offset + 4;
  }
  throw new Error(`feishu_protobuf_unsupported_wire_type_${wireType}`);
}

function decodeHeader(buf: Buffer): FeishuFrameHeader {
  let key = '';
  let value = '';
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNo = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);
    if (wireType === WIRE_LENGTH_DELIMITED && (fieldNo === 1 || fieldNo === 2)) {
      const len = readVarint(buf, pos);
      const end = len.nextOffset + Number(len.value);
      if (end > buf.length || len.value < 0n) throw new Error('feishu_protobuf_truncated');
      const str = buf.subarray(len.nextOffset, end).toString('utf8');
      if (fieldNo === 1) key = str;
      else value = str;
      pos = end;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { key, value };
}

export function decodeFeishuFrame(raw: Buffer | Uint8Array): FeishuFrame {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const frame: FeishuFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNo = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);

    if (fieldNo === 1 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, pos);
      frame.seqId = v.value;
      pos = v.nextOffset;
    } else if (fieldNo === 2 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, pos);
      frame.logId = v.value;
      pos = v.nextOffset;
    } else if (fieldNo === 3 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, pos);
      frame.service = Number(BigInt.asIntN(32, v.value));
      pos = v.nextOffset;
    } else if (fieldNo === 4 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, pos);
      frame.method = Number(BigInt.asIntN(32, v.value));
      pos = v.nextOffset;
    } else if (fieldNo === 5 && wireType === WIRE_LENGTH_DELIMITED) {
      const len = readVarint(buf, pos);
      const end = len.nextOffset + Number(len.value);
      if (end > buf.length || len.value < 0n) throw new Error('feishu_protobuf_truncated');
      frame.headers.push(decodeHeader(buf.subarray(len.nextOffset, end)));
      pos = end;
    } else if ((fieldNo === 6 || fieldNo === 7 || fieldNo === 8 || fieldNo === 9) && wireType === WIRE_LENGTH_DELIMITED) {
      const len = readVarint(buf, pos);
      const end = len.nextOffset + Number(len.value);
      if (end > buf.length || len.value < 0n) throw new Error('feishu_protobuf_truncated');
      const slice = buf.subarray(len.nextOffset, end);
      if (fieldNo === 6) frame.payloadEncoding = slice.toString('utf8');
      else if (fieldNo === 7) frame.payloadType = slice.toString('utf8');
      else if (fieldNo === 8) frame.payload = Buffer.from(slice);
      else frame.logIdNew = slice.toString('utf8');
      pos = end;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return frame;
}

export function getFeishuHeader(frame: FeishuFrame, key: string): string | undefined {
  return frame.headers.find((h) => h.key === key)?.value;
}
