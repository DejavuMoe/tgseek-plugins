/**
 * Shared constants and text helpers of the WeCom channel: the core hands the
 * port standard Markdown; WeCom renders a subset (no spoilers, no
 * strikethrough) and limits message bodies in UTF-8 bytes, not characters.
 */
import type { OutboundMessage } from "@tgseek/sdk";
import { splitCode } from "../../../lib/markdown.ts";

export const PLATFORM = "wecom";
/** Characters per message the core chunker respects; byte limits are enforced again below. */
export const MAX_MESSAGE = 4000;
/** `markdown.content` / `text.content` of a pushed AI Bot message: at most 4096 bytes. */
export const MAX_PUSH_BYTES = 4000;
/** `stream.content` of an AI Bot stream reply: at most 20480 bytes. */
export const MAX_STREAM_BYTES = 20_000;
/** `markdown.content` / `text.content` of a self-built app message: at most 2048 bytes. */
export const MAX_APP_BYTES = 2000;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Cap of one inbound file download (voice, video, file). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Standard Markdown → WeCom markdown (spoilers and strikethrough markers dropped). */
export function toWeComMarkdown(md: string): string {
  return splitCode(md).map(({ code, text }) => code ? text : text
    .replace(/\|\|([^|\n]+?)\|\|/g, "$1")
    .replace(/~~([^~\n]+?)~~/g, "$1")).join("");
}

/** The body to send for a message in the port's dialect. */
export function render(message: OutboundMessage): string {
  return message.format === "markdown" ? toWeComMarkdown(message.text) : message.text;
}

/**
 * Splits text into pieces of at most `maxBytes` UTF-8 bytes, preferring line
 * breaks and never cutting a code point in half.
 */
export function splitBytes(text: string, maxBytes: number): string[] {
  if (byteLength(text) <= maxBytes) return [text];
  const out: string[] = [];
  let current = "";
  let currentBytes = 0;
  const flush = () => {
    if (current) out.push(current);
    current = "";
    currentBytes = 0;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const lineBytes = byteLength(line);
    if (currentBytes + lineBytes <= maxBytes) {
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    flush();
    if (lineBytes <= maxBytes) {
      current = line;
      currentBytes = lineBytes;
      continue;
    }
    for (const ch of line) {
      const n = byteLength(ch);
      if (currentBytes + n > maxBytes) flush();
      current += ch;
      currentBytes += n;
    }
  }
  flush();
  return out;
}

/** A random id usable as a WeCom `req_id`, stream id or task id (letters, digits, `_`). */
export function newId(prefix = ""): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "")}`;
}
