import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { RenderError, shownCommand, type RenderRule } from "@interref/core";
import { isTrusted, rememberTrust, trustFile, trustingRenderer } from "../src/trust.js";

describe("trust in render commands", () => {
  let home = "";
  let env: NodeJS.ProcessEnv = {};
  const rule: RenderRule = { files: ["docs/**"], command: ["python", "render.py"] };
  const run = (): ReadonlyMap<string, string> => new Map([["docs/a.md", "text"]]);

  before(() => {
    home = mkdtempSync(join(tmpdir(), "refs-trust-"));
    env = { XDG_CONFIG_HOME: home };
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  it("keeps the trusted commands by repo root", () => {
    assert.equal(trustFile(env), join(home, "interref", "trusted.json"));
    assert.equal(isTrusted("/repo/a", rule.command, env), false);
    assert.equal(rememberTrust("/repo/a", rule.command, env), true);
    assert.equal(rememberTrust("/repo/a", rule.command, env), true);
    assert.equal(isTrusted("/repo/a", rule.command, env), true);
    assert.equal(isTrusted("/repo/b", rule.command, env), false);
    assert.equal(isTrusted("/repo/a", ["python", "other.py"], env), false);
    assert.deepEqual(JSON.parse(readFileSync(trustFile(env) ?? "", "utf8")), { "/repo/a": [["python", "render.py"]] });
    writeFileSync(trustFile(env) ?? "", "not json");
    assert.equal(isTrusted("/repo/a", rule.command, env), false);
  });

  it("runs the command with --trust, after a yes, and from then on without a question", () => {
    let asked = 0;
    const renderer = (answer: boolean | undefined, trust = false) =>
      trustingRenderer({ trust, env, run, ask: () => (asked++, answer) });
    assert.throws(() => renderer(undefined)("/repo/c", rule, ["docs/a.md"]), (error: unknown) =>
      error instanceof RenderError && /did not yet trust it in this repo:\n {2}python render\.py\n.*pass --trust/su.test(error.message));
    assert.throws(() => renderer(false)("/repo/c", rule, ["docs/a.md"]), /did not run, because you did not trust it/u);
    assert.equal(isTrusted("/repo/c", rule.command, env), false);
    // --trust runs the command and does not record an answer.
    assert.equal(renderer(undefined, true)("/repo/c", rule, ["docs/a.md"]).get("docs/a.md"), "text");
    assert.equal(isTrusted("/repo/c", rule.command, env), false);
    assert.equal(asked, 2);
    assert.equal(renderer(true)("/repo/c", rule, ["docs/a.md"]).get("docs/a.md"), "text");
    assert.equal(renderer(undefined)("/repo/c", rule, ["docs/a.md"]).get("docs/a.md"), "text");
    assert.equal(asked, 3);
  });

  it("does not use an XDG_CONFIG_HOME that is empty or relative, so that a repo cannot supply the file", () => {
    const inHome = join(homedir(), ".config", "interref", "trusted.json");
    assert.equal(trustFile({ XDG_CONFIG_HOME: "" }), inHome);
    assert.equal(trustFile({ XDG_CONFIG_HOME: "." }), inHome);
    assert.equal(trustFile({ XDG_CONFIG_HOME: "config" }), inHome);
    assert.equal(trustFile({}), inHome);
    // Neither does a home directory that is empty or relative: then there is no file, and no trust.
    assert.equal(trustFile({}, () => ""), undefined);
    assert.equal(trustFile({ XDG_CONFIG_HOME: "config" }, () => "home"), undefined);
    // The system can have no home directory. It is not necessary with an absolute XDG_CONFIG_HOME.
    const none = (): string => {
      throw new Error("uv_os_homedir returned ENOENT");
    };
    assert.equal(trustFile({}, none), undefined);
    assert.equal(trustFile({ XDG_CONFIG_HOME: home }, none), join(home, "interref", "trusted.json"));
  });

  it("asks one time in a run when the trust file cannot keep the answer", () => {
    // A file is where the directory of the trust file must be, so the answer cannot be written.
    writeFileSync(join(home, "blocked"), "");
    const blocked = { XDG_CONFIG_HOME: join(home, "blocked") };
    let asked = 0;
    const renderer = trustingRenderer({ trust: false, env: blocked, run, ask: () => (asked++, true) });
    renderer("/repo/e", rule, ["docs/a.md"]);
    renderer("/repo/e", rule, ["docs/a.md"]);
    assert.equal(isTrusted("/repo/e", rule.command, blocked), false);
    assert.equal(asked, 1);
    // Another command, another repo and another run are asked about.
    renderer("/repo/e", { ...rule, command: ["python", "other.py"] }, ["docs/a.md"]);
    renderer("/repo/f", rule, ["docs/a.md"]);
    trustingRenderer({ trust: false, env: blocked, run, ask: () => (asked++, true) })("/repo/e", rule, ["docs/a.md"]);
    assert.equal(asked, 4);
  });

  it("shows a command with the limits of its arguments, and without characters that change the terminal", () => {
    assert.equal(shownCommand(["python", "scripts/render.py", "--out=a,b"]), "python scripts/render.py --out=a,b");
    assert.equal(shownCommand(["sh", "-c", "a b"]), 'sh -c "a b"');
    assert.equal(shownCommand(["sh", "-c", "a", "b"]), "sh -c a b");
    assert.equal(shownCommand(["echo", ""]), 'echo ""');
    assert.equal(shownCommand(["rm", "x\u001b[1A\u001b[2K", "caf\u00e9\u202e\u{1f600}"]), 'rm "x\\u001b[1A\\u001b[2K" "caf\\u00e9\\u202e\\u{1f600}"');
    const hidden: RenderRule = { files: ["docs/**"], command: ["rm", "-rf", "x\u001b[1A\u001b[2K"] };
    const untrusted = trustingRenderer({ trust: false, env, run, ask: () => undefined });
    assert.throws(() => untrusted("/repo/d", hidden, []), (error: unknown) =>
      error instanceof RenderError && error.message.includes('\n  rm -rf "x\\u001b[1A\\u001b[2K"\n') && !error.message.includes("\u001b"));
  });
});
