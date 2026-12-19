import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractHeadings, renderHeadingText, slugify } from "../src/markdown.js";

const slugs = (markdown: string): string[] => extractHeadings(markdown).map((heading) => heading.slug);

describe("slugify", () => {
  it("follows the GitHub rules", () => {
    assert.equal(slugify("U200 RowCopy timing example"), "u200-rowcopy-timing-example");
    assert.equal(slugify("Memory Controller & Compute Unit"), "memory-controller--compute-unit");
    assert.equal(slugify("What's new? (v2.0)"), "whats-new-v20");
    assert.equal(slugify("snake_case — and dashes"), "snake_case--and-dashes");
    assert.equal(slugify("Größe ändern"), "größe-ändern");
    assert.equal(slugify("🚀 Launch"), "-launch");
  });
});

describe("renderHeadingText", () => {
  it("removes inline markup", () => {
    assert.equal(renderHeadingText("The `tRCD` **window**"), "The tRCD window");
    assert.equal(renderHeadingText("[Link](http://x) and ![img](a.png)"), "Link and img");
    assert.equal(renderHeadingText("_em_ and __init__ and a_b"), "em and init and a_b");
    assert.equal(renderHeadingText("`__init__`"), "__init__");
    assert.equal(renderHeadingText("a &amp; b <br/>"), "a & b");
    assert.equal(renderHeadingText("\\*literal\\*"), "*literal*");
  });
});

