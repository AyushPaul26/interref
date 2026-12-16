#!/usr/bin/env node
/** interref: outgoing refs, backlinks, broken refs and the link graph of a git repo. */

import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ConfigError,
  GitError,
  graphView,
  nestedHeadingMessage,
  parseFragment,
  readTextFromDisk,
  RefGraph,
  RenderError,
  Repo,
  scanRepo,
  similarSlugs,
  toDot,
  toDrawio,
  toMermaid,
  topLevelSlugs,
  type RefRecord,
  type ResolvedTarget,
} from "@interref/core";
import {
  contextBlock,
  describeTarget,
  location,
  printJson,
  problemLine,
  recordJson,
  refJson,
  sarif,
  sectionOf,
  type ContextOptions,
  type JsonValue,
} from "./format.js";
import { trustingRenderer } from "./trust.js";
import {
  compareVersions,
  installedExtension,
  installExtension,
  latestExtensionRelease,
  UpdateError,
  upgradeNotice,
  VERSION,
} from "./update.js";

/** esbuild replaces this with skills/iref/SKILL.md. tsrs output (the unit tests) has no value. */
declare const INTERREF_GUIDE: string | undefined;

/** The name that the user typed: `iref` is a short name for `interref`. */
const NAME = basename(process.argv[1] ?? "") === "iref" ? "iref" : "interref";

const USAGE = `Usage: ${NAME} <command> [options]

Commands:
  links <file>... [--to <file>]  Refs written in the files, optionally only those that reach <file>
  backlinks <path>...          Refs in the repo that point at the files or directories
  check [<path>...]            Report broken refs in the repo or under the paths
  stamp <path>... [--to <file>]  Write the current stamp of the target into each stamped ref in the paths
  graph [<file>]               Export the link graph, whole repo or around one file (> x.drawio)
  install-extension            Install or update the VS Code extension from the newest GitHub release

Options:
  -r, --recursive              Follow refs transitively (links, backlinks)
      --depth N                Stop after N hops (recursive walks; graph around a file: default 1)
  -C N, -A N, -B N             Show N lines of context around each ref where it is written
  -T N, --show-target N        Show N lines of the target, from the heading or the top
      --format F               text | json | ndjson, plus sarif for check; dot | mermaid | json | drawio for graph
      --add P                  stamp: also stamp the P: refs that have no stamp (repeat for more protocols)
      --to <file>#<heading>    stamp: only the refs to that heading (--to <file>: to the file or its headings)
      --migrate                stamp: only the stamps of interref 0.5 that are current, as stamps of this version
      --strict                 check: a stamp of interref 0.5 on a ref with a heading is an error (whole-file-stamp)
      --trust                  Run the render commands of the config file without the question
      --editor CMD             install-extension: the editor's command (default code; also cursor, windsurf, codium)
      --prerelease             install-extension: also use prereleases
      --check                  install-extension: only tell if an update is available
      --guide                  Print the guide for coding agents: how to write, place and check refs
  -h, --help                   Show this help
  -v, --version                Show the version

A path argument of - reads the paths from stdin, one on each line, or NUL-separated (git diff -z).
From stdin, a path that does not exist is not an error: backlinks still finds the refs to it.
Paths in output are relative to the repo root. Exit codes: 0 clean, 1 broken refs, 2 usage or other error.
links and backlinks also exit 1 when a ref that they list is broken.
Once a day, the CLI asks npm for a newer stable version. INTERREF_NO_UPDATE_CHECK=1 turns this off.
A ref starts with a protocol name from the config file: iref: or sync: by default.
Only heading fragments (#some-heading) are supported for now. iref is a short name for interref.
A ref can end in a stamp, @ and 8 hex digits of the SHA-256 of its target's text (iref:/a.md#b@3f9a1c2e).
With a heading, the stamp covers the section of that heading; without one, the whole file.
check fails when the target changes; stamp writes the new stamp once you have checked the ref.
Stamp only the refs that you checked: --to keeps the refs to one file or heading.
A stamp of interref 0.5 covers the whole file also with a heading. check accepts it while the file is
the same, but this support is temporary: run stamp --migrate, then use check --strict.
The config file can name a command that renders template files: their stamps cover the rendered text.
The command runs only after you confirm in a terminal, one time, that you trust it in this repo, or with --trust.

The guide is an Agent Skill file. Read it for best practices, or save it as a skill, for example
  ${NAME} --guide > .claude/skills/iref/SKILL.md or ${NAME} --guide > .agents/skills/iref/SKILL.md
If the repo has its own iref skill and it is different, the repo's skill wins.`;

