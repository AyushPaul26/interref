import assert from "node:assert/strict";
import { it } from "node:test";
import { checkText, Repo, type ResolvedTarget } from "@interref/core";
import { refsBySection } from "../src/format.js";

it("looks up each section once per report, including missing headings", () => {
  const repo = new Repo("/repo", ["a.md", "b.md"], [], () => "# Top\n## Child\n## Other\n");
  const refs = checkText(repo, "src.ts", [
    "// iref:/a.md iref:/a.md#top iref:/a.md#child iref:/a.md#other",
    "// iref:/a.md#child iref:/a.md#missing iref:/b.md#child",
  ].join("\n"));
  const calls: [string, string | undefined][] = [];
  const refsTo = refsBySection({
    section(path, slug) {
      calls.push([path, slug]);
      return repo.section(path, slug);
    },
  }, refs);
  const heading = (path: string, slug: string): ResolvedTarget => ({ path, kind: "file", fragment: { kind: "heading", slug } });

  assert.equal(calls.length, 0);
  assert.deepEqual(refsTo(heading("a.md", "child")).map((r) => r.raw), [
    "iref:/a.md", "iref:/a.md#top", "iref:/a.md#child", "iref:/a.md#child",
  ]);
  assert.deepEqual(refsTo(heading("a.md", "top")).map((r) => r.raw), [
    "iref:/a.md", "iref:/a.md#top", "iref:/a.md#child", "iref:/a.md#other", "iref:/a.md#child",
  ]);
  assert.deepEqual(refsTo(heading("a.md", "missing")), []);
  assert.deepEqual(refsTo(heading("b.md", "child")).map((r) => r.raw), ["iref:/b.md#child"]);
  assert.equal(calls.length, 6);
  assert.deepEqual(new Set(calls), new Set([
    ["a.md", "child"], ["a.md", undefined], ["a.md", "top"], ["a.md", "other"], ["a.md", "missing"], ["b.md", "child"],
  ]));
});
