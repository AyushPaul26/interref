import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Tests run the bundle that npm ships.
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "interref.mjs");

let root = "";

function refs(...args: string[]): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "refs-cli-")));
  const files: Record<string, string> = {
    "docs/auth.md": "# Auth\n\n## Token lifetime\n\n<!-- see iref:./tokens.md -->\n",
    "docs/tokens.md": "## Tokens\n\n<!-- Implemented in iref:../src/session.ts -->\n",
    "src/session.ts": "// TTL must match iref:/docs/auth.md#token-lifetime\nexport const ttl = 15;\n",
    "src/pool.go": "// iref:./config.go and iref:/docs/auth.md#token-lifetimes\n",
    ".interref.json": '{ "exclude": ["fixtures/**"] }\n',
    "fixtures/example.md": "iref:/does/not/exist\n",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("interref check", () => {
  it("reports broken refs and exits 1", () => {
    const { code, stdout } = refs("check");
    assert.equal(code, 1);
    assert.match(stdout, /^src\/pool\.go:1:4 {2}error {2}iref:\.\/config\.go {2}no such file/mu);
    assert.match(stdout, /#token-lifetimes .*did you mean #token-lifetime\? \[missing-anchor\]/u);
    assert.match(stdout, /2 broken refs \(5 refs in 5 files\)$/mu);
    assert.doesNotMatch(stdout, /fixtures/u);
  });

  it("limits the check to paths and exits 0 when clean", () => {
    const { code, stdout } = refs("check", "docs");
    assert.equal(code, 0);
    assert.match(stdout, /0 broken refs \(2 refs in 2 files\)/u);
  });

  it("writes JSON and SARIF", () => {
    const json: unknown = JSON.parse(refs("check", "--format", "json").stdout);
    assert.ok(Array.isArray(json));
    assert.equal(json.length, 2);
    const sarif: unknown = JSON.parse(refs("check", "--format", "sarif").stdout);
    assert.ok(typeof sarif === "object" && sarif !== null && "version" in sarif && sarif.version === "2.1.0");
  });
});

describe("the Markdown parser of the bundle", () => {
  // A copy of the bundle with no node_modules cannot find the `satteri` package, which has the parser.
  const aloneIn = (cwd: string, ...args: string[]): ReturnType<typeof refs> => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "refs-alone-")));
    try {
      cpSync(CLI, join(dir, "interref.mjs"));
      const result = spawnSync(process.execPath, [join(dir, "interref.mjs"), ...args], { cwd, encoding: "utf8" });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const alone = (...args: string[]): ReturnType<typeof refs> => aloneIn(root, ...args);

  it("loads only for a command that reads Markdown", () => {
    assert.deepEqual(alone("--version"), refs("--version"));
    assert.deepEqual(alone("check", "docs"), refs("check", "docs"));
  });

  it("does not load for the stamp of a whole Markdown file", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "refs-alone-stamp-")));
    try {
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "spec.md"), "# Spec\n\nA token lasts 15 minutes.\n");
      writeFileSync(join(repo, "src/a.py"), "# sync:/spec.md@00000000\n");
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["add", "-A"], { cwd: repo });
      const result = aloneIn(repo, "check");
      const usual = spawnSync(process.execPath, [CLI, "check"], { cwd: repo, encoding: "utf8" });
      assert.deepEqual(result, { code: usual.status, stdout: usual.stdout, stderr: usual.stderr });
      assert.equal(result.code, 1);
      assert.match(result.stdout + result.stderr, /spec\.md/u);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("tells how to get the WebAssembly build when there is no native binary", () => {
    const { code, stdout, stderr } = alone("check");
    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.match(stderr, /^interref: no Markdown parser for \S+\. .*\n.*\n {2}npm install --global --cpu=wasm32 @normal-computing\/interref\n$/u);
  });
});

