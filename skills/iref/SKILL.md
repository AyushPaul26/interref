---
name: iref
description: Add, edit, stamp and check interref links (iref:, sync:) between files of a git repo. Use when you write a comment that points to another file, spec section or doc heading; when two files must stay in sync (for example a spec and its model); when you move, rename or delete a file or heading in a repo that has refs; when `iref check` reports a stale stamp; when you review a change or a pull request for inconsistency between linked files; or when you run `iref check`, `iref stamp`, `iref links`, `iref backlinks` or `iref graph`.
---

# Use iref

interref makes cross-file links in comments checkable. A ref such as
`iref:/docs/auth.md#token-lifetime` points from a comment to a file, a
directory or a Markdown heading in the same git repo. `iref check` finds refs
that a move or a heading change broke. `iref` is the short name of the
`interref` CLI. Install it with `npm install --global @normal-computing/interref`
(Node 22 or later), or run `npx @normal-computing/interref <command>`.

`iref --guide` prints the guide for the installed CLI version. In its
frontmatter, `metadata.interref-version` is that version. If the installed
CLI (`iref --version`) has a newer major or minor version than this file, or
a command or an option here does not agree with the CLI, read
`iref --guide`. Compare it with this file and propose the changes to the user.
Do not overwrite this file: it can have changes for the repo.

## Write a ref

```text
iref:/path/from/repo/root
iref:./relative/to/this/file
iref:../also/relative
iref:/some/doc.md#heading-slug
iref:#heading-in-this-file
iref:/some/directory/
sync:/some/doc.md#heading-slug@3f9a1c2e
```

- Use `iref:#heading` only in a Markdown file. Other files have no headings.
- Start the path with `/`, `./` or `../`. A bare path (`iref:config.go`) is
  an error.
- Prefer `/` paths from the repo root. They stay correct when the file that
  holds the ref moves, and the reader does not have to count `../`.
- A trailing `/` means that the target must be a directory.
- Paths are case-sensitive and match `git ls-files`. An untracked target
  gives a warning.
- Percent-encode spaces, `#` and `%` in paths (`%20`, `%23`, `%25`).
- The ref stops at whitespace, a quote, a backtick or a bracket. A trailing
  `-->`, `*/` or `. , ; : ! ?` is not part of it. Thus `(iref:/a.md).` and
  `see iref:/a.md, then` are correct.
- To show the syntax without making a ref, write `iref\:`.

### Fragments

Only Markdown heading fragments work. Use the GitHub slug: lower case, remove
punctuation, change each space to `-`, and add `-1`, `-2` to repeated
headings. For example, `## Faults, overflow and reset` becomes
`#faults-overflow-and-reset`. Line fragments (`#L42`) and anchors (`#^name`)
are errors. Point to the most specific heading that the code depends on, not
only to the page.

### Stamps

A ref can end in a stamp: `@` and 8 hex digits of the SHA-256 of the target's
text, as in `sync:/docs/auth.md#token-lifetime@f24671a0`. The stamp says that
someone checked the ref against that text. When the text changes, `iref check`
fails on the ref (`stale-stamp`).

- With a heading, the stamp covers the section: the heading and its
  subsections. A ref cannot name a heading that is in a block quote or a list
  item (`missing-anchor`): name the heading of the section around it. Without
  a heading, it covers the whole file. A directory, or a
  file that is binary or cannot be read, has no stamp (`invalid-stamp`).
- If the config file has a `render` rule for the target, the target is a
  template, and the stamp covers its rendered text. `iref check` then tells
  you that "the rendered text" changed. The file in the repo can be the same:
  a value that the template uses changed. Find that value, for example with
  the render command of the config, before you update the file with the ref.
  If `iref check` stops because the render command is not trusted, tell the
  user. Do not pass `--trust` unless the user said that the repo is trusted.
- Line ends, trailing spaces, blank lines, stamps, refs in comments and the
  comments that hold only refs do not count. Adding a ref to a section does
  not make other stamps stale. The other text of comments counts, docstrings
  too.
- A ref without a stamp works as before.
- Never write or change a stamp by hand. Stamp only the refs that you
  reviewed: after you checked the refs in a file to a target, run
  `iref stamp <file> --to <target file>#<heading>`. `--add sync` also stamps
  the `sync:` refs that have none.

## Put the ref in a comment

A ref counts only in a comment, with one exception: in the YAML files that
the config names, a value can also be a ref (see below). The same text in a
string, in code or in Markdown body text is not a ref.

| File | Where to put the ref |
|---|---|
| Python | A `#` comment or a docstring. A module docstring is a good place for the ref of the whole file. An f-string is not a docstring. |
| C, C++, Go, Rust, JS, TS, Java, JSON | `//` or `/* */` |
| Shell, YAML, TOML, Makefile, Dockerfile | `#` |
| Markdown, HTML, XML, SVG | `<!-- iref:/path -->`. A Markdown link, code span or fenced block is not a ref. |
| Other languages | The usual comment syntax of the language, for example `--` in SQL and Lua. |

