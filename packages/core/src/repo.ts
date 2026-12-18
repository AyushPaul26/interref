/** A snapshot of one git repo: which paths exist, which are tracked, their headings and stamps. */

import { execFile, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_CONFIG, excluder, globToRegExp, loadConfig, type Config, type RenderRule } from "./config.js";
import { extractHeadings, isMarkdownPath, type Heading } from "./markdown.js";
import { literalPath, sectionLines, stampLines, stampOf } from "./stamp.js";
import type { RefMatch } from "./syntax.js";

const run = promisify(execFile);

/** Reads text by absolute path. The VS Code extension returns unsaved editor text here. */
export type TextReader = (absolutePath: string) => string | undefined;

export type EntryKind = "file" | "directory";

/** Bytes looked at for a NUL when deciding that a file is binary. */
const BINARY_PROBE = 8192;

export const readTextFromDisk: TextReader = (absolutePath) => {
  try {
    const bytes = readFileSync(absolutePath);
    return bytes.subarray(0, BINARY_PROBE).includes(0) ? undefined : bytes.toString("utf8");
  } catch {
    return undefined;
  }
};

export class GitError extends Error {}

/** A `render` command of the config failed, or did not give the text of a file. */
export class RenderError extends Error {}

/**
 * Runs the command of a `render` rule for `files` (repo paths) and gives the text of each one.
 * The command gets the paths on stdin as a JSON array, and prints one JSON object: path to text.
 * A file that the command gives no text for is not in the result: `Repo` reports it when that
 * file is necessary, so that it does not stop the checks of the other files.
 */
export type Renderer = (root: string, rule: RenderRule, files: readonly string[]) => ReadonlyMap<string, string>;

/**
 * A command as text for a message or a question. The command comes from the config of a repo that
 * someone else can write, so the text must show exactly what runs: an argument that has more than
 * plain characters is in quotes, and a character that is not printable ASCII is an escape. Thus an
 * argument cannot change the text on the terminal, and the limits of each argument show.
 */
export function shownCommand(command: readonly string[]): string {
  return command
    .map((part) =>
      /^[\w@%+=:,./-]+$/u.test(part)
        ? part
        : JSON.stringify(part).replace(/[^\x20-\x7e]/gu, (char) => {
            const code = (char.codePointAt(0) ?? 0).toString(16);
            return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
          }),
    )
    .join(" ");
}

export const renderWithCommand: Renderer = (root, rule, files) => {
  const [program = "", ...args] = rule.command;
  const name = shownCommand(rule.command);
  const result = spawnSync(program, args, { cwd: root, input: JSON.stringify(files), encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  if (result.error !== undefined) {
    // Not the message of the error: it has the name of the program as the config gives it.
    const code: unknown = Reflect.get(result.error, "code");
    const reason = code === "ENOENT" ? "no such program" : typeof code === "string" && /^\w+$/u.test(code) ? code : "the program did not start";
    throw new RenderError(`render command ${name} did not run: ${reason}`);
  }
  if (result.status !== 0) {
    const reason = result.stderr.trim().split("\n").slice(-5).join("\n");
    throw new RenderError(`render command ${name} failed with ${result.signal ?? `exit code ${result.status}`}${reason === "" ? "" : `:\n${reason}`}`);
  }
  let output: unknown;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new RenderError(`render command ${name} did not print JSON`);
  }
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    throw new RenderError(`render command ${name} did not print a JSON object`);
  }
  const texts = new Map<string, string>();
  for (const file of files) {
    const text: unknown = Object.hasOwn(output, file) ? Reflect.get(output, file) : undefined;
    if (typeof text === "string") texts.set(file, text);
  }
  return texts;
};

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
    return stdout;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new GitError(`git ${args.join(" ")} failed in ${cwd}: ${reason}`);
  }
}

/** The top level of the repo that contains `path` (a file or a directory). */
export async function findRepoRoot(path: string): Promise<string> {
  let directory = path;
  try {
    if (!statSync(path).isDirectory()) directory = dirname(path);
  } catch {
    directory = dirname(path);
  }
  return realpathSync((await git(directory, ["rev-parse", "--show-toplevel"])).trim());
}

const splitNul = (output: string): string[] =>
  output
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => entry.normalize("NFC"));

