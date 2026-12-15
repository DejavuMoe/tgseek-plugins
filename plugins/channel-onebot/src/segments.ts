/**
 * OneBot v11 message segments: array format and CQ-code strings, both ways.
 */
import type { InboundAttachmentKind } from "@tgseek/sdk";

export interface Segment {
  type: string;
  data: Record<string, string>;
}

const unescapeCq = (value: string): string =>
  value.replace(/&#44;/g, ",").replace(/&#91;/g, "[").replace(/&#93;/g, "]").replace(/&amp;/g, "&");

const escapeCqText = (value: string): string => value.replace(/&/g, "&amp;").replace(/\[/g, "&#91;").replace(/\]/g, "&#93;");

const escapeCqParam = (value: string): string => escapeCqText(value).replace(/,/g, "&#44;");

/** Parses a CQ-code string (`hi [CQ:at,qq=123] [CQ:image,file=x.jpg,url=…]`). */
export function parseCq(message: string): Segment[] {
  const out: Segment[] = [];
  const re = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^,\]]*)*)\]/g;
  let last = 0;
  for (const m of message.matchAll(re)) {
    if (m.index > last) out.push({ type: "text", data: { text: unescapeCq(message.slice(last, m.index)) } });
    const data: Record<string, string> = {};
    for (const pair of (m[2] ?? "").split(",").slice(1)) {
      const eq = pair.indexOf("=");
      if (eq > 0) data[pair.slice(0, eq)] = unescapeCq(pair.slice(eq + 1));
    }
    out.push({ type: m[1]!, data });
    last = m.index + m[0].length;
  }
  if (last < message.length) out.push({ type: "text", data: { text: unescapeCq(message.slice(last)) } });
  return out;
}

/** Normalizes the `message` field of an event (array, single segment or CQ string). */
export function segmentsOf(message: unknown): Segment[] {
  if (typeof message === "string") return parseCq(message);
  if (Array.isArray(message)) {
    return message
      .filter((s): s is { type: string; data?: Record<string, unknown> } => Boolean(s) && typeof (s as Segment).type === "string")
      .map((s) => ({ type: s.type, data: Object.fromEntries(Object.entries(s.data ?? {}).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v)])) }));
  }
  return [];
}

export function toCq(segments: Segment[]): string {
  return segments.map((s) => s.type === "text"
    ? escapeCqText(s.data.text ?? "")
    : `[CQ:${s.type}${Object.entries(s.data).map(([k, v]) => `,${k}=${escapeCqParam(v)}`).join("")}]`).join("");
}

/** Where a non-image file of a message can be fetched from (`url`, or the implementation's `get_file` / `get_group_file_url`). */
export interface MediaRef {
  kind: InboundAttachmentKind;
  url?: string;
  file?: string;
  fileId?: string;
  busid?: string;
  filename?: string;
  size?: number;
}

export interface ParsedMessage {
  text: string;
  mentionsSelf: boolean;
  replyId?: string;
  images: Array<{ url: string; file: string }>;
  attachments: MediaRef[];
}

const httpUrl = (value: string | undefined): string | undefined => (value && /^https?:\/\//.test(value) ? value : undefined);

function mediaRef(kind: InboundAttachmentKind, data: Record<string, string>): MediaRef {
  const url = httpUrl(data.url) ?? httpUrl(data.file);
  const size = Number(data.file_size ?? data.size ?? "");
  const filename = data.name || data.file_name || (kind === "document" && data.file && !url ? data.file : undefined);
  return {
    kind,
    ...(url ? { url } : {}),
    ...(data.file && !httpUrl(data.file) ? { file: data.file } : {}),
    ...(data.file_id ? { fileId: data.file_id } : {}),
    ...(data.busid ? { busid: data.busid } : {}),
    ...(filename ? { filename } : {}),
    ...(Number.isFinite(size) && size > 0 ? { size } : {}),
  };
}

/**
 * The text after an `at` of the bot that the message begins with (`@Bot /stop` gives `/stop`), read from the
 * segments: the first one that is not the reply marker or blank text must be the `at` segment of the bot's own
 * account. Undefined for anything else; the name written into the text is never compared.
 */
export function textAfterMention(segments: Segment[], selfId: string | undefined, name: (qq: string) => string | undefined = () => undefined): string | undefined {
  if (!selfId) return undefined;
  const at = segments.findIndex((seg) => !(seg.type === "reply" || (seg.type === "text" && !(seg.data.text ?? "").trim())));
  const lead = at >= 0 ? segments[at]! : undefined;
  if (!lead || lead.type !== "at" || lead.data.qq !== selfId) return undefined;
  return describe(segments.slice(at + 1), selfId, name).text;
}

/** Plain text of a message for the model, with placeholders for media. */
export function describe(segments: Segment[], selfId: string | undefined, name: (qq: string) => string | undefined = () => undefined): ParsedMessage {
  let text = "";
  let mentionsSelf = false;
  let replyId: string | undefined;
  const images: ParsedMessage["images"] = [];
  const attachments: ParsedMessage["attachments"] = [];
  for (const seg of segments) {
    switch (seg.type) {
      case "text": text += seg.data.text ?? ""; break;
      case "at": {
        const qq = seg.data.qq ?? "";
        if (qq === "all") text += "@全体成员";
        else {
          if (selfId && qq === selfId) mentionsSelf = true;
          text += `@${seg.data.name || name(qq) || qq}`;
        }
        break;
      }
      case "reply": replyId = seg.data.id; break;
      case "image": {
        const url = seg.data.url ?? (/^https?:\/\//.test(seg.data.file ?? "") ? seg.data.file! : "");
        if (url) images.push({ url, file: seg.data.file ?? "" });
        text += seg.data.summary && seg.data.summary !== "" ? seg.data.summary : "[图片]";
        break;
      }
      case "face": text += "[表情]"; break;
      case "mface":
        text += seg.data.summary || "[表情]";
        if (httpUrl(seg.data.url)) attachments.push({ kind: "sticker", url: seg.data.url!, filename: `${seg.data.emoji_id || "sticker"}.gif` });
        break;
      case "record": text += "[语音]"; attachments.push(mediaRef("voice", seg.data)); break;
      case "video": text += "[视频]"; attachments.push(mediaRef("video", seg.data)); break;
      case "file": text += `[文件 ${seg.data.name ?? seg.data.file ?? ""}]`; attachments.push(mediaRef("document", seg.data)); break;
      case "forward": text += "[合并转发]"; break;
      case "json": case "xml": text += "[卡片]"; break;
      case "location": text += "[位置]"; break;
      case "share": text += `[链接 ${seg.data.title ?? ""} ${seg.data.url ?? ""}]`; break;
      case "poke": text += "[戳一戳]"; break;
      case "dice": case "rps": text += "[互动表情]"; break;
      default: break;
    }
  }
  return { text: text.trim(), mentionsSelf, ...(replyId ? { replyId } : {}), images, attachments };
}

const FULL_WIDTH_DIGITS = "０１２３４５６７８９";

/** `1`–`9` (half or full width, optional trailing `.`/`、`) → the 1-based number; null otherwise. */
export function numericChoice(text: string): number | null {
  const t = text.trim().replace(/[.。、]$/, "");
  if (t.length !== 1) return null;
  const half = "0123456789".indexOf(t);
  const full = FULL_WIDTH_DIGITS.indexOf(t);
  const n = half >= 0 ? half : full;
  return n >= 1 ? n : null;
}
