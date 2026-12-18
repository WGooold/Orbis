/**
 * Pure TypeScript binary Protobuf codec for Feishu/Lark Long-Connection `pbbp2.Frame`.
 *
 * Wire schema (`pbbp2.proto`, proto2):
 *   message Header {
 *     required string key = 1;
 *     required string value = 2;
 *   }
 *   message Frame {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32 service = 3;
 *     required int32 method = 4; // 0 = CONTROL, 1 = DATA
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 */

export const PBBP2_METHOD_CONTROL = 0 as const;
export const PBBP2_METHOD_DATA = 1 as const;

export interface Pbbp2Header {
  key: string;
  value: string;
}

export interface Pbbp2Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: Pbbp2Header[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function getPbbp2Header(headers: readonly Pbbp2Header[], key: string): string | undefined {
  for (const h of headers) {
    if (h.key === key) return h.value;
  }
  return undefined;
}

export function setPbbp2Header(
  headers: readonly Pbbp2Header[],
  key: string,
  value: string,
): Pbbp2Header[] {
  const out: Pbbp2Header[] = [];
  let replaced = false;
  for (const h of headers) {
    if (h.key === key) {
      if (!replaced) {
        out.push({ key, value });
        replaced = true;
      }
    } else {
      out.push({ key: h.key, value: h.value });
    }
  }
  if (!replaced) {
    out.push({ key, value });
  }
  return out;
}

function encodeVarint(value: bigint, out: number[]): void {
  let v = BigInt.asUintN(64, value);
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
}

function encodeTag(fieldNumber: number, wireType: number, out: number[]): void {
  encodeVarint(BigInt((fieldNumber << 3) | wireType), out);
}

function encodeInt32Field(fieldNumber: number, value: number, out: number[]): void {
  encodeTag(fieldNumber, WIRE_VARINT, out);
  const int32 = value | 0;
  // Protobuf negative int32 varints are sign-extended to 64 bits.
  encodeVarint(int32 < 0 ? BigInt.asUintN(64, BigInt(int32)) : BigInt(int32), out);
}

function encodeUint64Field(fieldNumber: number, value: bigint, out: number[]): void {
  if (value < 0n) {
    throw new RangeError(`pbbp2 uint64 field ${fieldNumber} cannot be negative: ${value}`);
  }
  encodeTag(fieldNumber, WIRE_VARINT, out);
  encodeVarint(value, out);
}

function encodeBytesChunk(bytes: Uint8Array): Buffer {
  const prefix: number[] = [];
  encodeVarint(BigInt(bytes.byteLength), prefix);
  return Buffer.concat([Buffer.from(prefix), bytes]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  const tag: number[] = [];
  encodeTag(fieldNumber, WIRE_BYTES, tag);
  const encoded = textEncoder.encode(value);
  return Buffer.concat([Buffer.from(tag), encodeBytesChunk(encoded)]);
}

function encodeBytesField(fieldNumber: number, value: Uint8Array): Buffer {
  const tag: number[] = [];
  encodeTag(fieldNumber, WIRE_BYTES, tag);
  return Buffer.concat([Buffer.from(tag), encodeBytesChunk(value)]);
}

function encodeHeaderMessage(header: Pbbp2Header): Buffer {
  const body = Buffer.concat([
    encodeStringField(1, header.key),
    encodeStringField(2, header.value),
  ]);
  return encodeBytesField(5, body);
}

export function encodePbbp2Frame(frame: Pbbp2Frame): Buffer {
  const headBytes: number[] = [];
  // Fields 1..4 are `required` in pbbp2.proto (proto2), so always emit them even when 0.
  encodeUint64Field(1, frame.seqId, headBytes);
  encodeUint64Field(2, frame.logId, headBytes);
  encodeInt32Field(3, frame.service, headBytes);
  encodeInt32Field(4, frame.method, headBytes);

  const chunks: Buffer[] = [Buffer.from(headBytes)];

  for (const header of frame.headers) {
    chunks.push(encodeHeaderMessage(header));
  }
  if (frame.payloadEncoding !== undefined) {
    chunks.push(encodeStringField(6, frame.payloadEncoding));
  }
  if (frame.payloadType !== undefined) {
    chunks.push(encodeStringField(7, frame.payloadType));
  }
  if (frame.payload !== undefined) {
    chunks.push(encodeBytesField(8, frame.payload));
  }
  if (frame.logIdNew !== undefined) {
    chunks.push(encodeStringField(9, frame.logIdNew));
  }

  return Buffer.concat(chunks);
}

interface VarintReadResult {
  value: bigint;
  nextOffset: number;
}

function readVarint(buf: Uint8Array, offset: number, end: number): VarintReadResult {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < end) {
    const byte = buf[pos];
    if (byte === undefined) {
      throw new Error("Unexpected end of buffer while decoding protobuf varint");
    }
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: BigInt.asUintN(64, result), nextOffset: pos };
    }
    shift += 7n;
    if (shift >= 70n) {
      throw new Error("Malformed protobuf varint (>10 bytes)");
    }
  }
  throw new Error("Truncated protobuf varint");
}