describe("interref links and backlinks", () => {
  it("lists outgoing refs with their targets and context", () => {
    const { code, stdout } = refs("links", "src/session.ts", "-A", "1");
    assert.equal(code, 0);
    assert.match(stdout, /src\/session\.ts:1:19 {2}iref:\/docs\/auth\.md#token-lifetime {2}-> docs\/auth\.md#token-lifetime \(line 3\)/u);
    assert.match(stdout, /^ {3}2 \| export const ttl = 15;$/mu);
  });

  it("lists backlinks", () => {
    const { stdout } = refs("backlinks", "docs/auth.md");
    assert.deepEqual(stdout.trim().split("\n").map((line) => line.split("  ")[0]), ["src/pool.go:1:25", "src/session.ts:1:19"]);
  });

  it("follows refs recursively", () => {
    const tree = refs("links", "docs/auth.md", "-r").stdout;
    assert.equal(
      tree,
      ["docs/auth.md", "└── docs/tokens.md", "    └── src/session.ts", "        └── docs/auth.md  (cycle)", ""].join("\n"),
    );
    const paths = refs("links", "docs/auth.md", "--to", "src/session.ts", "-r").stdout;
    assert.match(paths, /docs\/auth\.md -> docs\/tokens\.md -> src\/session\.ts {3}\(2 hops\)/u);
  });

  it("exports the graph", () => {
    const dot = refs("graph").stdout;
    assert.match(dot, /"src\/pool\.go" -> "docs\/auth\.md" \[color=red, style=dashed\];/u);
    const mermaid = refs("graph", "docs/tokens.md", "--format", "mermaid").stdout;
    assert.match(mermaid, /^graph LR$/mu);
    assert.doesNotMatch(mermaid, /pool\.go/u);
    const xml = refs("graph", "--format", "drawio").stdout;
    assert.match(xml, /^<mxfile host="interref">/u);
    assert.equal(xml.match(/vertex="1"/gu)?.length, 4);
    assert.equal(xml.match(/edge="1"/gu)?.length, 4);
    assert.match(xml, /dashed=1;strokeColor=#b85450;" edge="1"/u);
  });
});

describe("many paths and paths from stdin", () => {
  const piped = (input: string, ...args: string[]): { code: number | null; stdout: string } => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", input });
    return { code: result.status, stdout: result.stdout };
  };
  const sources = (stdout: string): string[] => stdout.trim().split("\n").map((line) => line.split("  ")[0] ?? "");

  it("lists the refs of many files, and exits 1 when one of them is broken", () => {
    const { code, stdout } = refs("links", "src/session.ts", "docs/tokens.md");
    assert.equal(code, 0);
    assert.deepEqual(sources(stdout), ["docs/tokens.md:3:21", "src/session.ts:1:19"]);
    assert.equal(refs("links", "src/pool.go").code, 1);
  });

  it("reads paths from stdin, one on each line or NUL-separated", () => {
    assert.deepEqual(sources(piped("docs/auth.md\ndocs/tokens.md\n", "backlinks", "-").stdout), [
      "docs/auth.md:5:10",
      "src/pool.go:1:25",
      "src/session.ts:1:19",
    ]);
    assert.deepEqual(sources(piped("src/session.ts\0docs/tokens.md\0", "links", "-").stdout), [
      "docs/tokens.md:3:21",
      "src/session.ts:1:19",
    ]);
  });

  it("finds refs to a path from stdin that does not exist, and skips it in links and check", () => {
    const { code, stdout } = piped("src/config.go\n", "backlinks", "-");
    assert.equal(code, 1);
    assert.match(stdout, /^src\/pool\.go:1:4 {2}iref:\.\/config\.go {2}error missing-file/u);
    assert.equal(piped("src/config.go\n", "links", "-").code, 0);
    assert.match(piped("src/config.go\n", "check", "-").stdout, /0 broken refs \(0 refs in 0 files\)/u);
    assert.equal(refs("backlinks", "src/config.go").code, 2);
  });

  it("prints the same line for a ref in links and in backlinks", () => {
    const line = (stdout: string): string | undefined => stdout.split("\n").find((l) => l.startsWith("src/session.ts:"));
    assert.equal(line(refs("links", "src/session.ts").stdout), line(refs("backlinks", "docs/auth.md").stdout));
  });

  it("accepts - only as the one path", () => {
    assert.equal(piped("", "links", "-", "src/session.ts").code, 2);
    assert.equal(piped("", "links", "-r", "-").code, 2);
  });
});

describe("stamps", () => {
  let repo = "";
  const run = (...args: string[]): { code: number | null; stdout: string; stderr: string } => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8" });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const read = (path: string): string => readFileSync(join(repo, path), "utf8");
  // The stamps of the sections "Tokens" and "Sessions": their lines without the blank ones.
  const tokens = createHash("sha256").update("## Tokens\nA token lasts 15 minutes.").digest("hex").slice(0, 8);
  const sessions = createHash("sha256").update("## Sessions\nA session ends after 8 hours.").digest("hex").slice(0, 8);

  before(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "refs-stamps-")));
    const files: Record<string, string> = {
      ".interref.toml": 'yaml-values = ["model/**"]\n',
      "docs/spec.md": "# Spec\n\n## Tokens\n\nA token lasts 15 minutes.\n\n## Sessions\n\nA session ends after 8 hours.\n",
      "src/model.py": "# sync:/docs/spec.md#tokens@00000000\nTOKEN_MINUTES = 15\n",
      "src/notes.ts": "// iref:/docs/spec.md#tokens\n",
      "model/limits.yaml": "tokens:\n  spec: sync:/docs/spec.md#tokens\n",
      "docs/index.md": "<!-- iref:/docs/spec.md -->\n<!-- iref:/docs/spec.md#spec -->\n<!-- iref:/docs/spec.md#sessions -->\n",
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-A"], { cwd: repo });
  });

  after(() => rmSync(repo, { recursive: true, force: true }));

  it("check fails on a stale stamp and lists every ref to the changed section, to a section around it and to its file", () => {
    const { code, stdout } = run("check");
    assert.equal(code, 1);
    assert.equal(
      stdout,
      [
        "src/model.py:1:3  error  sync:/docs/spec.md#tokens@00000000  docs/spec.md#tokens changed since this ref was stamped [stale-stamp]",
        "  refs to docs/spec.md#tokens:",
        "    docs/index.md:1:6  iref:/docs/spec.md",
        "    docs/index.md:2:6  iref:/docs/spec.md#spec",
        "    model/limits.yaml:2:9  sync:/docs/spec.md#tokens",
        "    src/model.py:1:3  sync:/docs/spec.md#tokens@00000000",
        "    src/notes.ts:1:4  iref:/docs/spec.md#tokens",
        "1 broken ref (6 refs in 6 files)",
        "",
      ].join("\n"),
    );
  });

  it("check --format json gives the stamp and the refs to the changed section", () => {
    const json = JSON.parse(run("check", "src", "--format", "json").stdout) as {
      stamp?: string;
      rule?: string;
      refs?: { source: { path: string; line: number; col: number }; raw: string }[];
    }[];
    assert.equal(json.length, 1);
    assert.equal(json[0]?.stamp, "00000000");
    assert.equal(json[0]?.rule, "stale-stamp");
    assert.deepEqual(
      json[0]?.refs?.map((ref) => `${ref.source.path}:${ref.source.line}:${ref.source.col} ${ref.raw}`),
      [
        "docs/index.md:1:6 iref:/docs/spec.md",
        "docs/index.md:2:6 iref:/docs/spec.md#spec",
        "model/limits.yaml:2:9 sync:/docs/spec.md#tokens",
        "src/model.py:1:3 sync:/docs/spec.md#tokens@00000000",
        "src/notes.ts:1:4 iref:/docs/spec.md#tokens",
      ],
    );
  });

  it("stamp writes the current stamps, and --add stamps the refs of a protocol that have none", () => {
    const { code, stdout } = run("stamp", "src", "model", "--add", "sync");
    assert.equal(code, 0);
    assert.equal(
      stdout,
      [
        `model/limits.yaml:2:9  sync:/docs/spec.md#tokens  stamped @${tokens}`,
        `src/model.py:1:3  sync:/docs/spec.md#tokens@00000000  @00000000 -> @${tokens}`,
        "2 refs stamped (3 refs in 3 files)",
        "",
      ].join("\n"),
    );
    assert.equal(read("src/model.py"), `# sync:/docs/spec.md#tokens@${tokens}\nTOKEN_MINUTES = 15\n`);
    assert.equal(read("model/limits.yaml"), `tokens:\n  spec: sync:/docs/spec.md#tokens@${tokens}\n`);
    assert.equal(read("src/notes.ts"), "// iref:/docs/spec.md#tokens\n");
    assert.equal(run("check").code, 0);
    assert.match(run("stamp", "src").stdout, /^0 refs stamped \(2 refs in 2 files\)$/mu);
  });

  it("stamp --to stamps only the refs to that heading, or to that file", () => {
    writeFileSync(join(repo, "src/sessions.py"), "# sync:/docs/spec.md#sessions@00000000\n# sync:/docs/spec.md#tokens@00000000\n");
    const heading = run("stamp", "src", "--to", "docs/spec.md#sessions");
    assert.equal(heading.code, 0);
    assert.equal(
      heading.stdout,
      [`src/sessions.py:1:3  sync:/docs/spec.md#sessions@00000000  @00000000 -> @${sessions}`, "1 ref stamped (4 refs in 3 files)", ""].join("\n"),
    );
    assert.equal(read("src/sessions.py"), `# sync:/docs/spec.md#sessions@${sessions}\n# sync:/docs/spec.md#tokens@00000000\n`);
    assert.match(run("stamp", "src", "--to", "docs/spec.md").stdout, /^1 ref stamped /mu);
    assert.equal(read("src/sessions.py"), `# sync:/docs/spec.md#sessions@${sessions}\n# sync:/docs/spec.md#tokens@${tokens}\n`);
  });

  it("stamp rejects an --add protocol that the config does not have, and a heading that the file does not have", () => {
    const { code, stderr } = run("stamp", "src", "--add", "nope");
    assert.equal(code, 2);
    assert.match(stderr, /^interref: --add nope: the protocols are iref, sync$/mu);
    const heading = run("stamp", "src", "--to", "docs/spec.md#Tokens");
    assert.equal(heading.code, 2);
    assert.match(heading.stderr, /^interref: --to docs\/spec\.md#Tokens: no heading #Tokens in docs\/spec\.md; did you mean #tokens\?$/mu);
  });
});

