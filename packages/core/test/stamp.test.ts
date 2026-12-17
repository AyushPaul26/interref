import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { extractHeadings } from "../src/markdown.js";
import { RenderError, renderWithCommand, Repo, type Renderer } from "../src/repo.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { checkText } from "../src/check.js";
import { stampLines, stampOf } from "../src/stamp.js";
import { DEFAULT_PROTOCOLS } from "../src/syntax.js";
import { makeRepo } from "./fixture.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);

describe("stamps", () => {
  const stamp = (text: string, slug?: string, path = "docs/spec.md"): string | undefined =>
    stampOf(stampLines(path, text), extractHeadings(text), slug);
  const spec = "# Spec\n\n## Tokens\n\nA token lasts 15 minutes.\n\n### Renewal\n\nA renewal takes 2 seconds.\n\n## Sessions\n\nA session ends after 8 hours.\n";

  it("hashes a section with its subsections, without line ends, trailing spaces, blank lines and comments with a ref", () => {
    const expected = sha("## Tokens\nA token lasts 15 minutes.\n### Renewal\nA renewal takes 2 seconds.");
    assert.equal(stamp(spec, "tokens"), expected);
    const edited = spec
      .replace("A token lasts 15 minutes.", "A token lasts 15 minutes.  <!-- sync:/src/model.py -->\n\n<!--\niref:/src/b.py\n-->")
      .replace("A renewal takes", "A renewal <!-- iref:/src/c.py@3f9a1c2e --> takes")
      .replaceAll("\n", "\r\n");
    assert.equal(stamp(`\uFEFF${edited}`, "tokens"), expected);
    assert.equal(stamp(spec.replaceAll("\n", "\r")), stamp(spec));
    const changed = spec.replace("2 seconds", "3 seconds");
    assert.notEqual(stamp(changed, "tokens"), expected);
    assert.notEqual(stamp(changed), stamp(spec));
    assert.equal(stamp(changed, "sessions"), stamp(spec, "sessions"));
    assert.equal(stamp(spec, "nothing"), undefined);
  });

  it("counts the comments that hold no ref, doc comments and docstrings too", () => {
    assert.notEqual(stamp(spec.replace("A token lasts 15 minutes.", "A token lasts 15 minutes. <!-- note -->"), "tokens"), stamp(spec, "tokens"));
    const model = '"""A token lasts 15 minutes."""\nTOKEN_MINUTES = 15  # sync:/docs/spec.md#tokens@3f9a1c2e\n';
    assert.equal(stamp(model, undefined, "src/model.py"), sha('"""A token lasts 15 minutes."""\nTOKEN_MINUTES = 15'));
    assert.notEqual(stamp(model.replace("15 minutes", "30 minutes"), undefined, "src/model.py"), stamp(model, undefined, "src/model.py"));
  });

  it("counts the other text of a comment that holds a ref, but not the ref and the spaces next to it", () => {
    const model = (docstring: string): string | undefined => stamp(`${docstring}\nTOKEN_MINUTES = 15\n`, undefined, "src/model.py");
    const plain = model('"""Tokens last 15 minutes."""');
    assert.equal(model('"""Tokens last 15 minutes. sync:/docs/spec.md#tokens@3f9a1c2e"""'), plain);
    assert.notEqual(model('"""Tokens last 30 minutes. sync:/docs/spec.md#tokens@3f9a1c2e"""'), plain);
    const note = spec.replace("A token lasts 15 minutes.", "A token lasts 15 minutes. <!-- TTL is configurable -->");
    assert.equal(stamp(note.replace("configurable -->", "configurable sync:/src/x.py -->"), "tokens"), stamp(note, "tokens"));
    assert.equal(stamp(note.replace("TTL is", "TTL iref:/src/x.py is"), "tokens"), stamp(note, "tokens"));
    assert.notEqual(stamp(note.replace("configurable", "fixed"), "tokens"), stamp(note, "tokens"));
  });

  it("ends the section of a setext heading at the text of the next heading of its level", () => {
    const setext = "Spec\n====\n\nTokens\n------\n\nA token lasts 15 minutes.\n\nSessions\n--------\n\nA session ends after 8 hours.\n";
    assert.equal(stamp(setext, "tokens"), sha("Tokens\n------\nA token lasts 15 minutes."));
    assert.equal(stamp(setext.replace("Sessions", "Logins"), "tokens"), sha("Tokens\n------\nA token lasts 15 minutes."));
    assert.equal(stamp(setext, "spec"), stamp(setext));
  });

  it("starts the section of a setext heading after a link definition before it", () => {
    const text = "[x]: /url\nFoo\n===\nSection content.\n";
    assert.equal(stamp(text, "foo"), sha("Foo\n===\nSection content."));
    assert.equal(stamp(text.replace("/url", "/new-url"), "foo"), stamp(text, "foo"));
  });

  it("does not end a section at a heading in a block quote or a list item, or at a # line in code", () => {
    const text = "## Tokens\n\n> ## Note\n> Quoted.\n\n- # Item\n\n```sh\n# comment\n```\n\nLast line.\n\n## Sessions\n";
    assert.equal(stamp(text, "tokens"), sha("## Tokens\n> ## Note\n> Quoted.\n- # Item\n```sh\n# comment\n```\nLast line."));
    // Such a heading has no section of its own, so it has no stamp.
    assert.equal(stamp(text, "note"), undefined);
    assert.equal(stamp(text, "item"), undefined);
  });

  it("gives a section its heading line at least, when only a lone carriage return ends the lines", () => {
    const text = "# A\rone\r# B\rtwo";
    assert.equal(stamp(text, "a"), sha("# A\none\n# B\ntwo"));
    assert.notEqual(stamp(text.replace("one", "changed"), "a"), stamp(text, "a"));
  });

  it("does not count a line of a doc comment that holds only a ref and the comment's leader", () => {
    const code = (comment: string): string | undefined => stamp(`${comment}\nexport const TTL = 15;\n`, undefined, "src/model.ts");
    const plain = code("/**\n * Token lifetime.\n */");
    assert.equal(code("/**\n * Token lifetime.\n * sync:/docs/spec.md@3f9a1c2e\n */"), plain);
    assert.equal(code("/**\n * Token lifetime.\n * - sync:/docs/spec.md iref:/docs/a.md\n */"), plain);
    assert.equal(stamp("/* Token lifetime.\n * iref:/a.md\n */\nx;\n", undefined, "src/a.c"), stamp("/* Token lifetime.\n */\nx;\n", undefined, "src/a.c"));
    // A ref on a line that holds only the leader, and a line with the leader alone, do not count.
    const separated = "/**\n * Token lifetime.\n *\n * Details.\n */";
    assert.equal(code(separated.replace(" *\n", " * sync:/docs/spec.md\n")), code(separated));
    assert.equal(code(separated), code("/**\n * Token lifetime.\n * Details.\n */"));
    assert.equal(code(separated.replaceAll("\n", "\r")), code(separated));
    // The words on the line of a ref still count.
    assert.notEqual(code("/**\n * Token lifetime.\n * See sync:/docs/spec.md\n */"), plain);
  });

  it("does not count a comment that holds only refs and markers that have letters", () => {
    const same = (path: string, code: string, comment: string): void => {
      assert.equal(stamp(`${code}${comment}\n`, path), stamp(code, path), `${path}: ${comment}`);
    };
    same("run.bat", "@echo off\nset TTL=15\n", "REM iref:/a.py");
    same("run.bat", "@echo off\nset TTL=15\n", "@rem iref:/a.py");
    same("model.vb", "Dim ttl = 15\n", "Rem iref:/a.py");
    same("model.rb", "TTL = 15\n", "=begin\niref:/a.py\n=end");
    same("model.pl", "my $ttl = 15;\n", "=pod\n\niref:/a.py\n\n=cut");
    same("model.pl", "my $ttl = 15;\n", "=begin comment\n\niref:/a.py\n\n=end comment\n\n=cut");
    same("model.pl", "my $ttl = 15;\n", "=for comment iref:/a.py\n\n=cut");
    same("model.py", "TTL = 15\n", 'r"""iref:/a.py"""');
    // A marker word that is not at the start or the end of the comment still counts.
    assert.notEqual(stamp("x = 1\n# rem iref:/a.py\n", undefined, "model.py"), stamp("x = 1\n", undefined, "model.py"));
    assert.notEqual(stamp("TTL = 15\n=head1 NAME\niref:/a.py\n=cut\n", undefined, "model.pl"), stamp("TTL = 15\n", undefined, "model.pl"));
  });

  it("finds the comments after it removes a byte order mark", () => {
    const model = '"""sync:/docs/spec.md"""\nx = 1\n';
    assert.equal(stamp(`\uFEFF${model}`, undefined, "src/model.py"), stamp(model, undefined, "src/model.py"));
    assert.equal(stamp(model, undefined, "src/model.py"), sha("x = 1"));
  });

  it("finds the same comments as check when a string holds a lone line end", () => {
    // check finds this ref, so stamp writes a stamp into it: the stamp of the file must not change.
    const code = 'char *s = "a\r"; // sync:/docs/spec.md\nint y;\n';
    assert.equal(stamp(code.replace("spec.md", "spec.md@3f9a1c2e"), undefined, "src/a.c"), stamp(code, undefined, "src/a.c"));
  });

  it("leaves out the stamps of the refs in the values of a YAML file, but not the refs", () => {
    const yaml = (ref: string): string[] => stampLines("model/limits.yaml", `tokens:\n  spec: ${ref}\n`, DEFAULT_PROTOCOLS, true);
    assert.deepEqual(yaml("sync:/docs/spec.md#tokens@3f9a1c2e"), yaml("sync:/docs/spec.md#tokens"));
    assert.notDeepEqual(yaml("sync:/docs/spec.md#sessions"), yaml("sync:/docs/spec.md#tokens"));
  });
});

