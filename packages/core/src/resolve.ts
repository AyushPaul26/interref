/** Turns the path and fragment of a ref into a repo-relative target. Pure: no file access. */

import { posix } from "node:path";
import { DEFAULT_PROTOCOLS } from "./syntax.js";

export type RuleId =
  | "missing-file"
  | "missing-anchor"
  | "escapes-root"
  | "bare-path"
  | "reserved-authority"
  | "case-mismatch"
  | "unsupported-fragment"
  | "invalid-encoding"
  | "stale-stamp"
  | "invalid-stamp"
  | "whole-file-stamp"
  | "target-ignored";

export type Severity = "error" | "warn";

export const RULE_SEVERITY: Readonly<Record<RuleId, Severity>> = {
  "missing-file": "error",
  "missing-anchor": "error",
  "escapes-root": "error",
  "bare-path": "error",
  "reserved-authority": "error",
  "case-mismatch": "error",
  "unsupported-fragment": "error",
  "invalid-encoding": "error",
  "stale-stamp": "error",
  "invalid-stamp": "error",
  "whole-file-stamp": "error",
  "target-ignored": "warn",
};

/**
 * The rules that are off unless the config sets a level for them, or the check is strict.
 * `whole-file-stamp` is one for now: a stamp of interref 0.5 on a ref with a heading is still accepted.
 */
export const RULES_OFF_BY_DEFAULT: ReadonlySet<RuleId> = new Set<RuleId>(["whole-file-stamp"]);

/** How the ref names its target. Fixes keep the same form. */
export type PathStyle = "absolute" | "relative" | "self";

export interface Target {
  /** Repo-relative POSIX path; `""` is the repo root. */
  readonly path: string;
  readonly style: PathStyle;
  /** The ref ends in `/`, so the target must be a directory. */
  readonly trailingSlash: boolean;
}

/** Only heading fragments are supported for now. */
export interface HeadingFragment {
  readonly kind: "heading";
  readonly slug: string;
}

export interface Problem {
  readonly rule: RuleId;
  readonly message: string;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: Problem };

const fail = (rule: RuleId, message: string): { ok: false; problem: Problem } => ({
  ok: false,
  problem: { rule, message },
});

/**
 * Resolves the (percent-encoded) path of a ref written in `source`, which is a repo-relative path.
 * `protocol` is the name before `:` in the ref; it is used only in messages.
 */
export function resolveTarget(source: string, encodedPath: string, protocol: string = DEFAULT_PROTOCOLS[0]): Result<Target> {
  if (encodedPath.startsWith("//")) {
    return fail("reserved-authority", `${protocol}://<repo>/ is reserved for cross-repo refs; use ${protocol}:/path`);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedPath).normalize("NFC");
  } catch {
    return fail("invalid-encoding", `bad percent-encoding in "${encodedPath}"`);
  }
  if (decoded === "") return { ok: true, value: { path: source, style: "self", trailingSlash: false } };

  let style: PathStyle;
  let joined: string;
  if (decoded.startsWith("/")) {
    style = "absolute";
    joined = decoded.slice(1);
  } else if (decoded.startsWith("./") || decoded.startsWith("../")) {
    style = "relative";
    joined = `${posix.dirname(source)}/${decoded}`;
  } else {
    return fail("bare-path", `path must start with /, ./ or ../; did you mean ${protocol}:./${encodedPath}?`);
  }

  const segments: string[] = [];
  for (const segment of joined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.pop() === undefined) return fail("escapes-root", "path climbs above the repo root");
    } else {
      segments.push(segment);
    }
  }
  return {
    ok: true,
    value: { path: segments.join("/"), style, trailingSlash: decoded.endsWith("/") && segments.length > 0 },
  };
}

export function parseFragment(encoded: string): Result<HeadingFragment> {
  let fragment: string;
  try {
    fragment = decodeURIComponent(encoded).normalize("NFC");
  } catch {
    return fail("invalid-encoding", `bad percent-encoding in "#${encoded}"`);
  }
  if (/^L\d/u.test(fragment)) {
    return fail("unsupported-fragment", "line fragments (#L42) are not supported yet; link to a heading");
  }
  if (fragment.startsWith("^")) {
    return fail("unsupported-fragment", "anchor fragments (#^name) are not supported yet; link to a heading");
  }
  return { ok: true, value: { kind: "heading", slug: fragment } };
}

const UNSAFE_PATH_CHAR = /[\s%#"'`<>()[\]{},]/gu;

/**
 * Percent-encodes the characters that would end a ref or change its meaning. A `,` ends a ref in a
 * YAML `[...]` or `{...}` value, and a `,` at the end of a ref is dropped as punctuation.
 */
export function encodeRefPath(path: string): string {
  return path.replace(UNSAFE_PATH_CHAR, (ch) =>
    Array.from(new TextEncoder().encode(ch), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
  );
}

/**
 * Writes a ref from `source` to `target` in the given style. A relative ref from a file to
 * itself is written `iref:` + fragment. `protocol` defaults to the first default protocol.
 */
export function formatRef(
  source: string,
  target: string,
  options: { style: PathStyle; directory?: boolean; slug?: string | undefined; protocol?: string | undefined },
): string {
  const scheme = `${options.protocol ?? DEFAULT_PROTOCOLS[0]}:`;
  const fragment = options.slug === undefined || options.slug === "" ? "" : `#${encodeRefPath(options.slug)}`;
  const slash = options.directory === true && target !== "" ? "/" : "";
  if (options.style === "self" && target === source) return `${scheme}${fragment}`;
  if (options.style === "absolute") return `${scheme}/${encodeRefPath(target)}${slash}${fragment}`;
  // Rooted at "/" so that the result never depends on the process working directory.
  let relative = posix.relative(`/${posix.dirname(source)}`, `/${target}`);
  if (relative === "") relative = "./";
  else if (relative === "..") relative = "../";
  else if (relative.startsWith("../")) relative += slash;
  else relative = `./${relative}${slash}`;
  return `${scheme}${encodeRefPath(relative)}${fragment}`;
}