Do not put a ref in a docstring that the program shows to users, for example
an `argparse` description that uses `__doc__`.

In the YAML files that the `yaml-values` key of the config file names, a value
can also be a ref. The value must be exactly one ref, and it can be plain or in
quotes, for example `spec: sync:/docs/auth.md#token-lifetime`. An item of a
`[...]` list also counts. The ref must be the whole value, and the value must
be on one line. A key and a `|` or `>` block are not refs.

A file type that interref does not know (for example `.txt`) has no refs.

## Choose the protocol

The default protocols are `iref:` and `sync:`. They resolve and check the same
way. The name tells the reader what the link means:

- `sync:` — the two files describe the same thing and must change together.
  For example, a model module and the spec section that it implements, a
  constants module and the spec page that it encodes, or a README section and
  the code that it describes.
- `iref:` — all other links. For example, "see also", a test and the contract
  that it checks, or a decision ID and the decision register.

The `protocols` key in the repo's config file can change this list. Read the
config file before you use another protocol name.

## Put one ref in the downstream file only

Write each link once, in the downstream file: the file that was made from,
depends on or describes the other file. Do not add the reverse ref.
`iref backlinks` shows the other direction.

| Relation | The ref goes in |
|---|---|
| Model or implementation coded from a spec | The model |
| Constants or format module that encodes a spec | The module |
| Test that checks a contract | The test |
| README section that describes code | The README |
| Code comment that names a decision ID | The code |

Do not add lists of refs to README files when Markdown links already show the
same paths. Add a ref only where a broken link must fail the check.

When a comment already names a path in plain text (`see docs/auth.md`), change
that text into a ref (`see iref:/docs/auth.md`) instead of adding a second
mention.

## Commands

Run the commands from anywhere in the repo. Give path arguments relative to the
current directory, not to the repo root. Paths in the output are relative to the
repo root.

| Command | Use |
|---|---|
| `iref check [<path>...]` | Find broken refs. Exit 1 if there is one. Each error tells the rule and, if possible, a fix. Under a stale stamp, it lists every ref to the changed section, to a section in it or around it, and to its file. |
| `iref stamp <path>... --to <file>#<heading>` | Write the current stamp into each stamped ref in the paths to that heading (`--to <file>`: to the file or its headings; no `--to`: all). Add `--add sync` to also stamp the `sync:` refs that have none. Exit 1 if one of them is broken or a file is not written. |
| `iref links <file>...` | Show the refs in the files and their targets. Exit 1 if one is broken. |
| `iref links <file> --to <file>` | Show only the refs that reach the second file. Add `-r` to see each chain. |
| `iref backlinks <path>...` | Show the refs in the repo that point to the files or directories. Exit 1 if one is broken. Give a path without `#fragment`. |
| `... \| iref links -` | Read the paths from stdin, one on each line or NUL-separated. Also for `backlinks` and `check`. A path from stdin that does not exist is not an error. |
| `iref graph [<file>] --format mermaid` | Show the link graph. Other formats: `dot` (default), `json`, `drawio`. |

Useful options: `-r` (follow refs transitively), `--depth N`, `-C N` (show
lines around each ref), `-T N` (show the first N lines of the target),
`--format json`.

## Procedures

### Add refs

1. Read the config file at the repo root, and find the values of
   `protocols`, `exclude` and `yaml-values`. Its name is `interref.toml`,
   `.interref.toml`, `interref.json` or `.interref.json`. It is an error to
   have two config files.
2. For each link, find the downstream file and the most specific target
   heading.
3. Write the ref in a comment in the downstream file. Match the comment style
   of the file.
4. Run `iref check`. Fix all errors. A new target file gives a
   `target-ignored` warning until you `git add` it.
5. If the other refs of the same protocol in the repo have stamps, stamp the
   new ones: `iref stamp --add sync <file> --to <target file>#<heading>`.
6. Run the project's tests and docs build. A changed docstring or an HTML
   comment can change output that a check reads.

### Move or rename a file or a heading

1. Before the change, run `iref backlinks <path>` and record the refs. To
   move a file, also run `iref links <path>`: its `./` and `../` refs can
   break.
2. Make the change.
3. Run `iref check` with no paths. `iref check <path>` checks only the refs
   in that path, not the refs that point to it.
4. Update each broken ref. An error shows a fix (`(fix: ...)`) only when
   iref can find the new target:
   - A moved file gets a fix if it keeps its name, or if its new name in the
     same directory is near the old name. `git mv` does not change this.
   - A renamed heading gets a fix if the new slug is near the old slug or
     starts with it.

   If there is no fix, use the refs that you recorded in step 1 and the new
   path or heading.
5. A fix keeps the stamp of the ref. If the text of the target changed, for
   example a renamed heading, the stamp is now stale: follow "Fix a stale
   stamp".

### Change a file that has sync refs