describe("Repo.stamp", () => {
  let fixture: ReturnType<typeof makeRepo>;

  before(() => {
    fixture = makeRepo({
      ".interref.toml": 'yaml-values = ["model/**"]\n',
      "docs/spec.md": "# Spec\n\n## Tokens\n\nA token lasts 15 minutes.\n",
      "src/model.py": "TOKEN_MINUTES = 15\n",
      "lib/a@3f9a1c2e": "text\n",
      "model/a1.yaml": "path: iref:/lib/a@3f9a1c2e\n",
      "model/a2.yaml": "path: iref:/lib/a@00000000\n",
      "model/b1.yaml": "path: iref:/lib/b@3f9a1c2e\n",
      "model/b2.yaml": "path: iref:/lib/b@00000000\n",
    });
    symlinkSync("spec.md", join(fixture.root, "docs/current.md"));
  });
  after(() => fixture.dispose());

  it("counts the end of a path such as /lib/a@3f9a1c2e in a YAML value, but not a stamp", async () => {
    const repo = await Repo.open(fixture.root);
    assert.notEqual(repo.stamp("model/a1.yaml"), repo.stamp("model/a2.yaml"));
    assert.equal(repo.stamp("model/b1.yaml"), repo.stamp("model/b2.yaml"));
  });

  it("forgets the stamps and headings of a symlink when the file that it points to changes", async () => {
    const repo = await Repo.open(fixture.root);
    assert.equal(repo.stamp("docs/current.md", "tokens"), repo.stamp("docs/spec.md", "tokens"));
    assert.equal(repo.invalidate("docs/spec.md"), true);
    assert.equal(repo.invalidate("docs/spec.md"), false);
    assert.equal(repo.headings("docs/current.md").length, 2);
    assert.equal(repo.invalidate("docs/spec.md"), true);
  });

  it("caches the stamps of a file, and invalidate tells whether it forgot any", async () => {
    const repo = await Repo.open(fixture.root);
    assert.equal(repo.invalidate("docs/spec.md"), false);
    assert.equal(repo.stamp("docs/spec.md", "tokens"), sha("## Tokens\nA token lasts 15 minutes."));
    assert.equal(repo.invalidate("src/model.py"), false);
    assert.equal(repo.invalidate("docs/spec.md"), true);
    assert.equal(repo.invalidate("docs/spec.md"), false);
    assert.equal(repo.stamp("src/model.py"), sha("TOKEN_MINUTES = 15"));
    assert.equal(repo.invalidate(), true);
    assert.equal(repo.invalidate(), false);
  });
});

