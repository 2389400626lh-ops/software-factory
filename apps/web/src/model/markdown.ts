/**
 * A small Markdown reader for plans, kept line by line: every source line becomes one row, so a
 * comment can point at "line 13" and mean the same line the agent wrote. It covers what plans
 * use (headings, lists, code fences, quotes, rules, inline code, emphasis and links) and shows
 * anything else as plain text. Pure: no DOM, no HTML strings; the view builds elements from it.
 */

export type Inline =
  | { t: "text" | "code" | "strong" | "em"; text: string }
  | { t: "link"; text: string; href: string };

export type MdLine = {
  /** 1-based line number in the source */
  line: number;
  kind: "heading" | "item" | "code" | "fence" | "quote" | "rule" | "blank" | "text";
  /** The source line, unchanged: what a comment quotes */
  source: string;
  inline: Inline[];
  /** Heading level 1–6 */
  level?: number;
  /** List marker as written: "-", "3." */
  marker?: string;
  /** Nesting depth of a list item, from its indentation */
  depth?: number;
};

/** Only links a person can safely follow from a plan an agent wrote. */
const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

const INLINE =
  /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(_[^_\s][^_]*_)|(\[[^\]]+\]\([^)\s]+\))/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest.length > 0) {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push({ t: "text", text: rest });
      break;
    }
    if (m.index > 0) out.push({ t: "text", text: rest.slice(0, m.index) });
    const token = m[0];
    if (m[1]) out.push({ t: "code", text: token.slice(1, -1) });
    else if (m[2]) out.push({ t: "strong", text: token.slice(2, -2) });
    else if (m[3] || m[4]) out.push({ t: "em", text: token.slice(1, -1) });
    else {
      const close = token.indexOf("](");
      const label = token.slice(1, close);
      const href = token.slice(close + 2, -1);
      out.push(
        SAFE_LINK.test(href) ? { t: "link", text: label, href } : { t: "text", text: label },
      );
    }
    rest = rest.slice(m.index + token.length);
  }
  return out;
}

export function parseMarkdown(text: string): MdLine[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  // A trailing newline ends the last line; it isn't one more empty line
  if (lines.at(-1) === "") lines.pop();
  const out: MdLine[] = [];
  let fenced = false;
  for (const [i, source] of lines.entries()) out.push(classify(source, i + 1));
  return out;

  function classify(source: string, line: number): MdLine {
    const plain = (kind: MdLine["kind"]): MdLine => ({ line, kind, source, inline: [] });
    if (/^\s*(```|~~~)/.test(source)) {
      fenced = !fenced;
      return plain("fence");
    }
    if (fenced) return { ...plain("code"), inline: [{ t: "text", text: source }] };
    if (source.trim() === "") return plain("blank");
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(source);
    if (heading)
      return {
        ...plain("heading"),
        level: (heading[1] as string).length,
        inline: parseInline(heading[2] as string),
      };
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(source)) return plain("rule");
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(source);
    if (item)
      return {
        ...plain("item"),
        marker: item[2] as string,
        depth: Math.floor((item[1] as string).replace(/\t/g, "  ").length / 2),
        inline: parseInline(item[3] as string),
      };
    const quote = /^\s*>\s?(.*)$/.exec(source);
    if (quote) return { ...plain("quote"), inline: parseInline(quote[1] as string) };
    return { ...plain("text"), inline: parseInline(source.trim()) };
  }
}
