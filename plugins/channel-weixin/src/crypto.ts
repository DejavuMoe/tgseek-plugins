/**
 * WeChat iLink media crypto: CDN images are AES-128-ECB with PKCS#7 padding.
 * The key arrives as 32 hex characters (`image_item.aeskey`) or as base64 of
 * either the 16 raw key bytes or those 32 hex characters (`media.aes_key`).
 */
import { createCipheriv, createDecipheriv } from "node:crypto";

/** Decodes an iLink media key into its 16 raw bytes; throws on anything else. */
export function parseAesKey(value: string): Buffer {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{32}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) throw new Error("the media aes key is neither hex nor base64");
  const decoded = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (decoded.length === 16) return decoded;
  const text = decoded.toString("latin1");
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, "hex");
  throw new Error("the media aes key does not decode to 16 bytes");
}

export function decryptAes128Ecb(data: Uint8Array, key: string | Uint8Array): Uint8Array {
  const raw = typeof key === "string" ? parseAesKey(key) : Buffer.from(key);
  if (raw.length !== 16) throw new Error("AES-128 needs a 16-byte key");
  if (data.length === 0 || data.length % 16 !== 0) throw new Error("ciphertext is not a whole number of AES blocks");
  const decipher = createDecipheriv("aes-128-ecb", raw, null);
  return new Uint8Array(Buffer.concat([decipher.update(data), decipher.final()]));
}

/** The inverse of `decryptAes128Ecb` (tests and uploads). */
export function encryptAes128Ecb(data: Uint8Array, key: string | Uint8Array): Uint8Array {
  const raw = typeof key === "string" ? parseAesKey(key) : Buffer.from(key);
  const cipher = createCipheriv("aes-128-ecb", raw, null);
  return new Uint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
}

/** `X-WECHAT-UIN`: base64 of the decimal string of a fresh random uint32. */
export function randomUin(): string {
  const value = crypto.getRandomValues(new Uint32Array(1))[0]!;
  return Buffer.from(String(value)).toString("base64");
}
