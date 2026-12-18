/** Check one balanced XML root without resolving external entities. Sitemap containers have element-only content. */
export function xmlRoot(xml: string, visitSitemap?: (name: string, depth: number, body: string) => void): string {
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\s[^\[>]*(?:\[[\s\S]*?\]\s*)?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([\p{L}\p{M}\p{N}_:.-]+)((?:\s+[\p{L}\p{M}\p{N}_:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|[^<]+/uy;
  const stack: Array<{ name: string; start: number }> = [];
  let root = "";
  let doctype = false;
  const invalid = () => { throw new Error("Invalid or incomplete XML"); };
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    if (!match) throw new Error("Malformed XML token");
    const raw = match[0];
    const name = match[2];
    if (!name) {
      if (raw.startsWith("<!--") || raw.startsWith("<?")) continue;
      if (raw.startsWith("<!DOCTYPE")) {
        if (root || doctype) invalid();
        doctype = true;
        continue;
      }
      if (raw.trim() && (!stack.length || (visitSitemap && stack.length <= 2))) invalid();
      continue;
    }
    if (match[1]) {
      const open = stack.pop();
      if (!open || open.name !== name || match[3] || match[4]) throw new Error("Unmatched XML closing tag");
      visitSitemap?.(name, stack.length, xml.slice(open.start, match.index));
    } else {
      if (!stack.length) {
        if (root) invalid();
        root = name;
      }
      if (match[4]) visitSitemap?.(name, stack.length, "");
      else stack.push({ name, start: token.lastIndex });
    }
  }
  if (!root || stack.length) invalid();
  return root;
}