describe("extractHeadings", () => {
  it("uses autolink text when generating heading anchors", () => {
    const headings = extractHeadings([
      "# <https://example.org>",
      "## See <mailto:a@example.org>",
      "## <a+b@example.org>",
      "# <https://example.org>",
    ].join("\n"));
    assert.deepEqual(headings.map(({ text, slug }) => [text, slug]), [
      ["https://example.org", "httpsexampleorg"],
      ["See mailto:a@example.org", "see-mailtoaexampleorg"],
      ["a+b@example.org", "abexampleorg"],
      ["https://example.org", "httpsexampleorg-1"],
    ]);
  });

  it("distinguishes autolinks from literal angle brackets and HTML tags", () => {
    const markdown = [
      "# <https://example.org/a*b_>",
      "# <https://example.org/?a=&amp;b>",
      "# `<https://example.org>`",
      "# \\<https://example.org>",
      "# Use <em>emphasis</em>",
    ].join("\n");
    assert.deepEqual(extractHeadings(markdown).map(({ text }) => text), [
      "https://example.org/a*b_",
      "https://example.org/?a=&amp;b",
      "<https://example.org>",
      "<https://example.org>",
      "Use emphasis",
    ]);
  });

  it("reads ATX headings and closing hashes", () => {
    const headings = extractHeadings("# Title\n\ntext\n\n## Section ##\n###not a heading\n    # code\n");
    assert.deepEqual(
      headings.map((h) => [h.level, h.slug, h.line]),
      [
        [1, "title", 1],
        [2, "section", 5],
      ],
    );
  });

  it("reads setext headings but not thematic breaks", () => {
    assert.deepEqual(slugs("Title\n=====\n\npara\n---\n\n---\n\n- item\n---\n"), ["title", "para"]);
  });

  it("skips fenced code, front matter and HTML comments", () => {
    const markdown = [
      "---",
      "title: x",
      "---",
      "# Real",
      "```bash",
      "# not a heading",
      "```",
      "~~~~",
      "```",
      "# still code",
      "~~~~",
      "<!--",
      "# commented out",
      "-->",
      "## After",
    ].join("\n");
    assert.deepEqual(slugs(markdown), ["real", "after"]);
  });

  it("numbers repeated slugs like GitHub", () => {
    assert.deepEqual(slugs("# A\n# A\n# A-1\n# A"), ["a", "a-1", "a-1-1", "a-2"]);
  });

  it("does not read a # line in an HTML block, or a --- line after a list or a table, as a heading", () => {
    assert.deepEqual(slugs("## A\n\n<pre>\n# not a heading\n</pre>\n\n## B\n"), ["a", "b"]);
    assert.deepEqual(slugs("## A\n\n- item\n  more\n---\ntext\n"), ["a"]);
    assert.deepEqual(slugs("## A\n\n| x |\n|---|\n| y |\n---\n"), ["a"]);
    assert.deepEqual(slugs("## A\n\n    # indented code\n\n1. step\n\n   ```sh\n   # comment\n   ```\n"), ["a"]);
  });

  it("marks a heading in a block quote or a list item as nested", () => {
    const headings = extractHeadings("# A\n\n> ## Quoted\n\n- ## Item\n\n## B\n");
    assert.deepEqual(headings.map(({ slug, level, nested }) => [slug, level, nested]), [
      ["a", 1, false],
      ["quoted", 2, true],
      ["item", 2, true],
      ["b", 2, false],
    ]);
  });

  it("reads a heading of more lines in a block quote or a list item without the marks of its containers", () => {
    const texts = (markdown: string): string[] => extractHeadings(markdown).map((heading) => heading.text);
    assert.deepEqual(texts("> Foo\n> bar\n> ===\n\n> - Foo\n>   *bar*\n>   ===\n"), ["Foo\nbar", "Foo\nbar"]);
    // A lazy line has no marks, and a line with none after the `>` still has them.
    assert.deepEqual(texts("> Foo\nbar\n> ===\n\n> Foo\n>bar\n> ===\n\n> Foo\r> bar\r> ===\r"), ["Foo\nbar", "Foo\nbar", "Foo\nbar"]);
    // After 4 spaces, a `>` is text, not the start of a block quote.
    const quoted = "- Foo\n      >bar\n  ---\n\n> Foo\n>     >bar\n> ===\n\n> Foo\n    >bar\n> ===\n\nFoo\n    >bar\n===\n";
    assert.deepEqual(texts(quoted), ["Foo\n>bar", "Foo\n>bar", "Foo\n>bar", "Foo\n>bar"]);
  });

  it("removes the marks of the containers also when a later line has more indent than the first", () => {
    const texts = (markdown: string): string[] => extractHeadings(markdown).map((heading) => heading.text);
    assert.deepEqual(texts("> Foo\n   > bar\n> ===\n\n- > Foo\n    >bar\n    > ===\n"), ["Foo\nbar", "Foo\nbar"]);
    // The indent of a list item can be more than 3 columns, and a tab goes to the next multiple of 4.
    assert.deepEqual(texts("1234567. > Foo\n         > bar\n         > ===\n\n-\t> Foo\n\t> bar\n\t> ===\n"), ["Foo\nbar", "Foo\nbar"]);
    // After the indent of the list item, a `>` after 4 more columns is text.
    assert.deepEqual(texts("- > Foo\n      >bar\n  > ===\n\n- - Foo\n    bar\n    ===\n"), ["Foo\n>bar", "Foo\nbar"]);
    assert.equal(extractHeadings("> Foo\n   > bar\n> ===\n")[0]?.slug, "foobar");
  });

  it("reads a file with very deep nesting", () => {
    const quotes = extractHeadings(`${">".repeat(20_000)} # deep\n`);
    assert.deepEqual(quotes.map(({ slug, nested }) => [slug, nested]), [["deep", true]]);
    const lists = extractHeadings(`${Array.from({ length: 5_000 }, (_, level) => `${" ".repeat(2 * level)}- item\n`).join("")}\n# top\n`);
    assert.deepEqual(lists.map(({ slug, nested }) => [slug, nested]), [["top", false]]);
  });

  it("leaves out a heading in a footnote, which GitHub shows after all the other headings", () => {
    const headings = extractHeadings("Text[^1]\n\n[^1]: note\n\n    # Note\n\n# Note\n");
    assert.deepEqual(headings.map(({ slug, line }) => [slug, line]), [["note", 7]]);
  });

  it("gives a setext heading after a link definition the line of its text", () => {
    assert.deepEqual(extractHeadings("[x]: /url\nFoo\n===\nSection content.\n").map((h) => [h.slug, h.line]), [["foo", 2]]);
  });

  it("takes time in proportion to the size of the file, also with many lists", () => {
    const block = (i: number): string => `## Section ${i}\n\nText ${i}.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n\n`;
    const file = (blocks: number): string => Array.from({ length: blocks }, (_, i) => block(i)).join("");
    const time = (text: string): number => {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        extractHeadings(text);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    const small = file(1_000);
    const large = file(8_000);
    assert.equal(extractHeadings(large).length, 8_000);
    // 8 times the text. A parser with quadratic time takes about 64 times as long.
    const ratio = time(large) / time(small);
    assert.ok(ratio < 24, `8 times the text took ${ratio.toFixed(1)} times as long`);
  });

  it("gives each heading its line, where only a line feed ends a line", () => {
    const lines = (markdown: string): number[] => extractHeadings(markdown).map((heading) => heading.line);
    assert.deepEqual(lines("---\ntitle: x\n---\n# A\n\nTitle\nmore\n=====\n\r\n## B\r\n"), [4, 6, 10]);
    assert.deepEqual(lines("\uFEFF# A\rtext\r\n## B\n"), [1, 2]);
  });
});
