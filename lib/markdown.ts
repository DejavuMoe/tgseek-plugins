/**
 * The core hands Markdown ports standard Markdown (`**b**`, `_i_`, `~~s~~`,
 * `||spoiler||`, `` `code` ``, fenced blocks, `[text](url)`, `> quote`).
 * Discord renders it as is; Slack (mrkdwn) and Feishu cards need small
 * dialect fixes. Code spans and blocks are never rewritten.
 */

interface Segment {
  code: boolean;
  text: string;
}

/** Splits text into code (fenced blocks and inline spans) and prose segments. */
export function splitCode(md: string): Segment[] {
  const out: Segment[] = [];
  const re = /```[\s\S]*?(?:```|$)|``[^`][\s\S]*?``|`[^`\n]+`/g;
  let last = 0;
  for (const m of md.matchAll(re)) {
    if (m.index > last) out.push({ code: false, text: md.slice(last, m.index) });
    out.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < md.length) out.push({ code: false, text: md.slice(last) });
  return out;
}

const escapeSlack = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Standard Markdown → Slack mrkdwn. */
export function toSlackMrkdwn(md: string): string {
  return splitCode(md).map(({ code, text }) => {
    if (code) {
      // Slack has no language tags on fenced blocks.
      return escapeSlack(text.replace(/^```[A-Za-z0-9_+-]*\n/, "```\n"));
    }
    const links: string[] = [];
    let prose = text.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, (_m, label: string, url: string) => {
      links.push(`<${url.replace(/[|>]/g, encodeURIComponent)}|${escapeSlack(label.replace(/\\([[\]])/g, "$1")).replace(/\|/g, "¦")}>`);
      return `\u0000${links.length - 1}\u0000`;
    });
    prose = escapeSlack(prose)
      // Quotes were escaped above; restore the line-leading marker.
      .replace(/^&gt; ?/gm, "> ")
      .replace(/\*\*([^*\n]+?)\*\*/g, "\u0001$1\u0001")
      .replace(/~~([^~\n]+?)~~/g, "~$1~")
      .replace(/\|\|([^|\n]+?)\|\|/g, "$1")
      .replace(/\u0001/g, "*");
    return prose.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => links[Number(i)] ?? "");
  }).join("");
}

/** Standard Markdown → Feishu card markdown (`*italic*`, no spoilers). */
export function toFeishuMarkdown(md: string): string {
  return splitCode(md).map(({ code, text }) => code ? text : text
    .replace(/(^|[\s(（])_([^_\n]+?)_(?=$|[\s).,!?:;，。！？：；）])/gm, "$1*$2*")
    .replace(/\|\|([^|\n]+?)\|\|/g, "$1")).join("");
}

/** Escapes a plain text for Slack `text` fields. */
export function slackPlain(text: string): string {
  return escapeSlack(text);
}
