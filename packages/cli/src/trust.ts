/**
 * Trust in the render commands of a repo's config. A `render` rule names a program, and a repo that
 * someone else wrote can name any program. So the CLI runs such a command only when the user said
 * that they trust it in that repo, or passed `--trust`. It asks in a terminal, and keeps the answer
 * "yes" in `trusted.json`, by repo root and command: a command that changes is asked about again.
 */

import { mkdirSync, readFileSync, readSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isatty } from "node:tty";
import { RenderError, renderWithCommand, shownCommand, type Renderer, type RenderRule } from "@interref/core";

/**
 * The file with the trusted commands: an object from a repo root to the commands, each an array of
 * strings. An `XDG_CONFIG_HOME` that is empty or relative does not count, as the XDG specification
 * says, and neither does such a home directory (an empty `HOME`): the file would then be in the
 * working directory, where a repo could supply it and trust itself. Undefined when neither is an
 * absolute path, or when the system gives no home directory: then no file gives trust, and an
 * answer is kept only for the run (see `trustingRenderer`). `home` is called only when
 * `XDG_CONFIG_HOME` does not give the directory.
 */
export function trustFile(env: NodeJS.ProcessEnv = process.env, home: () => string = homedir): string | undefined {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, "interref", "trusted.json");
  try {
    const directory = home();
    return isAbsolute(directory) ? join(directory, ".config", "interref", "trusted.json") : undefined;
  } catch {
    // A user with no entry in the password database, and no HOME, has no home directory.
    return undefined;
  }
}

const sameCommand = (a: unknown, b: readonly string[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((part, i) => part === b[i]);

function readTrusted(file: string | undefined): Record<string, unknown[]> {
  const trusted: Record<string, unknown[]> = {};
  if (file === undefined) return trusted;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null) return trusted;
    for (const [root, commands] of Object.entries(value)) if (Array.isArray(commands)) trusted[root] = commands;
  } catch {
    // No file, or one that is not JSON: nothing is trusted.
  }
  return trusted;
}

/** Whether the user trusted `command` in the repo at `root`. */
export function isTrusted(root: string, command: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  return (readTrusted(trustFile(env))[root] ?? []).some((trusted) => sameCommand(trusted, command));
}

/** Records that the user trusts `command` in the repo at `root`. Returns false when the file cannot be written. */
export function rememberTrust(root: string, command: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const file = trustFile(env);
  if (file === undefined) return false;
  const trusted = readTrusted(file);
  trusted[root] = [...(trusted[root] ?? []).filter((each) => !sameCommand(each, command)), [...command]];
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(trusted, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** One line from the terminal, or undefined at the end of input. */
function readLine(): string | undefined {
  const byte = Buffer.alloc(1);
  let line = "";
  for (;;) {
    let read: number;
    try {
      read = readSync(0, byte, 0, 1, null);
    } catch (error) {
      // A terminal that another program left in non-blocking mode has no input yet: wait and try again.
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        continue;
      }
      return undefined;
    }
    if (read === 0) return line === "" ? undefined : line;
    const ch = byte.toString("latin1");
    if (ch === "\n") return line;
    line += ch;
  }
}

/**
 * Asks in the terminal whether to trust and run the command. Undefined when there is no terminal
 * to ask in: input or messages go to a file, a pipe or a CI log.
 */
export function askInTerminal(root: string, rule: RenderRule): boolean | undefined {
  if (!isatty(0) || !isatty(2)) return undefined;
  writeSync(
    2,
    [
      "interref: the config file of this repo names a command that renders files:",
      `  ${shownCommand(rule.command)}`,
      `The command runs on your computer, in ${root}. Run it only if you trust this repo.`,
      "Trust this command in this repo, and run it? [y/N] ",
    ].join("\n"),
  );
  return /^y(?:es)?$/iu.test((readLine() ?? "").trim());
}

/**
 * A renderer that runs a command only when it is trusted: with `trust` (the `--trust` option),
 * from an earlier answer, or from the answer that `ask` gets now. It throws `RenderError` otherwise.
 * It also keeps each "yes" itself, so that it asks one time in a run when the trust file cannot
 * keep the answer.
 */
export function trustingRenderer(options: {
  readonly trust: boolean;
  readonly name?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly ask?: (root: string, rule: RenderRule) => boolean | undefined;
  readonly run?: Renderer;
}): Renderer {
  const { trust, name = "interref", env = process.env, ask = askInTerminal, run = renderWithCommand } = options;
  const answered: { root: string; command: readonly string[] }[] = [];
  return (root, rule, files) => {
    const before = answered.some((yes) => yes.root === root && sameCommand(yes.command, rule.command));
    if (!trust && !before && !isTrusted(root, rule.command, env)) {
      const command = shownCommand(rule.command);
      const answer = ask(root, rule);
      if (answer === undefined) {
        throw new RenderError(
          `the config file names a command that renders files, and you did not yet trust it in this repo:\n  ${command}\n` +
            `Run ${name} check in a terminal to confirm it one time, or pass --trust to run it without the question.`,
        );
      }
      if (!answer) throw new RenderError(`the render command ${command} did not run, because you did not trust it`);
      answered.push({ root, command: rule.command });
      rememberTrust(root, rule.command, env);
    }
    return run(root, rule, files);
  };
}
