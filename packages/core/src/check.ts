/** Checks refs against a repo snapshot and gives each one a status. */

import { posix } from "node:path";
import { findRefs } from "./comments.js";
import { isMarkdownPath, type Heading } from "./markdown.js";
import type { EntryKind, Repo } from "./repo.js";
import {
  formatRef,
  parseFragment,
  resolveTarget,
  RULE_SEVERITY,
  RULES_OFF_BY_DEFAULT,
  type HeadingFragment,
  type RuleId,
} from "./resolve.js";
import { literalPath } from "./stamp.js";
import { LineIndex, type RefMatch } from "./syntax.js";

export type Status = "ok" | "warn" | "error";

export interface ResolvedTarget {
  readonly path: string;
  readonly kind: EntryKind;
  readonly fragment?: HeadingFragment;
  /** 1-based line of the heading, when the fragment was found. */
  readonly line?: number;
}

export interface RefRecord {
  readonly source: { readonly path: string; readonly line: number; readonly col: number };
  readonly raw: string;
  /** Offsets of `raw` in the source text. */
  readonly start: number;
  readonly end: number;
  /** The stamp at the end of `raw`, without `@`. */
  readonly stamp?: string;
  /** Set when the path resolved to something that exists, even if the ref has a problem. */
  readonly target?: ResolvedTarget;
  /** The repo path that the ref names, set when the path is valid, also when nothing is there. */
  readonly targetPath?: string;
  readonly status: Status;
  readonly rule?: RuleId;
  readonly message?: string;
  /** Replacement refs that would fix the problem, best first. */
  readonly suggestions: readonly string[];
}

const MAX_SUGGESTIONS = 3;

/** Levenshtein distance, early exit once it passes `limit`. */
export function editDistance(a: string, b: string, limit = Number.POSITIVE_INFINITY): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const value = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function closest(wanted: string, candidates: Iterable<string>, limit: number): string[] {
  const scored: { candidate: string; distance: number }[] = [];
  for (const candidate of candidates) {
    const distance = editDistance(wanted, candidate, limit);
    if (distance <= limit) scored.push({ candidate, distance });
  }
  scored.sort((a, b) => a.distance - b.distance || a.candidate.localeCompare(b.candidate));
  return scored.slice(0, MAX_SUGGESTIONS).map((entry) => entry.candidate);
}

/** Existing paths that the author probably meant: same name elsewhere, or a near spelling. */
export function similarPaths(repo: Repo, path: string): string[] {
  const name = posix.basename(path).toLowerCase();
  const sameName = [...repo.files].filter((file) => posix.basename(file).toLowerCase() === name);
  if (sameName.length > 0) return closest(path, sameName, Number.POSITIVE_INFINITY);
  const directory = posix.dirname(path) === "." ? "" : posix.dirname(path);
  const siblings = [...repo.list(directory).keys()].map((entry) => (directory === "" ? entry : `${directory}/${entry}`));
  return closest(path, siblings, Math.max(2, Math.floor(posix.basename(path).length / 3)));
}

/** Slugs that the author probably meant: a near spelling, or a longer slug that starts with `slug`. */
export function similarSlugs(slug: string, slugs: readonly string[]): string[] {
  const prefixed = slugs.filter((candidate) => slug !== "" && candidate.startsWith(slug));
  const spelled = closest(slug, slugs, Math.max(3, Math.floor(slug.length / 3)));
  return [...new Set([...spelled, ...prefixed])].slice(0, MAX_SUGGESTIONS);
}

/**
 * The slugs of the headings that a ref can name: those that are not in a block quote or a list
 * item, and whose slug is not empty (a heading with only an emoji has an empty slug).
 */
export function topLevelSlugs(headings: readonly Heading[]): string[] {
  return headings.filter((heading) => !heading.nested && heading.slug !== "").map((heading) => heading.slug);
}

/** Why a ref cannot name a heading that is in a block quote or a list item. */
export function nestedHeadingMessage(slug: string, path: string): string {
  return `the heading #${slug} of ${path} is in a block quote or a list item, and such a heading has no section; name the heading of the section around it`;
}

export interface CheckOptions {
  /** Also apply the rules that are off by default (see `RULES_OFF_BY_DEFAULT`), when the config sets no level for them. */
  readonly strict?: boolean;
}

