/**
 * Markdown headings and their GitHub slugs. The CommonMark and GitHub Flavored Markdown parser Sätteri
 * finds the headings, so that a `#` line in a code block, an HTML block or a comment is not a heading,
 * and a `---` line after a table is not a setext underline. The slug rules are those of GitHub.
 */

import type { Blockquote, Heading as MdastHeading, ListItem, Nodes as MdastNodes } from "mdast";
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

// CommonMark angle autolinks: a URI with a scheme, or an email address.
// oxlint-disable-next-line eslint/no-control-regex -- CommonMark excludes ASCII control characters.
const AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\u0000-\u0020\u007f]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/uy;
const HTML_TAG = /<\/?[A-Za-z][^>]*>/uy;

function decodeHeadingEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (whole, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? whole;
    const hex = name.charAt(1) === "x" || name.charAt(1) === "X";
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Removes inline Markdown from heading source, leaving the text that GitHub renders. */
export function renderHeadingText(source: string): string {
  const text = source
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/gu, "$1");
  // Code spans and backslash escapes are literal; strip emphasis only outside them.
  let literal = "";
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
    if (ch === "<") {
      AUTOLINK.lastIndex = i;
      const link = AUTOLINK.exec(text);
      if (link !== null) {
        flush();
        literal += decodeHeadingEntities(out) + link[1];
        out = "";
        i = AUTOLINK.lastIndex;
        continue;
      }
      HTML_TAG.lastIndex = i;
      if (HTML_TAG.test(text)) {
        i = HTML_TAG.lastIndex;
        continue;
      }
    }
    plain += ch;
    i++;
  }
  flush();
  return (literal + decodeHeadingEntities(out)).trim();
}

/** A YAML front matter: `---` on the first line, up to a line `---` or `...`. */
const FRONT_MATTER = /^---\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)\r?(?=\n|$)/u;

/** A block that holds other blocks, and that has marks or an indent at the start of each of its lines. */
type Container = Blockquote | ListItem;