describe("stamp writes each file once, and only valid UTF-8", () => {
  let repo = "";
  const tokens = createHash("sha256").update("## Tokens\nA token lasts 15 minutes.").digest("hex").slice(0, 8);
  const sessions = createHash("sha256").update("## Sessions\nA session ends after 8 hours.").digest("hex").slice(0, 8);
  const latin1 = Buffer.from("# caf\u00e9 sync:/docs/spec.md#tokens\n", "latin1");

  before(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "refs-stamp-files-")));
    mkdirSync(join(repo, "docs"));
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "docs/spec.md"), "# Spec\n\n## Tokens\n\nA token lasts 15 minutes.\n\n## Sessions\n\nA session ends after 8 hours.\n");
    writeFileSync(join(repo, "src/model.py"), "# sync:/docs/spec.md#tokens\nTOKEN_MINUTES = 15  # sync:/docs/spec.md#sessions\n");
    symlinkSync("model.py", join(repo, "src/link.py"));
    mkdirSync(join(repo, "lib"));
    writeFileSync(join(repo, "lib/other.py"), "# sync:/docs/spec.md#tokens\n");
    symlinkSync("../lib/other.py", join(repo, "src/other.py"));
    writeFileSync(join(repo, "src/latin1.py"), latin1);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-A"], { cwd: repo });
  });

  after(() => rmSync(repo, { recursive: true, force: true }));

  it("skips a symlink and a file that is not valid UTF-8, and exits 1 unless the symlink's file is in the paths", () => {
    const result = spawnSync(process.execPath, [CLI, "stamp", "src", "--add", "sync"], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(
      result.stdout,
      [
        "src/latin1.py  not stamped: it is not valid UTF-8, and stamp would change its bytes",
        `src/model.py:1:3  sync:/docs/spec.md#tokens  stamped @${tokens}`,
        `src/model.py:2:23  sync:/docs/spec.md#sessions  stamped @${sessions}`,
        "src/other.py  not stamped: a symlink; stamp the file that it points to",
        "2 refs stamped, 2 files not stamped (6 refs in 4 files)",
        "",
      ].join("\n"),
    );
    assert.equal(readFileSync(join(repo, "lib/other.py"), "utf8"), "# sync:/docs/spec.md#tokens\n");
    assert.equal(
      readFileSync(join(repo, "src/model.py"), "utf8"),
      `# sync:/docs/spec.md#tokens@${tokens}\nTOKEN_MINUTES = 15  # sync:/docs/spec.md#sessions@${sessions}\n`,
    );
    assert.deepEqual(readFileSync(join(repo, "src/latin1.py")), latin1);
  });
});