/** Checks one ref written in `source` (a repo-relative path), with the rule settings of the config. */
export function checkRef(repo: Repo, source: string, written: RefMatch, lines: LineIndex, options: CheckOptions = {}): RefRecord {
  const match = literalPath(repo, source, written);
  const position = lines.position(match.start);
  let base: Omit<RefRecord, "status" | "suggestions"> = {
    source: { path: source, ...position },
    raw: match.raw,
    start: match.start,
    end: match.end,
    ...(match.stamp === undefined ? {} : { stamp: match.stamp }),
  };
  const problem = (rule: RuleId, message: string, suggestions: readonly string[] = [], target?: ResolvedTarget): RefRecord => {
    const setting = repo.config.rules[rule] ?? (RULES_OFF_BY_DEFAULT.has(rule) && options.strict !== true ? "off" : RULE_SEVERITY[rule]);
    const located = { ...base, ...(target === undefined ? {} : { target }) };
    if (setting === "off") return { ...located, status: "ok", suggestions: [] };
    return { ...located, status: setting, rule, message, suggestions };
  };

  const fragmentSuffix = match.fragment === undefined ? "" : `#${match.fragment}`;
  // A fix keeps the stamp, so that check still compares it with the new target.
  const stampSuffix = match.stamp === undefined ? "" : `@${match.stamp}`;
  const resolved = resolveTarget(source, match.path, match.protocol);
  if (!resolved.ok) {
    const suggestions =
      resolved.problem.rule === "bare-path" ? [`${match.protocol}:./${match.path}${fragmentSuffix}${stampSuffix}`] : [];
    return problem(resolved.problem.rule, resolved.problem.message, suggestions);
  }
  const { path, style, trailingSlash } = resolved.value;
  base = { ...base, targetPath: path };
  const format = (to: string, kind: EntryKind, slug = match.fragment): string =>
    formatRef(source, to, { style, directory: kind === "directory" && trailingSlash, slug, protocol: match.protocol });
  const rewrite = (to: string, kind: EntryKind, slug = match.fragment): string => format(to, kind, slug) + stampSuffix;

  let kind = repo.kind(path);
  let warning: { rule: RuleId; message: string } | undefined;
  if (kind === undefined) {
    const variants = repo.caseVariants(path);
    const first = variants[0];
    if (first !== undefined) {
      const variantKind = repo.kind(first) ?? "file";
      return problem(
        "case-mismatch",
        `no such path; the repo has ${first} (paths are case-sensitive)`,
        variants.map((variant) => rewrite(variant, variantKind)),
      );
    }
    kind = repo.kindOnDisk(path);
    if (kind === undefined) {
      const near = similarPaths(repo, path);
      const hint = near[0] === undefined ? "" : `; did you mean ${near[0]}?`;
      return problem(
        "missing-file",
        `no such file or directory: ${path === "" ? "/" : path}${hint}`,
        near.map((candidate) => rewrite(candidate, repo.kind(candidate) ?? "file")),
      );
    }
    warning = { rule: "target-ignored", message: `${path} is ignored by git, so this ref breaks for others` };
  } else if (path !== source && !repo.isTracked(path)) {
    warning = { rule: "target-ignored", message: `${path} is not tracked by git; commit it or this ref breaks for others` };
  }

  if (trailingSlash && kind === "file") {
    return problem("missing-file", `${path} is a file, not a directory`, [rewrite(path, "file")]);
  }

  let target: ResolvedTarget = { path, kind };
  if (match.fragment !== undefined) {
    // A same-file ref without its fragment is empty, and an empty ref is not a ref, so it is no fix.
    const withoutFragment = style === "self" ? [] : [rewrite(path, kind, "")];
    const fragment = parseFragment(match.fragment);
    if (!fragment.ok) return problem(fragment.problem.rule, fragment.problem.message, withoutFragment, target);
    target = { ...target, fragment: fragment.value };
    const { slug } = fragment.value;
    if (kind === "directory") {
      return problem("missing-anchor", "a directory has no headings", withoutFragment, target);
    }
    if (!isMarkdownPath(path)) {
      return problem("missing-anchor", "only Markdown files have heading fragments", withoutFragment, target);
    }
    const headings = repo.headings(path);
    const index = headings.findIndex((candidate) => candidate.slug === slug);
    const heading = headings[index];
    if (heading?.nested === true) {
      // The section around it: the last heading before it that is not in a block quote or a list item.
      const around = headings.slice(0, index).findLast((candidate) => !candidate.nested);
      return problem(
        "missing-anchor",
        nestedHeadingMessage(slug, path),
        // A heading can have an empty slug (its text is only an emoji), and a ref cannot name it either.
        around === undefined || around.slug === "" ? withoutFragment : [rewrite(path, "file", around.slug)],
        target,
      );
    }
    // Without a render command (the editor), the headings of a rendered file are those of its text
    // in the repo. The rendered text can have more, so a heading that is not there is not an error,
    // and no near slug is offered as a fix. The target then has no line.
    if (heading === undefined && repo.stampKnown(path)) {
      const near = similarSlugs(slug, topLevelSlugs(headings));
      const hint = near[0] === undefined ? "" : `; did you mean #${near[0]}?`;
      return problem(
        "missing-anchor",
        `no heading #${slug} in ${path}${hint}`,
        near.map((candidate) => rewrite(path, "file", candidate)),
        target,
      );
    }
    if (heading !== undefined) target = { ...target, line: heading.line };
  }

  // Without a render command (the editor), the stamps of a rendered file are not known: accept them.
  if (match.stamp !== undefined && (kind !== "file" || repo.stampKnown(path))) {
    const slug = target.fragment?.slug;
    const stamp = kind === "file" ? repo.stamp(path, slug) : undefined;
    if (stamp === undefined) {
      const what = kind === "directory" ? "a directory" : "a file that is binary or cannot be read";
      return problem("invalid-stamp", `${what} has no stamp`, [format(path, kind)], target);
    }
    // Up to interref 0.5, a stamp covered the whole file, also with a heading. Such a stamp stays
    // good while the file is the same, because the section is then the same too. It does not for a
    // rendered file: its text in the repo can be the same when its rendered text is not. This
    // support is temporary, and a strict check already reports such a stamp.
    const whole = slug !== undefined && !repo.isRendered(path) && repo.stamp(path) === match.stamp;
    if (stamp !== match.stamp && !whole) {
      const section = slug === undefined ? path : `${path}#${slug}`;
      const what = repo.isRendered(path) ? `the rendered text of ${section}` : section;
      return problem("stale-stamp", `${what} changed since this ref was stamped`, [], target);
    }
    if (stamp !== match.stamp) {
      const old = problem(
        "whole-file-stamp",
        `this stamp of interref 0.5 covers the whole of ${path}, not the section; run stamp --migrate`,
        [`${format(path, kind)}@${stamp}`],
        target,
      );
      if (old.status !== "ok") return old;
    }
  }

  if (warning !== undefined) return problem(warning.rule, warning.message, [], target);
  return { ...base, target, status: "ok", suggestions: [] };
}