function skipUnknownField(buf: Uint8Array, wireType: number, offset: number, end: number): number {
  switch (wireType) {
    case WIRE_VARINT: {
      return readVarint(buf, offset, end).nextOffset;
    }
    case WIRE_FIXED64: {
      const next = offset + 8;
      if (next > end) throw new Error("Truncated protobuf 64-bit field");
      return next;
    }
    case WIRE_BYTES: {
      const lenRes = readVarint(buf, offset, end);
      const byteLen = Number(lenRes.value);
      if (!Number.isSafeInteger(byteLen) || byteLen < 0) {
        throw new Error("Invalid protobuf length-delimited field size");
      }
      const next = lenRes.nextOffset + byteLen;
      if (next > end) throw new Error("Truncated protobuf length-delimited field");
      return next;
    }
    case WIRE_FIXED32: {
      const next = offset + 4;
      if (next > end) throw new Error("Truncated protobuf 32-bit field");
      return next;
    }
    default:
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
  }
}

function readLengthDelimited(
  buf: Uint8Array,
  offset: number,
  end: number,
): { slice: Uint8Array; nextOffset: number } {
  const lenRes = readVarint(buf, offset, end);
  const byteLen = Number(lenRes.value);
  if (!Number.isSafeInteger(byteLen) || byteLen < 0) {
    throw new Error("Invalid protobuf length-delimited size");
  }
  const sliceEnd = lenRes.nextOffset + byteLen;
  if (sliceEnd > end) {
    throw new Error("Truncated protobuf length-delimited payload");
  }
  return {
    slice: buf.subarray(lenRes.nextOffset, sliceEnd),
    nextOffset: sliceEnd,
  };
}

function decodeHeaderMessage(buf: Uint8Array): Pbbp2Header {
  let key = "";
  let value = "";
  let offset = 0;
  const end = buf.byteLength;
  while (offset < end) {
    const tagRes = readVarint(buf, offset, end);
    offset = tagRes.nextOffset;
    const tagNum = Number(tagRes.value);
    const fieldNumber = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNumber === 0) {
      throw new Error("Invalid protobuf field number 0 in pbbp2.Header");
    }
    if (fieldNumber === 1 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      key = textDecoder.decode(res.slice);
      offset = res.nextOffset;
    } else if (fieldNumber === 2 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      value = textDecoder.decode(res.slice);
      offset = res.nextOffset;
    } else {
      offset = skipUnknownField(buf, wireType, offset, end);
    }
  }
  return { key, value };
}

export function decodePbbp2Frame(buf: Uint8Array): Pbbp2Frame {
  let seqId = 0n;
  let logId = 0n;
  let service = 0;
  let method = 0;
  const headers: Pbbp2Header[] = [];
  let payloadEncoding: string | undefined;
  let payloadType: string | undefined;
  let payload: Uint8Array | undefined;
  let logIdNew: string | undefined;

  let offset = 0;
  const end = buf.byteLength;
  while (offset < end) {
    const tagRes = readVarint(buf, offset, end);
    offset = tagRes.nextOffset;
    const tagNum = Number(tagRes.value);
    const fieldNumber = tagNum >>> 3;
    const wireType = tagNum & 0x07;
    if (fieldNumber === 0) {
      throw new Error("Invalid protobuf field number 0 in pbbp2.Frame");
    }

    if (fieldNumber === 1 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, offset, end);
      seqId = v.value;
      offset = v.nextOffset;
    } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, offset, end);
      logId = v.value;
      offset = v.nextOffset;
    } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, offset, end);
      service = Number(BigInt.asIntN(32, v.value));
      offset = v.nextOffset;
    } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
      const v = readVarint(buf, offset, end);
      method = Number(BigInt.asIntN(32, v.value));
      offset = v.nextOffset;
    } else if (fieldNumber === 5 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      headers.push(decodeHeaderMessage(res.slice));
      offset = res.nextOffset;
    } else if (fieldNumber === 6 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      payloadEncoding = textDecoder.decode(res.slice);
      offset = res.nextOffset;
    } else if (fieldNumber === 7 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      payloadType = textDecoder.decode(res.slice);
      offset = res.nextOffset;
    } else if (fieldNumber === 8 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      payload = Buffer.from(res.slice);
      offset = res.nextOffset;
    } else if (fieldNumber === 9 && wireType === WIRE_BYTES) {
      const res = readLengthDelimited(buf, offset, end);
      logIdNew = textDecoder.decode(res.slice);
      offset = res.nextOffset;
    } else {
      offset = skipUnknownField(buf, wireType, offset, end);
    }
  }

  return {
    seqId,
    logId,
    service,
    method,
    headers,
    ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
    ...(payloadType !== undefined ? { payloadType } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(logIdNew !== undefined ? { logIdNew } : {}),
  };
}

