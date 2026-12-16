/**
 * Stamps. A ref can end in `@` and 8 hex digits, for example `#tokens@3f9a1c2e`: the start of the
 * SHA-256 of its target's text when someone last checked the ref. When the target changes, the stamp
 * no longer matches, and `check` reports the ref.
 */

import { createHash } from "node:crypto";
import { commentSpans, findRefs, type Span } from "./comments.js";
import type { Heading } from "./markdown.js";
import type { Repo } from "./repo.js";
import { resolveTarget } from "./resolve.js";
import { DEFAULT_PROTOCOLS, scanRefs, type RefMatch } from "./syntax.js";

/** The spaces after a removed comment or ref. */
const SPACES = /[ \t]*/uy;

/** A letter or a digit. A comment that has none besides its refs and its markers holds only refs. */
const WORD = /[\p{L}\p{N}]/u;

/**
 * The comment markers that have letters, at the start of a comment: `REM` in Batch and VB, `=begin`
 * in Ruby, `=pod` and `=begin comment` or `=for comment` in Perl, `\begin{comment}` in LaTeX,
 * `{% comment %}` in Jinja, `#+begin_comment` in Org, and the prefix of a Python docstring such as
 * `r"""`. They are not words of the comment.
 */
const OPEN_MARKER =
  /^[ \t@]*(?:rem(?=[ \t]|$)|=(?:begin|for)[ \t]+comment\b|=[a-z]\w*|\\begin\{comment\}|\{%-?[ \t]*comment[ \t]*-?%\}|#\+begin_comment|[rubft]{1,2}(?=["']))/iu;

/**
 * The comment markers that have letters, at the end of a comment, as `OPEN_MARKER`. In Perl, the
 * `=end comment` before `=cut` is one too.
 */
const CLOSE_MARKER =
  /(?:(?<![^\n])=end[ \t]+comment\b.*\s*)?(?:(?<![^\n])=(?:end|cut)\b.*|\\end\{comment\}|\{%-?[ \t]*endcomment[ \t]*-?%\}|(?<![^\n])[ \t]*#\+end_comment.*)$/iu;

/**
 * The ref without its stamp when the repo has its path as written, `@` and all, such as
 * `/lib/v@1a2b3c4d`: in the file list, or on disk only, as a file that git ignores.
 */
export function literalPath(repo: Repo, source: string, match: RefMatch): RefMatch {
  if (match.stamp === undefined || match.fragment !== undefined) return match;
  const path = `${match.path}@${match.stamp}`;
  const resolved = resolveTarget(source, path, match.protocol);
  if (!resolved.ok || (repo.kind(resolved.value.path) ?? repo.kindOnDisk(resolved.value.path)) === undefined) return match;
  return { ...match, path, stamp: undefined };
}

/**
 * The lines of a file that its stamps cover. A comment that holds only refs (and its markers, also
 * markers such as `REM`) does not count. In another comment, its refs do not count. Neither do the
 * spaces after a removed comment or ref, or the spaces before it when none follow, so that
 * `a <!-- ref --> b` reads `a b` and `text ref"""` reads `text"""`. A line in the middle of a comment
 * that has no letters or digits besides its refs does not count either, with a ref or without one,
 * such as ` *` in a doc comment: so adding the line ` * ref`, or writing the ref on a line ` *`, does
 * not change the stamp. The other text of comments counts, doc comments and docstrings too. With `values`
 * (a YAML file that the config names in `yaml-values`), a ref in a value counts, but its stamp does
 * not; `read` tells a stamp from the end of a path such as `/lib/v@1a2b3c4d` (see `literalPath`). A
 * removed span keeps its line breaks, so each line keeps its number. A byte order mark, line ends
 * (also a lone `\r`) and trailing spaces do not count. The byte order mark is removed before the
 * comments are found, so that it does not hide a docstring on the first line.
 */
export function stampLines(
  path: string,
  source: string,
  protocols: readonly string[] = DEFAULT_PROTOCOLS,
  values = false,
  read: (ref: RefMatch) => RefMatch = (ref) => ref,
): string[] {
  const text = source.replace(/^\uFEFF/u, "");
  const removed: Span[] = [];
  // Removes a span and the spaces after it, or the spaces before it when none follow.
  const remove = (start: number, end: number): void => {
    SPACES.lastIndex = end;
    const after = SPACES.exec(text)?.[0].length ?? 0;
    let first = start;
    if (after === 0) while (first > 0 && (text[first - 1] === " " || text[first - 1] === "\t")) first--;
    removed.push({ start: first, end: end + after });
  };
  for (const comment of commentSpans(path, text) ?? []) {
    const body = text.slice(comment.start, comment.end);
    const refs = scanRefs(body, protocols);
    const rest = withoutRefs(body, refs, 0);
    if (refs.length > 0 && !WORD.test(rest.replace(OPEN_MARKER, "").replace(CLOSE_MARKER, ""))) {
      remove(comment.start, comment.end);
      continue;
    }
    for (const line of middleLines(text, comment)) {
      const onLine = refs.filter((ref) => comment.start + ref.start >= line.start && comment.start + ref.end <= line.end);
      if (!WORD.test(withoutRefs(text.slice(line.start, line.end), onLine, line.start - comment.start))) removed.push(line);
    }
    for (const ref of refs) remove(comment.start + ref.start, comment.start + ref.end);
  }
  if (values) {
    for (const ref of findRefs(path, text, protocols, true)) {
      const stamp = ref.stamp === undefined ? undefined : read(ref).stamp;
      if (stamp !== undefined) removed.push({ start: ref.end - stamp.length - 1, end: ref.end });
    }
  }
  let kept = "";
  let at = 0;
  for (const span of removed.sort((a, b) => a.start - b.start)) {
    if (span.end <= at) continue;
    const start = Math.max(span.start, at);
    kept += text.slice(at, start) + text.slice(start, span.end).replace(/[^\r\n]+/gu, "");
    at = span.end;
  }
  kept += text.slice(at);
  // Each line of the file, with the lines that a lone `\r` makes joined by `\n` and blank ones dropped.
  return kept.split("\n").map((line) =>
    line
      .split("\r")
      .map((part) => part.trimEnd())
      .filter((part) => part !== "")
      .join("\n"),
  );
}

/** The lines of a comment after its first line break and before its last one. */
function middleLines(text: string, comment: Span): Span[] {
  const lines: Span[] = [];
  const breaks = /\r\n?|\n/gu;
  breaks.lastIndex = comment.start;
  let start: number | undefined;
  for (let found = breaks.exec(text); found !== null && found.index < comment.end; found = breaks.exec(text)) {
    if (start !== undefined) lines.push({ start, end: found.index });
    start = found.index + found[0].length;
  }
  return lines;
}

/** `text` without `refs`, whose offsets are from `offset` before the start of `text`. */
function withoutRefs(text: string, refs: readonly RefMatch[], offset: number): string {
  return refs.reduceRight((kept, ref) => kept.slice(0, ref.start - offset) + kept.slice(ref.end - offset), text);
}

/**
 * The lines of the section under the heading `slug`, from `first` up to `last` (not included, and
 * 0-based): the heading and its subsections, up to the next heading of the same or a higher level.
 * A heading in a block quote or a list item does not end a section and has no section of its own:
 * it is part of the text around it. Without a slug, the whole file. Undefined when no heading has
 * the slug, or when the heading is in a block quote or a list item.
 *
 * A section has its heading line at least. Two headings can be on one line, because only `\n` ends
 * a line here and Markdown also ends one at a lone `\r`. The section then includes the next heading.
 */
export function sectionLines(headings: readonly Heading[], slug?: string): { first: number; last: number } | undefined {
  if (slug === undefined) return { first: 0, last: Number.POSITIVE_INFINITY };
  const index = headings.findIndex((heading) => heading.slug === slug);
  const heading = headings[index];
  if (heading === undefined || heading.nested) return undefined;
  const next = headings.slice(index + 1).find((candidate) => candidate.level <= heading.level && !candidate.nested);
  return { first: heading.line - 1, last: next === undefined ? Number.POSITIVE_INFINITY : Math.max(next.line - 1, heading.line) };
}

/**
 * The stamp of a file from its `stampLines`, or of its section under the heading `slug` (see
 * `sectionLines`). Blank lines do not count, so with `stampLines`, adding a ref to the text does not
 * change its stamp. Undefined when the section is (no heading has the slug, or the heading is in
 * a block quote or a list item).
 */
export function stampOf(lines: readonly string[], headings: readonly Heading[] = [], slug?: string): string | undefined {
  const section = sectionLines(headings, slug);
  if (section === undefined) return undefined;
  const kept = lines.slice(section.first, section.last).filter((line) => line !== "");
  return createHash("sha256").update(kept.join("\n")).digest("hex").slice(0, 8);
}