/** A place on a line: the offset in the text, and the column, where a tab goes to the next multiple of 4. */
interface Cursor {
  at: number;
  column: number;
  /** The column where the content of the container starts. An indent of 4 or more from it is not a mark. */
  base: number;
}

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
  // Moves the cursor to the first character that is not a space or a tab, but not to an offset after `limit`.
  const pastSpace = (cursor: Cursor, limit = Infinity): Cursor => {
    for (; cursor.at < limit; cursor.at++) {
      const ch = text.charAt(cursor.at);
      if (ch === " ") cursor.column++;
      else if (ch === "\t") cursor.column += 4 - (cursor.column % 4);
      else break;
    }
    return cursor;
  };
  const lineStartOf = (offset: number): number => {
    // (Not `lastIndexOf`: in a file with no `\r`, it would read back to the start for each heading.)
    let at = offset;
    while (at > 0 && text.charAt(at - 1) !== "\n" && text.charAt(at - 1) !== "\r") at--;
    return at;
  };
  // The indent of the content of each list item, from the content of the block that holds the item.
  const widths = new Map<ListItem, number>();
  // Goes past the marks and the indent of the first `count` containers on the line that starts at
  // `from`, by the rules of CommonMark: a block quote has `>` after at most 3 columns of indent, then
  // one optional space, and a list item has the indent of its content. Thus a `>` after 4 or more
  // columns is text. A lazy line does not have all the marks: the cursor stops at the first one that
  // is absent.
  const pastMarks = (from: number, containers: readonly Container[], count: number): Cursor => {
    const cursor: Cursor = { at: from, column: 0, base: 0 };
    for (let index = 0; index < count; index++) {
      const container = containers[index];
      if (container === undefined) break;
      if (container.type === "blockquote") {
        const mark = pastSpace({ ...cursor });
        if (mark.column - cursor.base > 3 || text.charAt(mark.at) !== ">") break;
        cursor.at = mark.at + 1;
        cursor.column = mark.column + 1;
        // Of a tab after the `>`, one column is the optional space. The other columns are indent.
        const next = text.charAt(cursor.at);
        cursor.base = cursor.column + (next === " " || next === "\t" ? 1 : 0);
        if (next === " ") pastSpace(cursor, cursor.at + 1);
        continue;
      }
      const start = container.position?.start.offset ?? 0;
      if (start >= from) {
        // The first line of the item, which has the list marker. The content starts after the marker
        // and its 1 to 4 columns of space. With more columns, or with no content, it starts after 1.
        pastSpace(cursor, start);
        const marker = /^(?:[-+*]|[0-9]{1,9}[.)])/u.exec(text.slice(start, start + 10))?.[0].length ?? 1;
        cursor.at = start + marker;
        cursor.column += marker;
        const content = pastSpace({ ...cursor });
        const space = content.column - cursor.column;
        const blank = content.at >= text.length || text.charAt(content.at) === "\n" || text.charAt(content.at) === "\r";
        const contentColumn = cursor.column + (blank || space < 1 || space > 4 ? 1 : space);
        widths.set(container, contentColumn - cursor.base);
        cursor.base = contentColumn;
      } else {
        // The marker line of the item gives the width. It has all the marks of the containers before
        // the item, and their widths are known, so this call does not go deeper.
        if (!widths.has(container)) pastMarks(lineStartOf(start), containers, index + 1);
        const width = widths.get(container) ?? 0;
        if (pastSpace({ ...cursor }).column - cursor.base < width) break;
        cursor.base += width;
      }
      while (cursor.column < cursor.base && /[ \t]/u.test(text.charAt(cursor.at))) pastSpace(cursor, cursor.at + 1);
    }
    return cursor;
  };
  const add = (heading: MdastHeading, containers: readonly Container[]): void => {
    // The text of the heading, without the `#` marks or the setext underline. The position of a setext
    // heading starts at the link definitions before its text, so the line is that of its first text.
    const first = heading.children[0]?.position?.start.offset;
    const last = heading.children.at(-1)?.position?.end.offset;
    const start = first ?? heading.position?.start.offset ?? 0;
    // In a block quote or a list item, a line after the first starts with the marks and the indent of
    // its containers, which are not heading text.
    const lines: string[] = [];
    if (first !== undefined && last !== undefined) {
      const breaks = /\r\n?|\n/gu;
      breaks.lastIndex = first;
      let from = first;
      for (let found = breaks.exec(text); found !== null && found.index < last; found = breaks.exec(text)) {
        lines.push(text.slice(from, found.index).trim());
        from = pastMarks(found.index + found[0].length, containers, containers.length).at;
      }
      lines.push(text.slice(from, Math.max(from, last)).trim());
    }
    const rendered = renderHeadingText(lines.join("\n"));
    headings.push({ level: heading.depth, text: rendered, slug: slugger.slug(rendered), line: lineAt(start), nested: containers.length > 0 });
  };
  // Only blocks hold headings, so the walk does not go into paragraphs, tables or headings. It also
  // does not go into footnotes: GitHub shows them after all the other headings of the page, so a
  // heading in a footnote does not change the slug of another heading. The walk keeps its own stack,
  // so that a file with very deep nesting does not fill the call stack.
  const containers: Container[] = [];
  const open: { readonly children: readonly MdastNodes[]; next: number; readonly container: boolean }[] = [
    { children: markdownToMdast(text, PARSE_OPTIONS).children, next: 0, container: false },
  ];
  for (let frame = open.at(-1); frame !== undefined; frame = open.at(-1)) {
    const node = frame.children[frame.next++];
    if (node === undefined) {
      open.pop();
      if (frame.container) containers.pop();
    } else if (node.type === "heading") add(node, containers);
    else if (node.type === "list") open.push({ children: node.children, next: 0, container: false });
    else if (node.type === "blockquote" || node.type === "listItem") {
      containers.push(node);
      open.push({ children: node.children, next: 0, container: true });
    }
  }
  return headings;
}