export class Repo {
  private readonly fileSet: ReadonlySet<string>;
  private readonly trackedSet: ReadonlySet<string>;
  private readonly directorySet = new Set<string>([""]);
  private readonly trackedDirectories = new Set<string>([""]);
  private readonly byLowerCase = new Map<string, string[]>();
  private readonly children = new Map<string, Map<string, EntryKind>>();
  private readonly headingCache = new Map<string, readonly Heading[]>();
  /** By path: the headings of the text that stamps cover, which is the rendered text of a rendered file. */
  private readonly sectionCache = new Map<string, readonly Heading[]>();
  /** By path: the lines that stamps cover (undefined when the file is not text), and the stamps by slug. */
  private readonly stampCache = new Map<string, { lines?: readonly string[]; stamps: Map<string, string | undefined> }>();
  /** By the real path of a file, the cached paths that are symlinks to it, so that `invalidate` forgets them too. */
  private readonly linksTo = new Map<string, Set<string>>();
  private readonly excluded: (path: string) => boolean;
  private readonly yamlValues: readonly RegExp[];
  private readonly renderRules: readonly { rule: RenderRule; patterns: readonly RegExp[] }[];
  /** By render rule: the text that its command gave for each of its files. */
  private readonly renderedTexts = new Map<RenderRule, Map<string, string>>();

  /**
   * @param root absolute path of the repo top level
   * @param tracked paths in the git index
   * @param untracked untracked paths that are not ignored
   * @param renderer runs the `render` commands of the config. With `null`, the default, no command
   *   runs, and the stamps of the files that the config renders are not known (see `stampKnown`).
   *   The commands are programs that the repo names, so a caller must ask for them to run: pass
   *   `renderWithCommand`, or a renderer that first checks that the user trusts the command.
   */
  constructor(
    readonly root: string,
    tracked: readonly string[],
    untracked: readonly string[],
    private readonly readText: TextReader = readTextFromDisk,
    readonly config: Config = DEFAULT_CONFIG,
    private readonly renderer: Renderer | null = null,
  ) {
    this.excluded = excluder(config);
    this.yamlValues = config.yamlValues.map(globToRegExp);
    this.renderRules = config.render.map((rule) => ({ rule, patterns: rule.files.map(globToRegExp) }));
    this.trackedSet = new Set(tracked);
    this.fileSet = new Set([...tracked, ...untracked]);
    for (const file of this.fileSet) {
      this.addLowerCase(file);
      const isTracked = this.trackedSet.has(file);
      let child = file;
      let kind: EntryKind = "file";
      for (;;) {
        const slash = child.lastIndexOf("/");
        const parent = slash < 0 ? "" : child.slice(0, slash);
        let entries = this.children.get(parent);
        if (entries === undefined) {
          entries = new Map();
          this.children.set(parent, entries);
        }
        entries.set(child.slice(slash + 1), kind);
        if (isTracked) this.trackedDirectories.add(parent);
        if (parent === "") break;
        if (!this.directorySet.has(parent)) {
          this.directorySet.add(parent);
          this.addLowerCase(parent);
        }
        child = parent;
        kind = "directory";
      }
    }
  }

  /**
   * Lists the files of the repo that contains `path`, with `git ls-files`, and reads the config file.
   * Throws `ConfigError` when the config file is malformed, or when there is more than one.
   * `renderer` is as in the constructor: without one, no command of the config runs.
   */
  static async open(
    path: string,
    readText: TextReader = readTextFromDisk,
    renderer: Renderer | null = null,
  ): Promise<Repo> {
    const root = await findRepoRoot(path);
    const [tracked, deleted, untracked] = await Promise.all([
      git(root, ["ls-files", "-z", "--cached"]),
      git(root, ["ls-files", "-z", "--deleted"]),
      git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
    ]);
    // A file moved or deleted without git stays in the index until it is staged, but it is gone.
    // --deleted skips sparse-checkout files, so they still resolve.
    const gone = new Set(splitNul(deleted));
    const present = splitNul(tracked).filter((path) => !gone.has(path));
    return new Repo(root, present, splitNul(untracked), readText, loadConfig(root, readText), renderer);
  }

  /** Whether the config excludes `path` from scanning. */
  isExcluded(path: string): boolean {
    return this.excluded(path);
  }

  /**
   * Returns whether the config names `path` in `yaml-values`. If it does, a YAML value in that file
   * can be a ref, if the whole value is one ref.
   */
  readsYamlValues(path: string): boolean {
    return this.yamlValues.some((pattern) => pattern.test(path));
  }

  private addLowerCase(path: string): void {
    const key = path.toLowerCase();
    const list = this.byLowerCase.get(key);
    if (list === undefined) this.byLowerCase.set(key, [path]);
    else list.push(path);
  }

  /** All files: tracked, plus untracked files that are not ignored. */
  get files(): ReadonlySet<string> {
    return this.fileSet;
  }

  /** Whether `path` names a file or directory in the file list. Matching is case-sensitive. */
  kind(path: string): EntryKind | undefined {
    if (this.fileSet.has(path)) return "file";
    if (this.directorySet.has(path)) return "directory";
    return undefined;
  }