1. Run `iref links <file>` and `iref backlinks <file>`.
2. For each `sync:` link, read the other file and update it to agree with your
   change.
3. Run `iref check`. A stamp on a ref to the section that you changed is now
   stale. Follow "Fix a stale stamp".

### Fix a stale stamp

1. Run `iref check`. Under the first stale stamp of a section, it lists every
   ref in the repo to that section, also the refs without a stamp, and the
   refs to a section in it or around it and to its whole file.
2. Find what changed in the section since the ref was stamped. Find the commit
   that wrote the stamp, then compare the target with it:

   ```sh
   git log -1 --format=%H -S'@<stamp>' -- <file with the ref>
   git diff <that commit> -- <target file>
   ```

3. For each ref in the list, read the file that holds it and update the file
   to agree with the section. If you are not sure that it agrees, tell the
   user and do not stamp it.
4. Run `iref check`. Fix the errors other than the stale stamps that you
   checked.
5. Run `iref stamp <file>... --to <target file>#<heading>` with the files that
   you checked. Stamp only the refs that you reviewed: the stamp says that
   its file agrees with the target. Without `--to`, `iref stamp` also stamps
   the other stamped refs in the files.
6. Run `iref check` again.

### Check a set of changes for inconsistency

Use this procedure to review a branch, a pull request or uncommitted changes.
It finds the broken refs in or to the changed files, and the `sync:` links
where one side changed and the other side possibly did not.

git lists the changed files, and iref reads the list from stdin (`-`). The
`changed` function lists the files that changed since the merge base: the
commits, the uncommitted changes and the new untracked files. `--no-renames`
keeps the old path of a moved file, so the refs to the old path show. For a
branch or a pull request, use its base branch, for example `origin/main`. For
only the uncommitted changes, use `HEAD` in place of the merge base. Each shell
call is new, so define `changed` in the same call as the commands that use it.

```sh
cd "$(git rev-parse --show-toplevel)"
changed() { git diff -z --name-only --no-renames "$(git merge-base origin/main HEAD)"; git ls-files -z --others --exclude-standard; }
changed | iref links -       # refs in the changed files: the source changed
changed | iref backlinks -   # refs to the changed files: the target changed
```

1. Run the two commands. Each one exits 1 if a ref that it lists is broken.
   Fix the broken refs. For a stale stamp, follow "Fix a stale stamp".
   `iref check` with no paths shows all problems, also the ones that were
   there before the change. Do not fix those unless the user asks.
2. Keep only the `sync:` links: add `| grep '  sync:'` to each command. A line
   that is in the output of both commands is a link where both sides changed:
   `{ changed | iref links -; changed | iref backlinks -; } | sort | uniq -d`.
   If the config file adds protocols, find out what they mean. Add each one
   that means "change together" to the pattern, for example
   `grep -E '  (sync|spec):'`.
3. For each link, read the two sides. If the ref has a heading, only that
   section of the target counts. The section includes its subsections, up to
   the next heading of the same or a higher level. A change in a different
   section does not affect the link. If the diff of a side only adds, removes
   or changes refs, that side did not change.
   - If one side changed, read its diff
     (`git diff "$(git merge-base origin/main HEAD)" -- <file>`), or the whole
     file if it is new. Then read the other side. Add `-T 40` to the commands
     to see the start of each target section. Decide if the change makes the
     other side wrong.
   - If both sides changed, read both diffs and make sure that they agree.
   - A change that keeps the meaning needs no change on the other side. For
     example: new wording, new formatting, or a typed value replaced by a
     generated value.
4. Do the same for an `iref:` link only when the change removes or changes
   something that the other file depends on. For example, a test that checks a
   rule that the change removed.
5. Report each link in one of three groups: agrees, must change (tell what to
   change), or not sure (tell why).

### Find the code for a spec section

Run `iref backlinks <spec.md>`. Each line shows the file, the line and the
heading fragment, so you can filter by `#heading-slug`.

## Rules

| Rule | Error when |
|---|---|
| `missing-file` | The target does not exist, or a trailing `/` names a file. |
| `missing-anchor` | The heading is not in the target, the heading is in a block quote or a list item, or the target is not Markdown. |
| `unsupported-fragment` | The fragment is `#L…` or `#^…`. |
| `bare-path` | The path does not start with `/`, `./` or `../`. |
| `escapes-root` | `..` goes above the repo root. |
| `case-mismatch` | The path differs from a repo path only in case. |
| `invalid-encoding` | The percent-encoding is bad. |
| `stale-stamp` | The target's text changed since the ref was stamped. |
| `invalid-stamp` | The stamp is on a directory, or on a file that is binary or cannot be read. |
| `reserved-authority` | The ref uses `iref://`, which is kept for cross-repo refs. |
| `target-ignored` (warning) | The target is untracked or ignored by git. |

## CI

`iref check` exits 1 if a ref is broken. In GitHub Actions, after checkout and
Node 22 setup:

```yaml
- run: npx --yes @normal-computing/interref check
```