/**
 * Scans and checks every ref in the comments of one file. If the file is a YAML file that the
 * config names in `yaml-values`, it also scans and checks the refs in the YAML values. A file has
 * no refs if the config excludes it or if its language is not known.
 */
export function checkText(repo: Repo, source: string, text: string, options: CheckOptions = {}): RefRecord[] {
  if (repo.isExcluded(source)) return [];
  const matches = findRefs(source, text, repo.config.protocols, repo.readsYamlValues(source));
  if (matches.length === 0) return [];
  const lines = new LineIndex(text);
  return matches.map((match) => checkRef(repo, source, match, lines, options));
}

export interface RepoScan {
  readonly records: readonly RefRecord[];
  /** Text files read (binary files are skipped). */
  readonly filesScanned: number;
}

/** Checks the refs in every repo file accepted by `include` and not excluded by the config. */
export function scanRepo(repo: Repo, include: (path: string) => boolean = () => true, options: CheckOptions = {}): RepoScan {
  const records: RefRecord[] = [];
  let filesScanned = 0;
  for (const path of [...repo.files].sort()) {
    if (!include(path) || repo.isExcluded(path)) continue;
    const text = repo.text(path);
    if (text === undefined) continue;
    filesScanned++;
    records.push(...checkText(repo, path, text, options));
  }
  return { records, filesScanned };
}