  /** Whether git tracks `path` (for a directory: at least one file in it). */
  isTracked(path: string): boolean {
    return this.trackedSet.has(path) || this.trackedDirectories.has(path);
  }

  /** Listed paths that differ from `path` only in case. */
  caseVariants(path: string): readonly string[] {
    return (this.byLowerCase.get(path.toLowerCase()) ?? []).filter((candidate) => candidate !== path);
  }

  /** The entries directly in `directory`, for completion. */
  list(directory: string): ReadonlyMap<string, EntryKind> {
    return this.children.get(directory) ?? new Map<string, EntryKind>();
  }

  /**
   * Looks for `path` on disk with exact case, for targets that git ignores. A case-insensitive
   * file system would accept a wrong case, so each segment is compared with `readdir`.
   */
  kindOnDisk(path: string): EntryKind | undefined {
    if (path === "") return "directory";
    let directory = this.root;
    for (const segment of path.split("/")) {
      try {
        if (!readdirSync(directory).some((name) => name.normalize("NFC") === segment)) return undefined;
      } catch {
        return undefined;
      }
      directory = join(directory, segment);
    }
    try {
      return statSync(directory).isDirectory() ? "directory" : "file";
    } catch {
      return undefined;
    }
  }

  absolute(path: string): string {
    return path === "" ? this.root : join(this.root, ...path.split("/"));
  }

  /** The repo-relative path of an absolute path, or undefined when it is outside the repo. */
  relative(absolutePath: string): string | undefined {
    let real = absolutePath;
    try {
      real = realpathSync(absolutePath);
    } catch {
      // A path that does not exist yet keeps its spelling.
    }
    const rel = relative(this.root, real);
    if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return rel.split(sep).join("/").normalize("NFC");
  }

  text(path: string): string | undefined {
    return this.readText(this.absolute(path));
  }

  /** Notes the real path of a path that is about to be cached, when it is a symlink. */
  private noteLink(path: string): void {
    const real = this.relative(this.absolute(path));
    if (real === undefined || real === path) return;
    const links = this.linksTo.get(real) ?? new Set<string>();
    links.add(path);
    this.linksTo.set(real, links);
  }

  /** Whether a `render` rule of the config names `path`: its headings and stamps come from rendered text. */
  isRendered(path: string): boolean {
    return this.renderRule(path) !== undefined;
  }

  /**
   * Whether the stamps of `path` can be calculated. They cannot for a rendered file when this
   * snapshot runs no render command, as in the editor: `check` then accepts each stamp of the file.
   * The headings are then those of the text in the repo, and the rendered text can have more, so
   * `check` also accepts a heading that is not there.
   */
  stampKnown(path: string): boolean {
    return this.renderer !== null || !this.isRendered(path);
  }

  private renderRule(path: string): RenderRule | undefined {
    return this.renderRules.find(({ patterns }) => patterns.some((pattern) => pattern.test(path)))?.rule;
  }

  /**
   * The text that headings and stamps come from. For a rendered file, it is the text that the
   * command of its rule gives. The command runs once, for all the files of the rule, the first time
   * that one of them is necessary. A file that git ignores is not in that run: the command runs
   * for it alone when it is necessary. A file that is binary or cannot be read (a broken symlink, a
   * submodule, a file that a sparse checkout leaves out) has no text to render, as it has no stamp:
   * the command does not get it. Throws `RenderError` when the command fails, or gives no text for
   * `path`: the text in the repo is not a substitute, because its stamps are different.
   */
  private stampText(path: string): string | undefined {
    const rule = this.renderRule(path);
    if (rule === undefined || this.renderer === null) return this.text(path);
    if (this.text(path) === undefined) return undefined;
    let texts = this.renderedTexts.get(rule);
    if (texts === undefined) {
      const files = [...this.fileSet].filter((file) => this.renderRule(file) === rule && this.text(file) !== undefined);
      // Not with no files: a command can refuse an empty list.
      texts = new Map(files.length === 0 ? [] : this.renderer(this.root, rule, files.sort()));
      this.renderedTexts.set(rule, texts);
    }
    if (!texts.has(path) && !this.fileSet.has(path)) {
      const alone = this.renderer(this.root, rule, [path]).get(path);
      if (alone !== undefined) texts.set(path, alone);
    }
    const text = texts.get(path);
    if (text === undefined) throw new RenderError(`render command ${shownCommand(rule.command)} gave no text for ${path}`);
    return text;
  }