interface FragmentBucket {
  sum: number;
  parts: (Buffer | undefined)[];
  receivedCount: number;
  expiresAt: number;
}

export interface Pbbp2FragmentAssemblerOptions {
  ttlMs?: number;
  maxFragments?: number;
  maxBuckets?: number;
  now?: () => number;
}

/**
 * Reassembles multi-part Feishu `pbbp2` DATA frames keyed by `message_id`
 * when header `sum > 1` (`seq` in `0..sum-1`), expiring incomplete buckets via TTL.
 */
export class Pbbp2FragmentAssembler {
  readonly #ttlMs: number;
  readonly #maxFragments: number;
  readonly #maxBuckets: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, FragmentBucket>();

  constructor(options?: Pbbp2FragmentAssemblerOptions) {
    this.#ttlMs = options?.ttlMs ?? 30_000;
    this.#maxFragments = options?.maxFragments ?? 1024;
    this.#maxBuckets = options?.maxBuckets ?? 64;
    this.#now = options?.now ?? Date.now;
  }

  get pendingCount(): number {
    return this.#buckets.size;
  }

  clear(): void {
    this.#buckets.clear();
  }

  prune(nowMs: number = this.#now()): number {
    let evicted = 0;
    for (const [key, bucket] of this.#buckets) {
      if (bucket.expiresAt <= nowMs) {
        this.#buckets.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /**
   * Pushes a `pbbp2` DATA frame and returns the complete payload `Buffer` once
   * all fragments have arrived, or `null` if more fragments are still pending.
   */
  push(frame: Pbbp2Frame, nowMs: number = this.#now()): Buffer | null {
    this.prune(nowMs);

    const sumRaw = getPbbp2Header(frame.headers, "sum");
    const sum = sumRaw !== undefined ? Number.parseInt(sumRaw, 10) : 1;
    const chunk = Buffer.from(frame.payload ?? new Uint8Array());

    if (!Number.isFinite(sum) || sum <= 1) {
      return chunk;
    }

    if (sum > this.#maxFragments) {
      throw new RangeError(`pbbp2 fragment sum ${sum} exceeds maxFragments ${this.#maxFragments}`);
    }

    const messageId = getPbbp2Header(frame.headers, "message_id");
    const seqRaw = getPbbp2Header(frame.headers, "seq");
    const seq = seqRaw !== undefined ? Number.parseInt(seqRaw, 10) : Number.NaN;

    if (!messageId || !Number.isInteger(seq) || seq < 0 || seq >= sum) {
      throw new Error(
        `Invalid pbbp2 fragment headers (message_id=${String(messageId)}, sum=${sum}, seq=${String(seqRaw)})`,
      );
    }

    let bucket = this.#buckets.get(messageId);
    if (!bucket || bucket.sum !== sum) {
      if (!bucket && this.#buckets.size >= this.#maxBuckets) {
        const oldestKey = this.#buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.#buckets.delete(oldestKey);
        }
      }
      bucket = {
        sum,
        parts: new Array<Buffer | undefined>(sum),
        receivedCount: 0,
        expiresAt: nowMs + this.#ttlMs,
      };
      this.#buckets.set(messageId, bucket);
    } else {
      bucket.expiresAt = nowMs + this.#ttlMs;
    }

    if (bucket.parts[seq] === undefined) {
      bucket.parts[seq] = chunk;
      bucket.receivedCount += 1;
    } else {
      bucket.parts[seq] = chunk;
    }

    if (bucket.receivedCount < sum) {
      return null;
    }

    this.#buckets.delete(messageId);
    const ordered: Buffer[] = [];
    for (let i = 0; i < sum; i += 1) {
      const part = bucket.parts[i];
      if (!part) return null;
      ordered.push(part);
    }
    return Buffer.concat(ordered);
  }
}
