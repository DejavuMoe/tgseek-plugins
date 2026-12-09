/**
 * WeCom (企业微信) message crypto and XML helpers, without dependencies:
 *
 * - callback signatures: `sha1(sort([token, timestamp, nonce, encrypt]).join(""))`;
 * - callback payloads (WXBizMsgCrypt): AES-256-CBC with the 43-character
 *   EncodingAESKey, IV = first 16 key bytes, PKCS#7 padded to 32-byte blocks,
 *   plaintext `[16 random][uint32 BE length][msg][receiveId]`;
 * - AI Bot media (images, files): AES-256-CBC with the per-URL `aeskey`,
 *   IV = first 16 key bytes, PKCS#7 padded to 32-byte blocks;
 * - a tag extractor for the flat XML WeCom posts (no DOM library).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { safeEqual } from "../../../lib/common.ts";

/** WeCom pads to a multiple of 32 bytes (not the AES block size of 16). */
const PAD_BLOCK = 32;

export function weComSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  return createHash("sha1").update([token, timestamp, nonce, encrypt].sort().join("")).digest("hex");
}

/** Checks `msg_signature` of a callback request in constant time. */
export function verifyWeComSignature(token: string, timestamp: string, nonce: string, encrypt: string, signature: string): boolean {
  if (!token || !timestamp || !nonce || !encrypt || !/^[0-9a-fA-F]{40}$/.test(signature)) return false;
  return safeEqual(weComSignature(token, timestamp, nonce, encrypt), signature.toLowerCase());
}

/** Decodes base64 with or without its `=` padding. */
function decodeKey(base64: string): Buffer {
  const trimmed = base64.trim();
  const padded = trimmed.length % 4 === 0 ? trimmed : trimmed + "=".repeat(4 - (trimmed.length % 4));
  return Buffer.from(padded, "base64");
}

/** The 32-byte AES key of a 43-character EncodingAESKey. */
export function callbackKey(encodingAesKey: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey)) throw new Error("the EncodingAESKey must be 43 characters of base64");
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.length !== 32) throw new Error("the EncodingAESKey does not decode to 32 bytes");
  return key;
}

/** Removes PKCS#7 padding of 1..32 bytes; throws on a malformed pad. */
function unpad(data: Buffer): Buffer {
  const pad = data[data.length - 1] ?? 0;
  if (pad < 1 || pad > PAD_BLOCK || pad > data.length) throw new Error("invalid padding");
  for (let i = data.length - pad; i < data.length; i++) if (data[i] !== pad) throw new Error("invalid padding");
  return data.subarray(0, data.length - pad);
}

function pad(data: Buffer): Buffer {
  const n = PAD_BLOCK - (data.length % PAD_BLOCK);
  return Buffer.concat([data, Buffer.alloc(n, n)]);
}

function aesDecrypt(key: Buffer, data: Uint8Array): Buffer {
  if (data.length === 0 || data.length % 16 !== 0) throw new Error("ciphertext is not a whole number of AES blocks");
  const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/**
 * Decrypts the `Encrypt` field of a callback (or a GET `echostr`). When
 * `expectedReceiveId` is set (the CorpID of a self-built app), the embedded
 * receive id must match it.
 */
export function decryptWeComCallback(encodingAesKey: string, encrypted: string, expectedReceiveId = ""): string {
  const key = callbackKey(encodingAesKey);
  const plain = unpad(aesDecrypt(key, Buffer.from(encrypted, "base64")));
  if (plain.length < 20) throw new Error("decrypted payload is too short");
  const length = plain.readUInt32BE(16);
  if (20 + length > plain.length) throw new Error("decrypted payload length is invalid");
  const msg = plain.subarray(20, 20 + length).toString("utf8");
  const receiveId = plain.subarray(20 + length).toString("utf8");
  if (expectedReceiveId && !safeEqual(receiveId, expectedReceiveId)) throw new Error("receive id mismatch");
  return msg;
}

/** The inverse of `decryptWeComCallback` (passive replies and tests). */
export function encryptWeComCallback(encodingAesKey: string, msg: string, receiveId: string, random: Uint8Array = randomBytes(16)): string {
  const key = callbackKey(encodingAesKey);
  const body = Buffer.from(msg, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const plain = pad(Buffer.concat([Buffer.from(random), length, body, Buffer.from(receiveId, "utf8")]));
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
}

/** Decrypts an AI Bot media download with its per-URL base64 `aeskey`. */
export function decryptWeComMedia(data: Uint8Array, aeskeyBase64: string): Uint8Array {
  const key = decodeKey(aeskeyBase64);
  if (key.length !== 32) throw new Error("the media aeskey does not decode to 32 bytes");
  return new Uint8Array(unpad(aesDecrypt(key, data)));
}

// ---------------------------------------------------------------- XML

export const XML_FIELDS = [
  "Encrypt", "ToUserName", "FromUserName", "CreateTime", "MsgType", "Content", "MsgId", "PicUrl", "MediaId",
  "AgentID", "Event", "EventKey", "Recognition", "Format", "ThumbMediaId",
] as const;
export type WeComXmlField = (typeof XML_FIELDS)[number];
export type WeComXml = Partial<Record<WeComXmlField, string>>;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    return ENTITIES[name] ?? "";
  });
}

/**
 * Reads the known top-level fields of a WeCom XML message: `<Tag><![CDATA[…]]></Tag>`
 * (taken verbatim) or `<Tag>text</Tag>` (entities decoded). Unknown tags are ignored.
 */
export function parseWeComXml(xml: string): WeComXml {
  const out: WeComXml = {};
  for (const tag of XML_FIELDS) {
    const m = new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))\\s*</${tag}>`).exec(xml);
    if (!m) continue;
    out[tag] = m[1] !== undefined ? m[1] : decodeEntities(m[2] ?? "");
  }
  return out;
}
