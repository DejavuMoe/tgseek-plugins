/**
 * The protobuf frame of the Feishu/Lark long-connection WebSocket
 * (`pbbp2.Frame`), encoded and decoded by hand: the plugin has no runtime
 * dependencies.
 *
 *   message Header { required string key = 1; required string value = 2; }
 *   message Frame {
 *     required uint64 SeqID = 1;  required uint64 LogID = 2;
 *     required int32 service = 3; required int32 method = 4;
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6; optional string payload_type = 7;
 *     optional bytes payload = 8;  optional string LogIDNew = 9;
 *   }
 */

export interface FrameHeader {
  key: string;
  value: string;
}

export interface Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  /** 0 = control (ping/pong), 1 = data (event/card). */
  method: number;
  headers: FrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

export const FRAME_CONTROL = 0;
export const FRAME_DATA = 1;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class Writer {
  private readonly parts: number[] = [];

  varint(value: bigint | number): this {
    let v = BigInt.asUintN(64, BigInt(value));
    while (v >= 0x80n) {
      this.parts.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.parts.push(Number(v));
    return this;
  }

  tag(field: number, wire: number): this {
    return this.varint((field << 3) | wire);
  }

  bytes(field: number, value: Uint8Array): this {
    this.tag(field, 2).varint(value.length);
    for (const b of value) this.parts.push(b);
    return this;
  }

  string(field: number, value: string): this {
    return this.bytes(field, encoder.encode(value));
  }

  finish(): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(this.parts);
  }
}

class Reader {
  pos = 0;
  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.buf.length) throw new Error("truncated varint");
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new Error("varint too long");
  }

  bytes(): Uint8Array {
    const length = Number(this.varint());
    if (this.pos + length > this.buf.length) throw new Error("truncated field");
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }

  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
}

export function encodeFrame(frame: Frame): Uint8Array<ArrayBuffer> {
  const w = new Writer();
  w.tag(1, 0).varint(frame.seqId);
  w.tag(2, 0).varint(frame.logId);
  w.tag(3, 0).varint(frame.service);
  w.tag(4, 0).varint(frame.method);
  for (const header of frame.headers) {
    w.bytes(5, new Writer().string(1, header.key).string(2, header.value).finish());
  }
  if (frame.payloadEncoding !== undefined) w.string(6, frame.payloadEncoding);
  if (frame.payloadType !== undefined) w.string(7, frame.payloadType);
  if (frame.payload !== undefined) w.bytes(8, frame.payload);
  if (frame.logIdNew !== undefined) w.string(9, frame.logIdNew);
  return w.finish();
}

function decodeHeader(buf: Uint8Array): FrameHeader {
  const r = new Reader(buf);
  const header: FrameHeader = { key: "", value: "" };
  while (!r.done) {
    const tag = Number(r.varint());
    const field = tag >> 3;
    if (field === 1 && (tag & 7) === 2) header.key = decoder.decode(r.bytes());
    else if (field === 2 && (tag & 7) === 2) header.value = decoder.decode(r.bytes());
    else r.skip(tag & 7);
  }
  return header;
}

export function decodeFrame(buf: Uint8Array): Frame {
  const r = new Reader(buf);
  const frame: Frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  while (!r.done) {
    const tag = Number(r.varint());
    const field = tag >> 3;
    const wire = tag & 7;
    switch (field) {
      case 1: frame.seqId = r.varint(); break;
      case 2: frame.logId = r.varint(); break;
      case 3: frame.service = Number(BigInt.asIntN(32, r.varint())); break;
      case 4: frame.method = Number(BigInt.asIntN(32, r.varint())); break;
      case 5: frame.headers.push(decodeHeader(r.bytes())); break;
      case 6: frame.payloadEncoding = decoder.decode(r.bytes()); break;
      case 7: frame.payloadType = decoder.decode(r.bytes()); break;
      case 8: frame.payload = r.bytes().slice(); break;
      case 9: frame.logIdNew = decoder.decode(r.bytes()); break;
      default: r.skip(wire);
    }
  }
  return frame;
}

export function headerOf(frame: Frame, key: string): string | undefined {
  return frame.headers.find((h) => h.key === key)?.value;
}