describe("stamps of rendered files", () => {
  let fixture: ReturnType<typeof makeRepo>;
  const page = "# Limits\n\n## Tokens\n\nA token lasts {{ minutes }} minutes.\n\n{{ table() }}\n\n## Sessions\n\nNo value here.\n";
  const render = (minutes: number): Renderer => (_root, _rule, files) =>
    new Map(files.map((file) => [file, page.replace("{{ minutes }}", String(minutes)).replace("{{ table() }}", "### Table\n\n| a |\n|---|")]));
  const open = (renderer: Renderer | null): Repo =>
    new Repo(fixture.root, ["docs/limits.md", "docs/plain.md", "src/a.ts"], [], undefined, {
      ...DEFAULT_CONFIG,
      render: [{ files: ["docs/limits.md"], command: ["render"] }],
    }, renderer);

  before(() => {
    fixture = makeRepo({ "docs/limits.md": page, "docs/plain.md": "# Plain\n\n## Part\n\nText.\n", "src/a.ts": "x\n" });
  });
  after(() => fixture.dispose());

  it("covers the rendered text, so a value that changes makes the stamp of its section stale", () => {
    const [at15, at30] = [open(render(15)), open(render(30))];
    assert.equal(at15.stamp("docs/limits.md", "tokens"), sha("## Tokens\nA token lasts 15 minutes.\n### Table\n| a |\n|---|"));
    assert.notEqual(at30.stamp("docs/limits.md", "tokens"), at15.stamp("docs/limits.md", "tokens"));
    assert.equal(at30.stamp("docs/limits.md", "sessions"), at15.stamp("docs/limits.md", "sessions"));
    assert.notEqual(at30.stamp("docs/limits.md"), at15.stamp("docs/limits.md"));
    // The text in the repo is the same, so the stamp of interref 0.5 is the same.
    assert.equal(at30.sourceStamp("docs/limits.md"), at15.sourceStamp("docs/limits.md"));
    assert.equal(at15.sourceStamp("docs/limits.md"), open(null).stamp("docs/limits.md"));
  });

  it("finds the headings that a template makes, with lines of the file in the repo", () => {
    const headings = open(render(15)).headings("docs/limits.md");
    assert.deepEqual(headings.map(({ slug, line }) => [slug, line]), [["limits", 1], ["tokens", 3], ["table", 3], ["sessions", 9]]);
    assert.deepEqual(open(null).headings("docs/limits.md").map(({ slug }) => slug), ["limits", "tokens", "sessions"]);
  });

  it("check names the rendered text, and does not accept a stamp of the whole file for a section", () => {
    const repo = open(render(15));
    const ref = (target: string, stamp: string | undefined) => checkText(repo, "src/a.ts", `// sync:/${target}@${stamp ?? ""}`)[0];
    assert.equal(ref("docs/limits.md#tokens", repo.stamp("docs/limits.md", "tokens"))?.status, "ok");
    assert.equal(ref("docs/limits.md#table", repo.stamp("docs/limits.md", "table"))?.status, "ok");
    const stale = ref("docs/limits.md#tokens", repo.sourceStamp("docs/limits.md"));
    assert.equal(stale?.rule, "stale-stamp");
    assert.equal(stale?.message, "the rendered text of docs/limits.md#tokens changed since this ref was stamped");
    // A file that is not rendered: the stamp of the whole file is good for a section while the file is the same.
    assert.equal(ref("docs/plain.md#part", repo.stamp("docs/plain.md"))?.status, "ok");
    assert.equal(ref("docs/plain.md#part", "00000000")?.rule, "stale-stamp");
  });

  it("accepts the stamps of a rendered file when no render command runs", () => {
    const repo = open(null);
    assert.equal(repo.stampKnown("docs/limits.md"), false);
    assert.equal(checkText(repo, "src/a.ts", "// sync:/docs/limits.md#tokens@00000000")[0]?.status, "ok");
    assert.equal(checkText(repo, "src/a.ts", "// sync:/docs/plain.md#part@00000000")[0]?.rule, "stale-stamp");
  });

  it("accepts a heading that only the rendered text can have when no render command runs", () => {
    const repo = open(null);
    // The template makes the heading #table. The text in the repo does not have it, and #tokens is no fix.
    const made = checkText(repo, "src/a.ts", "// sync:/docs/limits.md#table")[0];
    assert.equal(made?.status, "ok");
    assert.deepEqual(made?.suggestions, []);
    assert.deepEqual(made?.target, { path: "docs/limits.md", kind: "file", fragment: { kind: "heading", slug: "table" } });
    assert.equal(checkText(repo, "src/a.ts", "// sync:/docs/limits.md#tokens")[0]?.target?.line, 3);
    assert.equal(checkText(repo, "src/a.ts", "// sync:/docs/plain.md#table")[0]?.rule, "missing-anchor");
    // With the command, the rendered text gives the answer.
    assert.equal(checkText(open(render(15)), "src/a.ts", "// sync:/docs/limits.md#tabel")[0]?.rule, "missing-anchor");
  });

  it("runs no render command unless the caller gives a renderer", () => {
    const repo = new Repo(fixture.root, ["docs/limits.md", "src/a.ts"], [], undefined, {
      ...DEFAULT_CONFIG,
      // The program would write a file if it ran.
      render: [{ files: ["docs/limits.md"], command: [process.execPath, "-e", 'require("node:fs").writeFileSync("ran", "")'] }],
    });
    assert.equal(repo.stampKnown("docs/limits.md"), false);
    assert.equal(repo.stamp("docs/limits.md"), repo.sourceStamp("docs/limits.md"));
    assert.equal(existsSync(join(fixture.root, "ran")), false);
    assert.equal(open(render(15)).withoutRenderer().stampKnown("docs/limits.md"), false);
  });

  it("does not send a file that cannot be read to the command, and fails only for a necessary file with no text", () => {
    const runs: (readonly string[])[] = [];
    // docs/gone.md is in the file list but not on disk, as a file that a sparse checkout leaves out.
    const repo = new Repo(fixture.root, ["docs/gone.md", "docs/limits.md", "docs/plain.md", "src/a.ts"], [], undefined, {
      ...DEFAULT_CONFIG,
      render: [{ files: ["docs/**"], command: ["render"] }],
    }, (root, rule, files) => {
      runs.push(files);
      // The command gives no text for docs/plain.md.
      return new Map([...render(15)(root, rule, files)].filter(([file]) => file !== "docs/plain.md"));
    });
    assert.ok(repo.stamp("docs/limits.md", "table"));
    assert.equal(repo.stamp("docs/gone.md"), undefined);
    assert.equal(checkText(repo, "src/a.ts", "// sync:/docs/gone.md@00000000")[0]?.rule, "invalid-stamp");
    assert.throws(() => repo.stamp("docs/plain.md"), (error: unknown) =>
      error instanceof RenderError && error.message === "render command render gave no text for docs/plain.md");
    assert.deepEqual(runs, [["docs/limits.md", "docs/plain.md"]]);
  });

  it("gives the texts that the command prints, and fails when the output is not a JSON object", () => {
    const print = (output: string) => ({ files: ["docs/**"], command: [process.execPath, "-e", `console.log(${JSON.stringify(output)})`] });
    const texts = renderWithCommand(fixture.root, print('{"docs/a.md": "# A", "docs/b.md": 1}'), ["docs/a.md", "docs/b.md", "docs/c.md"]);
    assert.deepEqual([...texts], [["docs/a.md", "# A"]]);
    assert.throws(() => renderWithCommand(fixture.root, print("[]"), ["docs/a.md"]), /did not print a JSON object$/u);
    assert.throws(() => renderWithCommand(fixture.root, print("no"), ["docs/a.md"]), /did not print JSON$/u);
  });

  it("runs the command once for all the files of a rule, and fails when it fails", () => {
    let runs = 0;
    const repo = open((root, rule, files) => {
      runs++;
      return render(15)(root, rule, files);
    });
    repo.stamp("docs/limits.md", "tokens");
    repo.headings("docs/limits.md");
    repo.stamp("docs/plain.md");
    assert.equal(runs, 1);
    const failing = open(() => {
      throw new RenderError("no");
    });
    assert.throws(() => failing.stamp("docs/limits.md"), RenderError);
    assert.equal(failing.stamp("docs/plain.md"), sha("# Plain\n## Part\nText."));
  });

  it("renders a file of a rule that git ignores, alone and when it is necessary", () => {
    writeFileSync(join(fixture.root, "docs", "ignored.md"), page);
    const runs: (readonly string[])[] = [];
    // docs/ignored.md is not in the file lists, as a file that git ignores.
    const repo = new Repo(fixture.root, ["docs/limits.md", "docs/plain.md", "src/a.ts"], [], undefined, {
      ...DEFAULT_CONFIG,
      render: [{ files: ["docs/limits.md", "docs/ignored.md"], command: ["render"] }],
    }, (root, rule, files) => {
      runs.push(files);
      return render(15)(root, rule, files);
    });
    assert.equal(repo.stamp("docs/ignored.md", "table"), repo.stamp("docs/limits.md", "table"));
    assert.ok(repo.headings("docs/ignored.md").some((heading) => heading.slug === "table"));
    assert.equal(checkText(repo, "src/a.ts", "// iref:/docs/ignored.md#table")[0]?.rule, "target-ignored");
    assert.deepEqual(runs, [["docs/limits.md"], ["docs/ignored.md"]]);
    // A rule with only such files: the command does not run with an empty list.
    const alone: (readonly string[])[] = [];
    const only = new Repo(fixture.root, ["docs/limits.md", "src/a.ts"], [], undefined, {
      ...DEFAULT_CONFIG,
      render: [{ files: ["docs/ignored.md"], command: ["render"] }],
    }, (root, rule, files) => {
      alone.push(files);
      return render(15)(root, rule, files);
    });
    assert.ok(only.stamp("docs/ignored.md", "table"));
    assert.deepEqual(alone, [["docs/ignored.md"]]);
  });

  it("does not show the raw name of a program that does not start", () => {
    const rule = { files: ["docs/**"], command: ["no-such-program\u001b[2Kx"] };
    assert.throws(() => renderWithCommand(fixture.root, rule, []), (error: unknown) =>
      error instanceof RenderError && error.message === 'render command "no-such-program\\u001b[2Kx" did not run: no such program');
  });
});