class UsageError extends Error {}

const OPTIONS = {
  recursive: { type: "boolean", short: "r" },
  depth: { type: "string" },
  context: { type: "string", short: "C" },
  after: { type: "string", short: "A" },
  before: { type: "string", short: "B" },
  "show-target": { type: "string", short: "T" },
  format: { type: "string" },
  to: { type: "string" },
  add: { type: "string", multiple: true },
  migrate: { type: "boolean" },
  strict: { type: "boolean" },
  trust: { type: "boolean" },
  editor: { type: "string" },
  prerelease: { type: "boolean" },
  check: { type: "boolean" },
  guide: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

function count(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${name} needs a whole number, not "${value}"`);
  return n;
}

function format<T extends string>(value: string | undefined, allowed: readonly T[]): T {
  const chosen = value ?? allowed[0];
  const match = allowed.find((candidate) => candidate === chosen);
  if (match === undefined) throw new UsageError(`--format must be one of ${allowed.join(", ")}`);
  return match;
}

function contextOptions(values: Values): ContextOptions {
  const around = count(values.context, "-C", 0);
  return {
    before: count(values.before, "-B", around),
    after: count(values.after, "-A", around),
    target: count(values["show-target"], "-T", 0),
  };
}

/** A command-line path as a repo path that must exist in the file list. */
function repoPath(repo: Repo, argument: string): string {
  const path = repo.relative(resolve(argument));
  if (path === undefined) throw new UsageError(`${argument} is outside the repo at ${repo.root}`);
  if (repo.kind(path) === undefined) throw new UsageError(`${argument} is not a file or directory known to git`);
  return path;
}

function onePath(positionals: readonly string[], command: string): string {
  const [path, ...rest] = positionals;
  if (path === undefined || rest.length > 0 || path === "-") throw new UsageError(`${command} takes exactly one file`);
  return path;
}

/**
 * The repo paths of the arguments, or of the paths on stdin for `-`. A path from stdin may name
 * nothing, as a deleted file in a diff does; an argument must exist, so that a typing error shows.
 */
function repoPaths(repo: Repo, positionals: readonly string[]): string[] {
  if (!positionals.includes("-")) return positionals.map((argument) => repoPath(repo, argument));
  if (positionals.length > 1) throw new UsageError("- must be the only path argument");
  const input = readFileSync(0, "utf8");
  const lines = input.includes("\0") ? input.split("\0") : input.split(/\r?\n/u);
  return lines
    .filter((line) => line !== "")
    .map((line) => {
      const path = repo.relative(resolve(line));
      if (path === undefined) throw new UsageError(`${line} is outside the repo at ${repo.root}`);
      return path;
    });
}

const hasError = (records: readonly RefRecord[]): boolean => records.some((record) => record.status === "error");

function printRecord(repo: Repo, record: RefRecord, context: ContextOptions): void {
  let line = `${location(record)}  ${record.raw}`;
  if (record.target !== undefined) line += `  -> ${describeTarget(record)}`;
  if (record.rule !== undefined) line += `  ${record.status} ${record.rule}: ${record.message ?? ""}`;
  console.log(line);
  for (const extra of contextBlock(repo, record, context)) console.log(extra);
}

/** The files reachable from `root` as a tree; each file is expanded once. */
function tree(
  graph: RefGraph,
  root: string,
  depth: number,
  reverse: boolean,
): { lines: string[]; json: JsonValue[]; broken: RefRecord[] } {
  const expanded = new Set<string>();
  const json: JsonValue[] = [];
  const brokenRefs: RefRecord[] = [];
  const lines: string[] = [root];
  const walk = (path: string, prefix: string, level: number, ancestors: readonly string[]): void => {
    expanded.add(path);
    const records = reverse ? graph.incoming(path) : graph.outgoing(path);
    const broken = reverse ? [] : records.filter((record) => record.target === undefined);
    const next = graph.neighbours(path, reverse);
    const entries = [...next.map((p) => ({ kind: "path" as const, p })), ...broken.map((r) => ({ kind: "broken" as const, r }))];
    entries.forEach((entry, index) => {
      const last = index === entries.length - 1;
      const branch = prefix + (last ? "└── " : "├── ");
      const childPrefix = prefix + (last ? "    " : "│   ");
      if (entry.kind === "broken") {
        lines.push(`${branch}✗ ${entry.r.raw} (${entry.r.rule ?? "broken"})`);
        brokenRefs.push(entry.r);
        json.push({ depth: level, from: path, to: null, ...recordJson(entry.r) });
        return;
      }
      const child = entry.p;
      json.push(reverse ? { depth: level, from: child, to: path } : { depth: level, from: path, to: child });
      if (ancestors.includes(child) || child === path) lines.push(`${branch}${child}  (cycle)`);
      else if (expanded.has(child)) lines.push(`${branch}${child}  (see above)`);
      else if (level >= depth) lines.push(`${branch}${child}  …`);
      else {
        lines.push(`${branch}${child}`);
        walk(child, childPrefix, level + 1, [...ancestors, path]);
      }
    });
  };
  walk(root, "", 1, []);
  return { lines, json, broken: brokenRefs };
}

/** Prints the tree and returns the exit code: 1 when a broken ref is in it. */
function printTree(graph: RefGraph, root: string, depth: number, reverse: boolean, outputFormat: string): number {
  const { lines, json, broken } = tree(graph, root, depth, reverse);
  if (outputFormat === "text") for (const line of lines) console.log(line);
  else printJson(json, outputFormat === "json" ? "json" : "ndjson");
  return hasError(broken) ? 1 : 0;
}

/** Prints the refs, the same way for links and backlinks, and returns 1 when one is broken. */
function printRecords(repo: Repo, records: readonly RefRecord[], values: Values, outputFormat: string): number {
  if (outputFormat !== "text") printJson(records.map(recordJson), outputFormat === "json" ? "json" : "ndjson");
  else for (const record of records) printRecord(repo, record, contextOptions(values));
  return hasError(records) ? 1 : 0;
}

function commandLinks(repo: Repo, values: Values, positionals: readonly string[]): number {
  const outputFormat = format(values.format, ["text", "json", "ndjson"] as const);
  const to = values.to === undefined ? undefined : repoPath(repo, values.to);
  const depth = count(values.depth, "--depth", Number.POSITIVE_INFINITY);

  if (values.recursive === true) {
    const file = repoPath(repo, onePath(positionals, "links -r"));
    const graph = new RefGraph(scanRepo(repo).records);
    if (to === undefined) return printTree(graph, file, depth, false, outputFormat);
    const paths = graph.pathsBetween(file, to, depth);
    if (outputFormat !== "text") {
      printJson(paths.map((path) => ({ path, hops: path.length - 1 })), outputFormat);
    } else {
      const width = Math.max(0, ...paths.map((path) => path.join(" -> ").length));
      for (const path of paths) {
        const hops = path.length - 1;
        console.log(`${path.join(" -> ").padEnd(width)}   (${hops === 1 ? "direct" : `${hops} hops`})`);
      }
      if (paths.length === 0) console.log(`no chain of refs leads from ${file} to ${to}`);
    }
    return 0;
  }

  if (positionals.length === 0) throw new UsageError("links needs a file");
  const files = new Set(repoPaths(repo, positionals));
  for (const file of files) {
    if (repo.kind(file) === "directory") throw new UsageError(`${file} is a directory; links needs a file`);
  }
  const { records } = scanRepo(repo, (path) => files.has(path));
  const shown = to === undefined ? records : records.filter((record) => record.target?.path === to);
  return printRecords(repo, shown, values, outputFormat);
}

function commandBacklinks(repo: Repo, values: Values, positionals: readonly string[]): number {
  const outputFormat = format(values.format, ["text", "json", "ndjson"] as const);
  const { records } = scanRepo(repo);
  if (values.recursive === true) {
    const file = repoPath(repo, onePath(positionals, "backlinks -r"));
    return printTree(new RefGraph(records), file, count(values.depth, "--depth", Number.POSITIVE_INFINITY), true, outputFormat);
  }
  if (positionals.length === 0) throw new UsageError("backlinks needs a path");
  // By the path that each ref names, so that a ref to a deleted file is found too.
  const targets = new Set(repoPaths(repo, positionals));
  const shown = records.filter((record) => record.targetPath !== undefined && targets.has(record.targetPath));
  return printRecords(repo, shown, values, outputFormat);
}

/** Whether `path` is one of the roots or under one. Without roots (no arguments), every path is. */
function under(roots: readonly string[] | undefined): (path: string) => boolean {
  return (path) => roots === undefined || roots.some((root) => root === "" || path === root || path.startsWith(`${root}/`));
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

function commandCheck(repo: Repo, values: Values, positionals: readonly string[]): number {
  const outputFormat = format(values.format, ["text", "json", "ndjson", "sarif"] as const);
  // With -, an empty list checks nothing; with no arguments, the whole repo.
  const roots = positionals.length === 0 ? undefined : repoPaths(repo, positionals);
  const scan = scanRepo(repo, under(roots), { strict: values.strict === true });
  const problems = scan.records.filter((record) => record.status !== "ok");
  const errors = problems.filter((record) => record.status === "error").length;
  // A section that changed since a stamp, and every ref in the repo to it, to a section in it or
  // around it, or to its whole file: each one may need the change.
  const changed = (record: RefRecord): ResolvedTarget | undefined =>
    record.rule === "stale-stamp" ? record.target : undefined;
  // The refs outside the paths are only listed. That needs no rendered text, so their scan runs no
  // render command: a command that fails or is not trusted does not stop a check that did not need it.
  const outside = roots !== undefined && problems.some((record) => changed(record) !== undefined);
  const inRoots = under(roots);
  const all = outside
    ? [...scan.records, ...scanRepo(repo.withoutRenderer(), (path) => !inRoots(path)).records].sort((a, b) =>
        a.source.path < b.source.path ? -1 : a.source.path > b.source.path ? 1 : 0,
      )
    : scan.records;
  const lines = (target: ResolvedTarget): { first: number; last: number } | undefined =>
    repo.section(target.path, target.fragment?.slug);
  const refsTo = (section: ResolvedTarget): RefRecord[] => {
    const outer = lines(section);
    return all.filter((ref) => {
      if (ref.target?.path !== section.path || ref.target.kind !== "file" || outer === undefined) return false;
      // Sections are nested, so two that share a line are the same, or one is in the other.
      const inner = lines(ref.target);
      return inner !== undefined && inner.first < outer.last && outer.first < inner.last;
    });
  };

  if (outputFormat === "sarif") console.log(JSON.stringify(sarif(problems), null, 2));
  else if (outputFormat !== "text") {
    const json = problems.map((record) => {
      const section = changed(record);
      return section === undefined ? recordJson(record) : { ...recordJson(record), refs: refsTo(section).map(refJson) };
    });
    printJson(json, outputFormat);
  } else {
    const context = contextOptions(values);
    // The refs to a changed section show once, under its first stale stamp.
    const listed = new Set<string>();
    for (const record of problems) {
      console.log(problemLine(record));
      for (const extra of contextBlock(repo, record, context)) console.log(extra);
      const section = changed(record);
      if (section === undefined || listed.has(sectionOf(section))) continue;
      listed.add(sectionOf(section));
      console.log(`  refs to ${sectionOf(section)}:`);
      for (const ref of refsTo(section)) console.log(`    ${location(ref)}  ${ref.raw}`);
    }
    const warnings = problems.length - errors;
    const parts = [plural(errors, "broken ref")];
    if (warnings > 0) parts.push(plural(warnings, "warning"));
    console.log(`${parts.join(", ")} (${scan.records.length} refs in ${plural(scan.filesScanned, "file")})`);
  }
  return errors > 0 ? 1 : 0;
}

/**
 * The target of `stamp --to`: a file, and the slug of one of its headings after `#`. A `#` can also
 * be part of a file name. So an argument that is a path of the repo is that path. If it is not, the
 * heading starts at the last `#`, because a slug has no `#`.
 */
function stampTarget(repo: Repo, argument: string): { path: string; slug?: string } {
  const hash = argument.lastIndexOf("#");
  const whole = repo.relative(resolve(argument));
  const path = hash < 0 || (whole !== undefined && repo.kind(whole) !== undefined) ? undefined : repo.relative(resolve(argument.slice(0, hash)));
  if (path === undefined || repo.kind(path) !== "file") return { path: repoPath(repo, argument) };
  const fragment = parseFragment(argument.slice(hash + 1));
  if (!fragment.ok) throw new UsageError(`--to ${argument}: ${fragment.problem.message}`);
  const { slug } = fragment.value;
  const headings = repo.headings(path);
  const heading = headings.find((candidate) => candidate.slug === slug);
  if (heading?.nested === true) throw new UsageError(`--to ${argument}: ${nestedHeadingMessage(slug, path)}`);
  if (heading === undefined) {
    const near = similarSlugs(slug, topLevelSlugs(headings))[0];
    throw new UsageError(`--to ${argument}: no heading #${slug} in ${path}${near === undefined ? "" : `; did you mean #${near}?`}`);
  }
  return { path, slug };
}

/**
 * Writes the current stamp of the target into each stamped ref in the paths, and into the refs of
 * the `--add` protocols that have none. `--to` keeps only the refs to one file or heading. A broken
 * ref is not stamped: it shows as in `check`.
 *
 * `--migrate` is for a repo that comes from interref 0.5, where a stamp covered the whole target
 * file, as its text is in the repo. It writes the stamp of this version only where the old stamp is
 * current, so that a target that changed since its stamp still shows in `check`.
 */
function commandStamp(repo: Repo, values: Values, positionals: readonly string[]): number {
  format(values.format, ["text"] as const);
  if (positionals.length === 0) throw new UsageError("stamp needs a path");
  const add = new Set(values.add);
  for (const protocol of add) {
    if (!repo.config.protocols.includes(protocol)) {
      throw new UsageError(`--add ${protocol}: the protocols are ${repo.config.protocols.join(", ")}`);
    }
  }
  const migrate = values.migrate === true;
  if (migrate && add.size > 0) throw new UsageError("--migrate takes no --add: it changes only the stamps that are there");
  const to = values.to === undefined ? undefined : stampTarget(repo, values.to);
  const wanted = (record: RefRecord): boolean =>
    (record.stamp !== undefined || add.has(record.raw.slice(0, record.raw.indexOf(":")))) &&
    (to === undefined || (record.targetPath === to.path && (to.slug === undefined || record.target?.fragment?.slug === to.slug)));
  const scan = scanRepo(repo, under(repoPaths(repo, positionals)));
  // The new stamps, by the file that holds the refs.
  const edits = new Map<string, { record: RefRecord; stamp: string }[]>();
  let broken = 0;
  let left = 0;
  for (const record of scan.records) {
    if (!wanted(record)) continue;
    const target = record.target;
    // A stale stamp and a stamp of interref 0.5 are the errors that a new stamp corrects.
    const usable = record.status !== "error" || record.rule === "stale-stamp" || record.rule === "whole-file-stamp";
    const stamp = usable && target?.kind === "file" ? repo.stamp(target.path, target.fragment?.slug) : undefined;
    if (stamp === undefined) {
      // A ref to a directory has no stamp; only a ref that already has one is an error.
      if (record.status === "error") {
        console.log(problemLine(record));
        broken++;
      }
      continue;
    }
    if (stamp === record.stamp) continue;
    if (migrate && record.stamp !== repo.sourceStamp(target?.path ?? "")) {
      console.log(`${location(record)}  ${record.raw}  not migrated: ${target?.path ?? ""} changed since this ref was stamped`);
      left++;
      continue;
    }
    const list = edits.get(record.source.path) ?? [];
    list.push({ record, stamp });
    edits.set(record.source.path, list);
  }

  // The files written so far, by their device and inode (a hard link has its own real path), or by
  // their real path where the file system gives no inode. A symlink is not written through: the file
  // that it points to is written when it is in the paths too. A file that two paths reach is written
  // once: a second write would put its stamps at the offsets of the text before the first.
  const written = new Map<string, string>();
  let stamped = 0;
  let refused = 0;
  for (const [path, list] of edits) {
    const file = repo.absolute(path);
    if (lstatSync(file).isSymbolicLink()) {
      const target = repo.relative(file);
      if (target === undefined || !edits.has(target)) {
        console.log(`${path}  not stamped: a symlink; stamp the file that it points to`);
        refused++;
      }
      continue;
    }
    const { dev, ino } = statSync(file, { bigint: true });
    const real = ino === 0n ? realpathSync.native(file) : `${dev}:${ino}`;
    const same = written.get(real);
    if (same !== undefined) {
      console.log(`${path}  not stamped: the same file as ${same}`);
      continue;
    }
    // Reading replaces the bytes that are not UTF-8, so writing the text back would change them.
    let text = repo.text(path) ?? "";
    if (!Buffer.from(text, "utf8").equals(readFileSync(file))) {
      console.log(`${path}  not stamped: it is not valid UTF-8, and stamp would change its bytes`);
      refused++;
      continue;
    }
    for (const { record, stamp } of list.toReversed()) {
      const unstamped = record.stamp === undefined ? record.raw : record.raw.slice(0, -record.stamp.length - 1);
      text = `${text.slice(0, record.start)}${unstamped}@${stamp}${text.slice(record.end)}`;
    }
    writeFileSync(file, text);
    written.set(real, path);
    for (const { record, stamp } of list) {
      console.log(`${location(record)}  ${record.raw}  ${record.stamp === undefined ? "stamped" : `@${record.stamp} ->`} @${stamp}`);
    }
    stamped += list.length;
  }
  const parts = [`${plural(stamped, "ref")} stamped`];
  if (broken > 0) parts.push(plural(broken, "broken ref"));
  if (left > 0) parts.push(`${plural(left, "ref")} not migrated`);
  if (refused > 0) parts.push(`${plural(refused, "file")} not stamped`);
  console.log(`${parts.join(", ")} (${plural(scan.records.length, "ref")} in ${plural(scan.filesScanned, "file")})`);
  return broken > 0 || refused > 0 || left > 0 ? 1 : 0;
}

function commandGraph(repo: Repo, values: Values, positionals: readonly string[]): number {
  const outputFormat = format(values.format, ["dot", "mermaid", "json", "drawio"] as const);
  if (positionals.length > 1) throw new UsageError("graph takes at most one file");
  const center = positionals[0] === undefined ? undefined : repoPath(repo, positionals[0]);
  const view = graphView(new RefGraph(scanRepo(repo).records), {
    center,
    depth: count(values.depth, "--depth", 1),
    centerKind: center === undefined ? "file" : (repo.kind(center) ?? "file"),
  });
  if (outputFormat === "json") {
    const edges = view.edges.map(({ from, to, count: refs, broken }) => ({ from, to, refs, broken }));
    console.log(JSON.stringify({ nodes: view.nodes.map(({ path, kind }) => ({ path, kind })), edges }, null, 2));
  } else if (outputFormat === "drawio") console.log(toDrawio(view));
  else if (outputFormat === "dot") console.log(toDot(view));
  else console.log(toMermaid(view));
  return 0;
}

async function commandInstallExtension(values: Values, positionals: readonly string[]): Promise<number> {
  if (positionals.length > 0) throw new UsageError("install-extension takes no arguments");
  const editor = values.editor ?? "code";
  const installed = installedExtension(editor);
  const release = await latestExtensionRelease(values.prerelease === true);
  const current = installed === undefined ? "is not installed" : `${installed} is installed`;
  const upToDate = installed !== undefined && compareVersions(installed, release.version) >= 0;
  if (values.check === true) {
    const verdict = upToDate ? "No update is necessary." : `Run ${NAME} install-extension${values.prerelease === true ? " --prerelease" : ""} to install it.`;
    console.log(`The interref extension ${current} in ${editor}. The newest release is ${release.version}. ${verdict}`);
    return 0;
  }
  if (upToDate) {
    console.log(`The interref extension ${installed} is installed in ${editor}. It is the newest release.`);
    return 0;
  }
  console.log(`Installing the interref extension ${release.version} in ${editor}...`);
  await installExtension(editor, release);
  console.log(`Installed. If ${editor} is open, reload its window to use ${release.version}.`);
  return 0;
}

const COMMANDS: Readonly<Record<string, (repo: Repo, values: Values, positionals: readonly string[]) => number>> = {
  links: commandLinks,
  backlinks: commandBacklinks,
  check: commandCheck,
  stamp: commandStamp,
  graph: commandGraph,
};

async function main(argv: readonly string[]): Promise<number> {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version === true) {
    console.log(VERSION);
    return 0;
  }
  if (values.guide === true) {
    process.stdout.write(typeof INTERREF_GUIDE === "string" ? INTERREF_GUIDE : "");
    return 0;
  }
  if (values.help === true || command === undefined) {
    console.log(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }
  if (command === "install-extension") return commandInstallExtension(values, rest);
  const run = COMMANDS[command];
  if (run === undefined) throw new UsageError(`unknown command "${command}"`);
  if (values.strict === true && command !== "check") throw new UsageError("--strict is an option of check");
  const renderer = trustingRenderer({ trust: values.trust === true, name: NAME });
  return run(await Repo.open(process.cwd(), readTextFromDisk, renderer), values, rest);
}

main(process.argv.slice(2)).then(
  async (code) => {
    process.exitCode = code;
    const notice = await upgradeNotice(NAME);
    if (notice !== undefined) console.error(`\n${notice}`);
  },
  (error: unknown) => {
    if (error instanceof UsageError || error instanceof GitError || error instanceof ConfigError || error instanceof RenderError || error instanceof UpdateError) {
      console.error(`${NAME}: ${error.message}`);
      if (error instanceof UsageError) console.error(`Run ${NAME} --help for usage.`);
      process.exitCode = 2;
    } else {
      console.error(error);
      process.exitCode = 2;
    }
  },
);