describe("stamp writes a file that two hard links reach once", () => {
  let repo = "";
  const spec = createHash("sha256").update("# Spec").digest("hex").slice(0, 8);

  before(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "refs-stamp-links-")));
    mkdirSync(join(repo, "docs"));
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "docs/spec.md"), "# Spec\n");
    writeFileSync(join(repo, "src/a.py"), "# sync:/docs/spec.md\n");
    linkSync(join(repo, "src/a.py"), join(repo, "src/b.py"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-A"], { cwd: repo });
  });

  after(() => rmSync(repo, { recursive: true, force: true }));

  it("stamps the refs of the first path, and skips the second", () => {
    const result = spawnSync(process.execPath, [CLI, "stamp", "src", "--add", "sync"], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(
      result.stdout,
      [
        `src/a.py:1:3  sync:/docs/spec.md  stamped @${spec}`,
        "src/b.py  not stamped: the same file as src/a.py",
        "1 ref stamped (2 refs in 2 files)",
        "",
      ].join("\n"),
    );
    assert.equal(readFileSync(join(repo, "src/b.py"), "utf8"), `# sync:/docs/spec.md@${spec}\n`);
  });
});

describe("usage errors", () => {
  it("exit 2", () => {
    assert.equal(refs().code, 2);
    assert.equal(refs("nope").code, 2);
    assert.equal(refs("links").code, 2);
    assert.equal(refs("links", "missing.md").code, 2);
    assert.equal(refs("check", "--format", "xml").code, 2);
    assert.equal(refs("check", "--bogus").code, 2);
  });

  it("use the short name iref when the CLI runs as iref", () => {
    const bin = mkdtempSync(join(tmpdir(), "refs-bin-"));
    try {
      symlinkSync(CLI, join(bin, "iref"));
      const result = spawnSync(process.execPath, [join(bin, "iref"), "nope"], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /^iref: unknown command "nope"\nRun iref --help for usage\.$/mu);
      assert.match(refs("nope").stderr, /^interref: unknown command/u);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("interref --version and install-extension", () => {
  const run = (...args: string[]): { code: number | null; stdout: string; stderr: string } => {
    const env = { ...process.env, INTERREF_NO_UPDATE_CHECK: "1" };
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", env });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const manifest = JSON.parse(readFileSync(join(dirname(CLI), "..", "package.json"), "utf8")) as { version: string };

  it("prints the version from package.json", () => {
    for (const flag of ["--version", "-v"]) {
      const { code, stdout, stderr } = run(flag);
      assert.equal(code, 0);
      assert.equal(stdout, `${manifest.version}\n`);
      assert.equal(stderr, "");
    }
  });

  it("prints the agent guide from skills/iref/SKILL.md with the version in its frontmatter, also outside a repo", () => {
    const skill = readFileSync(join(dirname(CLI), "..", "..", "..", "skills", "iref", "SKILL.md"), "utf8");
    const result = spawnSync(process.execPath, [CLI, "--guide"], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, INTERREF_NO_UPDATE_CHECK: "1" } });
    assert.equal(result.status, 0);
    assert.match(skill, /^---\nname: iref\n/u);
    const end = skill.indexOf("\n---\n", 4);
    const metadata = `\nmetadata:\n  interref-version: "${manifest.version}"`;
    assert.equal(result.stdout, `${skill.slice(0, end)}${metadata}${skill.slice(end)}`);
  });

  it("exits 2 when the editor command does not exist", () => {
    const { code, stderr } = run("install-extension", "--editor", "no-such-editor-command");
    assert.equal(code, 2);
    assert.match(stderr, /^interref: cannot run "no-such-editor-command"\./u);
  });
});

describe("rendered files and the stamps of interref 0.5", () => {
  let repo = "";
  let config = "";
  // The trusted commands are in XDG_CONFIG_HOME, so the tests do not read or write those of the user.
  const run = (...args: string[]): { code: number | null; stdout: string; stderr: string } => {
    const env = { ...process.env, XDG_CONFIG_HOME: config };
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const read = (path: string): string => readFileSync(join(repo, path), "utf8");
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);
  // The render command: it puts the value of values.json in place of {{ minutes }}.
  const script = [
    'const { readFileSync } = require("node:fs");',
    'const { minutes } = JSON.parse(readFileSync("values.json", "utf8"));',
    "const out = {};",
    'for (const file of JSON.parse(readFileSync(0, "utf8"))) out[file] = readFileSync(file, "utf8").replaceAll("{{ minutes }}", minutes);',
    'if (minutes === "fail") { console.error("no such value"); process.exit(3); }',
    "console.log(JSON.stringify(out));",
  ].join("\n");
  const page = "# Limits\n\n## Tokens\n\nA token lasts {{ minutes }} minutes.\n\n## Sessions\n\nA session ends after 8 hours.\n";
  const plain = "# Plain\n\n## Part\n\nText.\n\n## Other\n\nMore.\n";
  // The stamps of interref 0.5: the whole file, as its text is in the repo.
  const oldPage = sha(page.replaceAll("\n\n", "\n").trimEnd());
  const oldPlain = sha(plain.replaceAll("\n\n", "\n").trimEnd());

  before(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "refs-render-")));
    config = realpathSync(mkdtempSync(join(tmpdir(), "refs-config-")));
    write(".interref.json", JSON.stringify({ render: [{ files: ["docs/pages/**"], command: [process.execPath, "render.cjs"] }] }));
    write("render.cjs", script);
    write("values.json", '{ "minutes": "15" }');
    write("docs/pages/limits.md", page);
    write("docs/plain.md", plain);
    write("src/a.py", `# sync:/docs/pages/limits.md#tokens@${oldPage}\n# sync:/docs/pages/limits.md#sessions@${oldPage}\n# sync:/docs/plain.md#part@${oldPlain}\n`);
    write("src/b.py", "# sync:/docs/pages/limits.md#tokens@00000000\n# sync:/docs/plain.md@00000000\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-A"], { cwd: repo });
  });

  after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(config, { recursive: true, force: true });
  });

  it("does not run a render command that the user did not trust, and runs it with --trust or after a yes", () => {
    // The test has no terminal, so interref cannot ask.
    const untrusted = run("check", "src/a.py");
    assert.equal(untrusted.code, 2);
    assert.equal(untrusted.stdout, "");
    assert.match(untrusted.stderr, /^interref: the config file names a command that renders files, and you did not yet trust it in this repo:\n {2}.*render\.cjs\nRun interref check in a terminal to confirm it one time, or pass --trust/u);
    assert.equal(run("check", "src/a.py", "--trust").code, 1);
    assert.equal(run("check", "docs/plain.md").code, 0);
    // With no home directory and no XDG_CONFIG_HOME, a trust file in the repo itself does not count.
    write(".config/interref/trusted.json", JSON.stringify({ [repo]: [[process.execPath, "render.cjs"]] }));
    write("interref/trusted.json", JSON.stringify({ [repo]: [[process.execPath, "render.cjs"]] }));
    const env = { ...process.env, HOME: "", USERPROFILE: "", XDG_CONFIG_HOME: "" };
    assert.equal(spawnSync(process.execPath, [CLI, "check", "src/a.py"], { cwd: repo, encoding: "utf8", env }).status, 2);
    rmSync(join(repo, ".config"), { recursive: true });
    rmSync(join(repo, "interref"), { recursive: true });
    // The answer "yes" is kept by repo and command. Another command is not trusted.
    mkdirSync(join(config, "interref"), { recursive: true });
    writeFileSync(join(config, "interref", "trusted.json"), JSON.stringify({ [repo]: [[process.execPath, "other.cjs"]] }));
    assert.equal(run("check", "src/a.py").code, 2);
    writeFileSync(join(config, "interref", "trusted.json"), JSON.stringify({ [repo]: [[process.execPath, "render.cjs"]] }));
    assert.equal(run("check", "src/a.py").code, 1);
  });

  it("check --strict reports an old stamp for a section of a plain file", () => {
    const { code, stdout } = run("check", "docs", "src/a.py", "--strict");
    assert.equal(code, 1);
    assert.match(stdout, /^src\/a\.py:3:3 {2}error {2}sync:\/docs\/plain\.md#part@\w+ {2}this stamp of interref 0\.5 covers the whole of docs\/plain\.md, not the section; run stamp --migrate \[whole-file-stamp\]/mu);
    assert.match(stdout, /^3 broken refs /mu);
    assert.equal(run("stamp", "src", "--strict").code, 2);
  });

  it("check accepts an old stamp for a section of a plain file, but not of a rendered file", () => {
    const { code, stdout } = run("check", "src/a.py");
    assert.equal(code, 1);
    assert.match(stdout, /limits\.md#tokens@.* the rendered text of docs\/pages\/limits\.md#tokens changed since this ref was stamped \[stale-stamp\]/u);
    assert.match(stdout, /^2 broken refs \(3 refs in 1 file\)$/mu);
  });

  it("stamp --migrate writes the new stamp only where the old stamp is current", () => {
    const { code, stdout } = run("stamp", "src", "--migrate");
    assert.equal(code, 1);
    const tokens = sha("## Tokens\nA token lasts 15 minutes.");
    const sessions = sha("## Sessions\nA session ends after 8 hours.");
    const part = sha("## Part\nText.");
    assert.equal(read("src/a.py"), `# sync:/docs/pages/limits.md#tokens@${tokens}\n# sync:/docs/pages/limits.md#sessions@${sessions}\n# sync:/docs/plain.md#part@${part}\n`);
    assert.equal(read("src/b.py"), "# sync:/docs/pages/limits.md#tokens@00000000\n# sync:/docs/plain.md@00000000\n");
    assert.match(stdout, /^src\/b\.py:1:3 {2}sync:\/docs\/pages\/limits\.md#tokens@00000000 {2}not migrated: docs\/pages\/limits\.md changed since this ref was stamped$/mu);
    assert.match(stdout, /^3 refs stamped, 2 refs not migrated \(5 refs in 2 files\)$/mu);
    assert.equal(run("check", "src/a.py", "--strict").code, 0);
    assert.equal(run("stamp", "src", "--migrate", "--add", "sync").code, 2);
  });

  it("check fails for the section whose rendered text changed, when the file in the repo did not", () => {
    write("values.json", '{ "minutes": "30" }');
    const { code, stdout } = run("check", "src/a.py");
    assert.equal(code, 1);
    assert.match(stdout, /^src\/a\.py:1:3 .*#tokens@.*\[stale-stamp\]$/mu);
    assert.match(stdout, /^1 broken ref \(3 refs in 1 file\)$/mu);
    assert.match(run("stamp", "src/a.py").stdout, /^1 ref stamped /mu);
    assert.equal(run("check", "src/a.py").code, 0);
  });

  it("fails with exit code 2 when the render command fails", () => {
    write("values.json", '{ "minutes": "fail" }');
    const { code, stderr, stdout } = run("check", "src/a.py");
    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.match(stderr, /^interref: render command .*render\.cjs failed with exit code 3:\nno such value$/mu);
    // A check that needs no rendered file does not run the command.
    write("src/c.py", "# iref:/docs/plain.md#part\n");
    assert.equal(run("check", "src/c.py").code, 0);
    // A stale stamp lists the refs of the whole repo to its section. That needs no rendered file
    // either, also when other files have refs to rendered files.
    write("tools/d.py", "# sync:/docs/plain.md#part@00000000\n");
    const stale = run("check", "tools/d.py");
    assert.equal(stale.code, 1);
    assert.equal(stale.stderr, "");
    assert.match(stale.stdout, /^tools\/d\.py:1:3 .*\[stale-stamp\]\n {2}refs to docs\/plain\.md#part:\n {4}src\/a\.py:3:3 .*\n {4}src\/b\.py:2:3 .*\n {4}src\/c\.py:1:3 .*\n {4}tools\/d\.py:1:3 .*\n1 broken ref \(1 refs in 1 file\)$/mu);
  });
});

describe("stamp with the rule whole-file-stamp set to error, and --to with a # in a file name", () => {
  let repo = "";
  const run = (...args: string[]): { code: number | null; stdout: string; stderr: string } => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8" });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const read = (path: string): string => readFileSync(join(repo, path), "utf8");
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);
  const plain = "# Plain\n\n## Part\n\nText.\n\n> ## Note\n> Quoted.\n\n## Other\n\nMore.\n";
  // The stamp of interref 0.5: the whole file.
  const old = sha(plain.replaceAll("\n\n", "\n").trimEnd());
  const part = sha("## Part\nText.\n> ## Note\n> Quoted.");

  before(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "refs-strict-")));
    write("interref.toml", '[rules]\nwhole-file-stamp = "error"\n');
    write("docs/plain.md", plain);
    write("docs/C#.md", "# C sharp\n\n## Types\n\nText.\n");
    // A file whose name is the start of that name: `docs/C#.md` is still the file, not a heading of this one.
    write("docs/C", "text\n");
    write("src/a.py", `# sync:/docs/plain.md#part@${old}\n`);
    write("src/b.py", "# sync:/docs/C%23.md@00000000\n# sync:/docs/C%23.md#types@00000000\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-A"], { cwd: repo });
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it("stamp --migrate writes the new stamp that the whole-file-stamp error asks for", () => {
    const check = run("check", "src/a.py");
    assert.equal(check.code, 1);
    assert.match(check.stdout, /run stamp --migrate \[whole-file-stamp\]/u);
    const { code, stdout } = run("stamp", "src/a.py", "--migrate");
    assert.equal(code, 0);
    assert.match(stdout, /^1 ref stamped \(1 ref in 1 file\)$/mu);
    assert.equal(read("src/a.py"), `# sync:/docs/plain.md#part@${part}\n`);
    assert.equal(run("check", "src/a.py").code, 0);
  });

  it("stamp without --migrate writes it too", () => {
    write("src/a.py", `# sync:/docs/plain.md#part@${old}\n`);
    assert.match(run("stamp", "src/a.py").stdout, /^1 ref stamped /mu);
    assert.equal(read("src/a.py"), `# sync:/docs/plain.md#part@${part}\n`);
  });

  it("stamp --to takes a file with a # in its name, and a heading of it", () => {
    const types = sha("## Types\nText.");
    const heading = run("stamp", "src/b.py", "--to", "docs/C#.md#types");
    assert.equal(heading.code, 0);
    assert.equal(read("src/b.py"), `# sync:/docs/C%23.md@00000000\n# sync:/docs/C%23.md#types@${types}\n`);
    const file = run("stamp", "src/b.py", "--to", "docs/C#.md");
    assert.equal(file.code, 0);
    assert.equal(read("src/b.py"), `# sync:/docs/C%23.md@${sha("# C sharp\n## Types\nText.")}\n# sync:/docs/C%23.md#types@${types}\n`);
    const missing = run("stamp", "src/b.py", "--to", "docs/D#.md");
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /^interref: docs\/D#\.md is not a file or directory known to git$/mu);
  });

  it("check and stamp --to refuse a heading in a block quote", () => {
    write("src/c.py", "# sync:/docs/plain.md#note@00000000\n");
    const check = run("check", "src/c.py");
    assert.equal(check.code, 1);
    assert.match(check.stdout, /the heading #note of docs\/plain\.md is in a block quote or a list item, .* \[missing-anchor\] {2}\(fix: sync:\/docs\/plain\.md#part@00000000\)$/mu);
    const stamp = run("stamp", "src/c.py");
    assert.equal(stamp.code, 1);
    assert.equal(read("src/c.py"), "# sync:/docs/plain.md#note@00000000\n");
    const to = run("stamp", "src", "--to", "docs/plain.md#note");
    assert.equal(to.code, 2);
    assert.match(to.stderr, /^interref: --to docs\/plain\.md#note: the heading #note of docs\/plain\.md is in a block quote or a list item/mu);
  });
});
