import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { checkText, scanRepo } from "../src/check.js";
import { RefGraph } from "../src/graph.js";
import { Repo } from "../src/repo.js";
import { makeRepo } from "./fixture.js";

describe("checkText", () => {
  let fixture: ReturnType<typeof makeRepo>;
  let repo: Repo;

  before(async () => {
    fixture = makeRepo(
      {
        ".gitignore": "build/\n",
        "docs/auth.md": "# Auth\n\n## Token lifetime\n\nText.\n",
        "docs/tokens.md": "<!-- Implemented in iref:../src/auth/session.ts -->\n",
        "src/auth/session.ts": "// Token TTL must match iref:/docs/auth.md#token-lifetime\n",
        "src/db/config.go": "package db\n",
        "src/db/pool.go": "// iref:./config.go\n",
        "src/Readme.md": "# Readme\n",
        "assets/logo.png": "\u0089PNG\r\n\u001a\n\u0000\u0000",
        "lib/a@3f9a1c2e": "text\n",
      },
      { "notes/draft.md": "# Draft\n", "build/out.txt": "x\n", "build/v@1a2b3c4d": "x\n" },
    );
    repo = await Repo.open(fixture.root);
  });
  after(() => fixture.dispose());

  // Only refs in comments count, so each test text goes in a comment of the source's language.
  const check = (source: string, text: string) =>
    checkText(repo, source, source.endsWith(".md") ? `<!-- ${text} -->` : `// ${text}`);
  const only = (source: string, text: string) => {
    const [record] = check(source, text);
    assert.ok(record);
    return record;
  };

  it("accepts files, directories and headings", () => {
    const record = only("src/auth/session.ts", "x iref:/docs/auth.md#token-lifetime");
    assert.equal(record.status, "ok");
    assert.deepEqual(record.target, {
      path: "docs/auth.md",
      kind: "file",
      fragment: { kind: "heading", slug: "token-lifetime" },
      line: 3,
    });
    assert.deepEqual(record.source, { path: "src/auth/session.ts", line: 1, col: 6 });
    assert.equal(only("docs/auth.md", "iref:../src/").target?.kind, "directory");
    assert.equal(only("docs/auth.md", "iref:/").target?.path, "");
    assert.equal(only("docs/auth.md", "iref:#auth").status, "ok");
  });

  it("reports missing files with suggestions in the same style", () => {
    const record = only("src/db/pool.go", "iref:./confg.go");
    assert.equal(record.rule, "missing-file");
    assert.deepEqual(record.suggestions, ["iref:./config.go"]);
    assert.deepEqual(only("docs/a.md", "iref:/lib/session.ts").suggestions, ["iref:/src/auth/session.ts"]);
  });

  it("reports bare paths, case mismatches and the reserved authority", () => {
    const bare = only("src/db/pool.go", "iref:config.go#x");
    assert.equal(bare.rule, "bare-path");
    assert.deepEqual(bare.suggestions, ["iref:./config.go#x"]);
    const cased = only("docs/a.md", "iref:/src/readme.md");
    assert.equal(cased.rule, "case-mismatch");
    assert.deepEqual(cased.suggestions, ["iref:/src/Readme.md"]);
    assert.equal(only("docs/a.md", "iref://other/a.md").rule, "reserved-authority");
    assert.equal(only("docs/a.md", "iref:../../x").rule, "escapes-root");
  });

  it("keeps the protocol of the ref in messages and suggestions", () => {
    const bare = only("src/db/pool.go", "sync:config.go");
    assert.deepEqual(bare.suggestions, ["sync:./config.go"]);
    assert.match(bare.message ?? "", /did you mean sync:\.\/config\.go\?/u);
    assert.deepEqual(only("src/db/pool.go", "iref:./confg.go").suggestions, ["iref:./config.go"]);
    assert.match(only("docs/a.md", "iref://other/a.md").message ?? "", /^iref:\/\/<repo>\//u);
  });

  it("checks heading fragments", () => {
    const missing = only("docs/tokens.md", "iref:./auth.md#token-lifetimes");
    assert.equal(missing.rule, "missing-anchor");
    assert.deepEqual(missing.suggestions, ["iref:./auth.md#token-lifetime"]);
    assert.equal(missing.target?.path, "docs/auth.md");
    assert.deepEqual(only("docs/tokens.md", "iref:./auth.md#tok").suggestions, ["iref:./auth.md#token-lifetime"]);
    assert.equal(only("docs/a.md", "iref:/src/db/pool.go#x").rule, "missing-anchor");
    assert.equal(only("docs/a.md", "iref:/src/#x").rule, "missing-anchor");
    const self = only("src/db/pool.go", "iref:#x");
    assert.equal(self.rule, "missing-anchor");
    assert.deepEqual(self.suggestions, []);
  });

  it("rejects line and anchor fragments for now", () => {
    const line = only("docs/a.md", "iref:/src/db/pool.go#L3");
    assert.equal(line.rule, "unsupported-fragment");
    assert.deepEqual(line.suggestions, ["iref:/src/db/pool.go"]);
    assert.equal(only("docs/a.md", "iref:/src/db/pool.go#^name").rule, "unsupported-fragment");
    assert.deepEqual(only("docs/a.md", "iref:#L3").suggestions, []);
  });

  it("warns about untracked and ignored targets", () => {
    const untracked = only("docs/a.md", "iref:/notes/draft.md#draft");
    assert.equal(untracked.status, "warn");
    assert.equal(untracked.rule, "target-ignored");
    assert.equal(only("docs/a.md", "iref:/build/out.txt").rule, "target-ignored");
    assert.equal(only("docs/a.md", "iref:/build/").status, "warn");
  });

  it("requires a directory after a trailing slash", () => {
    assert.equal(only("docs/a.md", "iref:/docs/auth.md/").rule, "missing-file");
  });

  it("checks stamps, and keeps the stamp in a fix", () => {
    const lifetime = createHash("sha256").update("## Token lifetime\nText.").digest("hex").slice(0, 8);
    assert.equal(only("src/auth/session.ts", `iref:/docs/auth.md#token-lifetime@${lifetime}`).status, "ok");
    // A stamp of interref 0.5 covers the whole file. It is good while the file is the same.
    const whole = createHash("sha256").update("# Auth\n## Token lifetime\nText.").digest("hex").slice(0, 8);
    assert.equal(only("src/auth/session.ts", `iref:/docs/auth.md#token-lifetime@${whole}`).status, "ok");
    assert.equal(only("src/auth/session.ts", `iref:/docs/auth.md@${whole}`).status, "ok");
    // A strict check reports it, with the stamp of the section as the fix.
    const strict = (text: string) => checkText(repo, "src/auth/session.ts", `// ${text}`, { strict: true })[0];
    const old = strict(`iref:/docs/auth.md#token-lifetime@${whole}`);
    assert.equal(old?.rule, "whole-file-stamp");
    assert.equal(old?.status, "error");
    assert.deepEqual(old?.suggestions, [`iref:/docs/auth.md#token-lifetime@${lifetime}`]);
    assert.equal(strict(`iref:/docs/auth.md#token-lifetime@${lifetime}`)?.status, "ok");
    assert.equal(strict(`iref:/docs/auth.md@${whole}`)?.status, "ok");
    const stale = only("src/auth/session.ts", "iref:/docs/auth.md#token-lifetime@00000000");
    assert.equal(stale.rule, "stale-stamp");
    assert.equal(stale.stamp, "00000000");
    // A fix keeps the stamp, so that the next check compares it with the new target.
    assert.deepEqual(only("docs/tokens.md", "iref:./auth.md#token-lifetimes@00000000").suggestions, [
      "iref:./auth.md#token-lifetime@00000000",
    ]);
    assert.deepEqual(only("src/db/pool.go", "iref:./confg.go@00000000").suggestions, ["iref:./config.go@00000000"]);
    assert.deepEqual(only("src/db/pool.go", "sync:config.go@00000000").suggestions, ["sync:./config.go@00000000"]);
    assert.deepEqual(only("docs/a.md", "iref:/src/readme.md@00000000").suggestions, ["iref:/src/Readme.md@00000000"]);
  });

  it("reports a stamp on a directory or a binary file, with the ref without it as the fix", () => {
    const directory = only("docs/a.md", "iref:/src/db/@00000000");
    assert.equal(directory.rule, "invalid-stamp");
    assert.deepEqual(directory.suggestions, ["iref:/src/db/"]);
    const binary = only("docs/a.md", "iref:/assets/logo.png@00000000");
    assert.equal(binary.rule, "invalid-stamp");
    assert.equal(binary.message, "a file that is binary or cannot be read has no stamp");
    assert.deepEqual(binary.suggestions, ["iref:/assets/logo.png"]);
  });

  it("reads a path that ends in @ and 8 hex digits as a path when the repo has it, and a ref with nothing before @ as before", () => {
    const literal = only("docs/a.md", "iref:/lib/a@3f9a1c2e");
    assert.equal(literal.status, "ok");
    assert.equal(literal.stamp, undefined);
    assert.equal(literal.target?.path, "lib/a@3f9a1c2e");
    assert.equal(only("docs/a.md", "iref:/lib/b@3f9a1c2e").rule, "missing-file");
    const ignored = only("docs/a.md", "iref:/build/v@1a2b3c4d");
    assert.equal(ignored.rule, "target-ignored");
    assert.equal(ignored.stamp, undefined);
    assert.equal(only("docs/a.md", "iref:@3f9a1c2e").rule, "bare-path");
  });

  it("finds refs only in comments", () => {
    const text = [
      "// see iref:/docs/auth.md",
      'const example = "iref:/no/such/file";',
      "/* and iref:./config.go */ const next = `iref:/no/such/file`;",
    ].join("\n");
    assert.deepEqual(
      checkText(repo, "src/db/pool.go", text).map((record) => [record.raw, record.source.line, record.status]),
      [
        ["iref:/docs/auth.md", 1, "ok"],
        ["iref:./config.go", 3, "ok"],
      ],
    );
    assert.deepEqual(checkText(repo, "docs/a.md", "Text iref:/no/such/file and `<!-- iref:/no/such/file -->`"), []);
    assert.deepEqual(checkText(repo, "notes.txt", "iref:/no/such/file"), []);
  });
});

describe("refs in YAML values", () => {
  let fixture: ReturnType<typeof makeRepo>;

  before(() => {
    const yaml = [
      "# iref:/docs/spec.md",
      "tokens:",
      "  spec: sync:/docs/spec.md#tokens",
      '  quoted: "sync:/docs/spec.md#sessions"',
      "  list: [sync:/docs/spec.md, 'iref:/docs/spec.md#tokens']",
      "  items:",
      "    - sync:/docs/spec.md#sessions  # a comment",
      "  text: see sync:/no/such/file",
      '  partial: "sync:/no/such/file and more"',
      "  block: |",
      "    sync:/no/such/file",
      "",
    ].join("\n");
    fixture = makeRepo({
      ".interref.toml": 'yaml-values = ["model/**"]\n',
      "docs/spec.md": "# Spec\n\n## Tokens\n\n## Sessions\n",
      "model/limits.yaml": yaml,
      "other.yaml": yaml,
    });
  });
  after(() => fixture.dispose());

  it("count when the value is one ref, in the YAML files that the config names", async () => {
    const repo = await Repo.open(fixture.root);
    const refs = (path: string): string[] =>
      scanRepo(repo, (candidate) => candidate === path).records.map((record) => `${record.source.line} ${record.raw} ${record.status}`);
    assert.deepEqual(refs("model/limits.yaml"), [
      "1 iref:/docs/spec.md ok",
      "3 sync:/docs/spec.md#tokens ok",
      "4 sync:/docs/spec.md#sessions ok",
      "5 sync:/docs/spec.md ok",
      "5 iref:/docs/spec.md#tokens ok",
      "7 sync:/docs/spec.md#sessions ok",
    ]);
    assert.deepEqual(refs("other.yaml"), ["1 iref:/docs/spec.md ok"]);
  });
});

describe("a file moved without git", () => {
  let fixture: ReturnType<typeof makeRepo>;

  before(() => {
    fixture = makeRepo({ "docs/spec.md": "# Spec\n\n## Limits\n", "src/a.py": "# sync:/docs/spec.md#limits\n" });
    mkdirSync(join(fixture.root, "docs", "v2"));
    renameSync(join(fixture.root, "docs", "spec.md"), join(fixture.root, "docs", "v2", "spec.md"));
  });
  after(() => fixture.dispose());

  it("is missing at the old path and suggested at the new path", async () => {
    const [record] = scanRepo(await Repo.open(fixture.root)).records;
    assert.equal(record?.rule, "missing-file");
    assert.deepEqual(record.suggestions, ["sync:/docs/v2/spec.md#limits"]);
    assert.equal(record.targetPath, "docs/spec.md");
  });
});

describe("scanRepo and RefGraph", () => {
  let fixture: ReturnType<typeof makeRepo>;
  let repo: Repo;

  before(async () => {
    fixture = makeRepo({
      "a.md": "<!-- iref:./b.md iref:./c.md -->\n",
      "b.md": "<!-- iref:./c.md iref:./a.md -->\n",
      "c.md": "# C\n",
      "image.bin": "\0binary iref:./a.md",
    });
    repo = await Repo.open(fixture.root);
  });
  after(() => fixture.dispose());

  it("scans text files only", () => {
    const scan = scanRepo(repo);
    assert.equal(scan.filesScanned, 3);
    assert.equal(scan.records.length, 4);
  });

  it("answers outgoing, incoming and path queries", () => {
    const graph = new RefGraph(scanRepo(repo).records);
    assert.deepEqual(graph.neighbours("a.md"), ["b.md", "c.md"]);
    assert.deepEqual(graph.neighbours("c.md", true), ["a.md", "b.md"]);
    assert.deepEqual(graph.pathsBetween("a.md", "c.md", 5), [
      ["a.md", "c.md"],
      ["a.md", "b.md", "c.md"],
    ]);
    assert.deepEqual(graph.pathsBetween("a.md", "c.md", 1), [["a.md", "c.md"]]);
  });
});

describe("a heading in a block quote or a list item", () => {
  let fixture: ReturnType<typeof makeRepo>;
  let repo: Repo;

  before(async () => {
    fixture = makeRepo({
      "docs/spec.md": "# Spec\n\n## B\n\nText.\n\n> # Quoted\n> q\n\n- ## Quoted\n\n## C\n\nMore.\n\n## Quoted\n",
      "docs/top.md": "> # Only\n",
      "docs/emoji.md": "# Parent\n\n## \u{1f600}\n\n> # Note\n",
      "src/a.ts": "x\n",
    });
    repo = await Repo.open(fixture.root);
  });
  after(() => fixture.dispose());

  const only = (text: string) => {
    const [record] = checkText(repo, "src/a.ts", `// ${text}`);
    assert.ok(record);
    return record;
  };

  it("is not a target of a ref, and the fix names the section around it", () => {
    for (const slug of ["quoted", "quoted-1"]) {
      const nested = only(`sync:/docs/spec.md#${slug}@00000000`);
      assert.equal(nested.status, "error");
      assert.equal(nested.rule, "missing-anchor");
      assert.match(nested.message ?? "", new RegExp(`^the heading #${slug} of docs/spec\\.md is in a block quote or a list item`, "u"));
      assert.deepEqual(nested.suggestions, ["sync:/docs/spec.md#b@00000000"]);
      assert.equal(repo.stamp("docs/spec.md", slug), undefined);
      assert.equal(repo.section("docs/spec.md", slug), undefined);
    }
    // No section is around it: the fix is the file.
    assert.deepEqual(only("iref:/docs/top.md#only").suggestions, ["iref:/docs/top.md"]);
    // The heading around it has an empty slug, so a ref cannot name it either.
    assert.deepEqual(only("iref:/docs/emoji.md#note").suggestions, ["iref:/docs/emoji.md"]);
    assert.deepEqual(checkText(repo, "docs/emoji.md", "<!-- iref:#note -->")[0]?.suggestions, []);
    // Such a heading is not a suggestion for a heading that the file does not have.
    const missing = checkText(repo, "docs/emoji.md", "<!-- iref:#x -->")[0];
    assert.equal(missing?.message, "no heading #x in docs/emoji.md");
    assert.deepEqual(missing?.suggestions, []);
  });

  it("takes its slug as on GitHub, and is not a suggestion for another slug", () => {
    assert.equal(only("iref:/docs/spec.md#quoted-2").status, "ok");
    assert.deepEqual(only("iref:/docs/spec.md#quote").suggestions, ["iref:/docs/spec.md#quoted-2"]);
    // The section of B has the quote and the list, and ends at C.
    assert.deepEqual(repo.section("docs/spec.md", "b"), { first: 2, last: 11 });
  });
});