  /** The headings of the text that stamps cover, with the lines of that text. */
  private sectionHeadings(path: string): readonly Heading[] {
    if (!isMarkdownPath(path)) return [];
    let headings = this.sectionCache.get(path);
    if (headings === undefined) {
      const text = this.stampText(path);
      headings = text === undefined ? [] : extractHeadings(text);
      this.noteLink(path);
      this.sectionCache.set(path, headings);
    }
    return headings;
  }

  /**
   * The headings of a Markdown file, cached until `invalidate`. Other files have none. A rendered
   * file has the headings of its rendered text, so also those that a template makes. Each one has
   * the line of the same heading in the repo file. A heading that is only in the rendered text has
   * the line of the heading before it, or line 1.
   */
  headings(path: string): readonly Heading[] {
    if (!isMarkdownPath(path)) return [];
    let headings = this.headingCache.get(path);
    if (headings === undefined) {
      headings = this.sectionHeadings(path);
      if (this.renderer !== null && this.isRendered(path)) {
        const text = this.text(path);
        const lines = new Map((text === undefined ? [] : extractHeadings(text)).map((heading) => [heading.slug, heading.line]));
        let line = 1;
        headings = headings.map((heading) => {
          line = lines.get(heading.slug) ?? line;
          return { ...heading, line };
        });
      }
      this.headingCache.set(path, headings);
    }
    return headings;
  }

  /**
   * The stamp of a file, or of its section under the heading `slug`, cached until `invalidate`.
   * Stamps, refs in comments and the comments that hold only refs do not count (see `stampLines`).
   * For a rendered file, the stamp covers the rendered text. Undefined for a file that is binary or
   * cannot be read, or when no heading has the slug.
   */
  stamp(path: string, slug?: string): string | undefined {
    let cached = this.stampCache.get(path);
    if (cached === undefined) {
      cached = { stamps: new Map() };
      const text = this.stampText(path);
      if (text !== undefined) cached.lines = this.linesOf(path, text);
      this.noteLink(path);
      this.stampCache.set(path, cached);
    }
    const key = slug === undefined ? "" : `#${slug}`;
    if (!cached.stamps.has(key)) {
      // The stamp of the whole file needs no headings, and thus no Markdown parser.
      const headings = slug === undefined ? [] : this.sectionHeadings(path);
      cached.stamps.set(key, cached.lines === undefined ? undefined : stampOf(cached.lines, headings, slug));
    }
    return cached.stamps.get(key);
  }

  /**
   * The lines that the stamp of `path` covers, or of its section under the heading `slug`, as
   * `sectionLines` gives them. For a rendered file, they are lines of the rendered text.
   */
  section(path: string, slug?: string): { first: number; last: number } | undefined {
    return sectionLines(slug === undefined ? [] : this.sectionHeadings(path), slug);
  }

  /**
   * The stamp of interref 0.5 and before: of the whole file, from its text in the repo, also for a
   * rendered file. `stamp --migrate` uses it to tell which stamps were current.
   */
  sourceStamp(path: string): string | undefined {
    if (!this.isRendered(path)) return this.stamp(path);
    const text = this.text(path);
    return text === undefined ? undefined : stampOf(this.linesOf(path, text));
  }

  private linesOf(path: string, text: string): string[] {
    const read = (ref: RefMatch): RefMatch => literalPath(this, path, ref);
    return stampLines(path, text, this.config.protocols, this.readsYamlValues(path), read);
  }

  /**
   * A snapshot of the same files that runs no render command (see `stampKnown`). It shares no
   * cached headings or stamps with this one.
   */
  withoutRenderer(): Repo {
    const untracked = [...this.fileSet].filter((file) => !this.trackedSet.has(file));
    return new Repo(this.root, [...this.trackedSet], untracked, this.readText, this.config, null);
  }

  /**
   * Forgets cached headings and stamps for one path, and for the symlinks to it, or for all paths.
   * Returns whether it forgot any, that is whether a ref that was checked may now resolve differently.
   */
  invalidate(path?: string): boolean {
    if (path === undefined) {
      const cached = this.headingCache.size > 0 || this.stampCache.size > 0;
      this.headingCache.clear();
      this.sectionCache.clear();
      this.renderedTexts.clear();
      this.stampCache.clear();
      this.linksTo.clear();
      return cached;
    }
    let forgot = false;
    // The command renders all the files of a rule in one run, so it runs again for all of them.
    const rule = this.renderRule(path);
    if (rule !== undefined) this.renderedTexts.delete(rule);
    for (const each of [path, ...(this.linksTo.get(path) ?? [])]) {
      if (this.headingCache.delete(each)) forgot = true;
      this.sectionCache.delete(each);
      if (this.stampCache.delete(each)) forgot = true;
    }
    return forgot;
  }
}
