/**
 * Markdown headings and their GitHub slugs. The CommonMark parser micromark finds the headings, with
 * the table extension of GitHub Flavored Markdown, so that a `#` line in a code block, an HTML block
 * or a comment is not a heading, and a `---` line after a table is not a setext underline. The slug
 * rules are those of GitHub.
 */

import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";

export interface Heading {
  /** 1 to 6. */
  readonly level: number;
  /** The heading as rendered text, without Markdown markup. */
  readonly text: string;
  /** The GitHub anchor, unique in the file. */
  readonly slug: string;
  /** 1-based line of the heading (the first text line, for a setext heading). Only `\n` ends a line. */
  readonly line: number;
  /**
   * Whether the heading is in a block quote or a list item. Such a heading does not end a section,
   * and a ref cannot name it. It still takes its slug, as on GitHub, so the slugs after it agree.
   */
  readonly nested: boolean;
}

const MARKDOWN_EXTENSIONS = [".md", ".markdown", ".mdown", ".mkd"];

export function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return MARKDOWN_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// github-slugger keeps letters, marks, numbers, connector punctuation, spaces and hyphens.
const SLUG_DROP = /[^\p{L}\p{M}\p{N}\p{Pc} -]/gu;

/** The GitHub slug of rendered heading text, before de-duplication. */
export function slugify(text: string): string {
  return text.toLowerCase().replace(SLUG_DROP, "").replace(/ /gu, "-");
}

/** Gives each heading in a file a unique slug, the same way GitHub does (`a`, `a-1`, `a-2`). */
export class Slugger {
  private readonly occurrences = new Map<string, number>();

  slug(text: string): string {
    const base = slugify(text);
    let slug = base;
    while (this.occurrences.has(slug)) {
      const count = (this.occurrences.get(base) ?? 0) + 1;
      this.occurrences.set(base, count);
      slug = `${base}-${count}`;
    }
    this.occurrences.set(slug, 0);
    return slug;
  }
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Removes inline Markdown from heading source, leaving the text that GitHub renders. */
export function renderHeadingText(source: string): string {
  let text = source
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/gu, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/gu, "");
  // Code spans and backslash escapes are literal; strip emphasis only outside them.
  let out = "";
  let plain = "";
  const flush = (): void => {
    out += plain.replace(/\*+|~~/gu, "").replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "");
    plain = "";
  };
  for (let i = 0; i < text.length; ) {
    const ch = text.charAt(i);
    if (ch === "\\" && /[!-/:-@[-`{-~]/u.test(text.charAt(i + 1))) {
      flush();
      out += text.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const fence = /^`+/u.exec(text.slice(i))?.[0] ?? "`";
      const close = text.indexOf(fence, i + fence.length);
      if (close >= 0) {
        flush();
        out += text.slice(i + fence.length, close).trim();
        i = close + fence.length;
        continue;
      }
    }
    plain += ch;
    i++;
  }
  flush();
  text = out.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (whole, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? whole;
    const hex = name.charAt(1) === "x" || name.charAt(1) === "X";
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
  return text.trim();
}

/** A YAML front matter: `---` on the first line, up to a line `---` or `...`. */
const FRONT_MATTER = /^---\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)\r?(?=\n|$)/u;

/** The blocks that hold other blocks. A heading in one of them is `nested`. */
const CONTAINERS: ReadonlySet<string> = new Set(["blockQuote", "listOrdered", "listUnordered"]);

/** Returns the headings of a Markdown file with their slugs, in the order of the file. */
export function extractHeadings(markdown: string): Heading[] {
  // The front matter is not Markdown. Its line breaks stay, so that the lines keep their numbers.
  const text = markdown.replace(/^\uFEFF/u, "").replace(FRONT_MATTER, (front) => front.replace(/[^\r\n]+/gu, ""));
  const events = postprocess(parse({ extensions: [gfmTable()] }).document().write(preprocess()(text, undefined, true)));
  const headings: Heading[] = [];
  const slugger = new Slugger();
  // micromark also ends a line at a lone `\r`. The stamps do not (see `stampLines`), so count `\n`.
  let line = 1;
  let counted = 0;
  const lineAt = (offset: number): number => {
    for (let at = text.indexOf("\n", counted); at >= 0 && at < offset; at = text.indexOf("\n", at + 1)) {
      line++;
      counted = at + 1;
    }
    return line;
  };
  let depth = 0;
  let open: { level: number; source: string; line: number; nested: boolean } | undefined;
  for (const [kind, token, context] of events) {
    const type: string = token.type;
    if (CONTAINERS.has(type)) depth += kind === "enter" ? 1 : -1;
    else if (type === "atxHeading" || type === "setextHeading") {
      if (kind === "enter") open = { level: 0, source: "", line: lineAt(token.start.offset), nested: depth > 0 };
      else if (open !== undefined) {
        const source = open.source.split(/\r\n?|\n/u).map((part) => part.trim()).join("\n");
        const rendered = renderHeadingText(source);
        headings.push({ level: open.level, text: rendered, slug: slugger.slug(rendered), line: open.line, nested: open.nested });
        open = undefined;
      }
    } else if (kind === "enter" && open !== undefined) {
      // An ATX heading can have a closing sequence too: the first one gives the level.
      if (type === "atxHeadingSequence" && open.level === 0) open.level = token.end.offset - token.start.offset;
      else if (type === "setextHeadingLineSequence") open.level = context.sliceSerialize(token).startsWith("=") ? 1 : 2;
      else if (type === "atxHeadingText" || type === "setextHeadingText") open.source = context.sliceSerialize(token);
    }
  }
  return headings;
}
