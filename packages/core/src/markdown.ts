/**
 * Markdown headings and their GitHub slugs. The CommonMark and GitHub Flavored Markdown parser Sätteri
 * finds the headings, so that a `#` line in a code block, an HTML block or a comment is not a heading,
 * and a `---` line after a table is not a setext underline. The slug rules are those of GitHub.
 */

import type { Heading as MdastHeading, Nodes as MdastNodes } from "mdast";
import { markdownToMdast } from "satteri";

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
const CONTAINERS: ReadonlySet<string> = new Set(["blockquote", "list", "listItem"]);

/** The parser options. The front matter is our own code, because GitHub does not take TOML front matter. */
const PARSE_OPTIONS = { position: true, features: { frontmatter: false } } as const;

/** Returns the headings of a Markdown file with their slugs, in the order of the file. */
export function extractHeadings(markdown: string): Heading[] {
  // The front matter is not Markdown. Its line breaks stay, so that the lines keep their numbers.
  const text = markdown.replace(/^\uFEFF/u, "").replace(FRONT_MATTER, (front) => front.replace(/[^\r\n]+/gu, ""));
  const headings: Heading[] = [];
  const slugger = new Slugger();
  // The parser also ends a line at a lone `\r`. The stamps do not (see `stampLines`), so count `\n`.
  // Offsets are in UTF-16 code units, as in a JavaScript string.
  let line = 1;
  let counted = 0;
  const lineAt = (offset: number): number => {
    for (let at = text.indexOf("\n", counted); at >= 0 && at < offset; at = text.indexOf("\n", at + 1)) {
      line++;
      counted = at + 1;
    }
    return line;
  };
  const add = (heading: MdastHeading, nested: boolean): void => {
    // The text of the heading, without the `#` marks or the setext underline. The position of a setext
    // heading starts at the link definitions before its text, so the line is that of its first text.
    const first = heading.children[0]?.position?.start.offset;
    const last = heading.children.at(-1)?.position?.end.offset;
    const start = first ?? heading.position?.start.offset ?? 0;
    const source = first === undefined || last === undefined ? "" : text.slice(first, last);
    // In a block quote or a list item, a line after the first starts with the marks and the indent of
    // its containers, which are not heading text. They take at most the characters that come before
    // the text on the first line. A line can have fewer (a lazy line has none), and its text can
    // start with `>` after 4 spaces, so remove only spaces, tabs and `>`, and at most that many.
    // (Not `lastIndexOf`: in a file with no `\r`, it would read back to the start for each heading.)
    let lineStart = start;
    while (lineStart > 0 && text.charAt(lineStart - 1) !== "\n" && text.charAt(lineStart - 1) !== "\r") lineStart--;
    const lines = source.split(/\r\n?|\n/u);
    const prefix = lines.length > 1 ? new RegExp(`^[\\t >]{0,${start - lineStart}}`, "u") : undefined;
    const rendered = renderHeadingText(lines.map((part, index) => (index > 0 && prefix ? part.replace(prefix, "") : part).trim()).join("\n"));
    headings.push({ level: heading.depth, text: rendered, slug: slugger.slug(rendered), line: lineAt(start), nested });
  };
  // Only blocks hold headings, so the walk does not go into paragraphs, tables or headings. It also
  // does not go into footnotes: GitHub shows them after all the other headings of the page, so a
  // heading in a footnote does not change the slug of another heading.
  const walk = (node: MdastNodes, depth: number): void => {
    if (node.type === "heading") add(node, depth > 0);
    else if (node.type === "root" || CONTAINERS.has(node.type)) {
      const inner = node.type === "root" ? depth : depth + 1;
      for (const child of "children" in node ? node.children : []) walk(child, inner);
    }
  };
  walk(markdownToMdast(text, PARSE_OPTIONS), 0);
  return headings;
}
