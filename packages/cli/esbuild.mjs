// Bundles the CLI and @interref/core (from its TypeScript source) into one file for npm.
// The bundle also holds the version and the agent guide (skills/iref/SKILL.md) for --guide.
// The JavaScript of the Markdown parser Sätteri is in the bundle, with our own loader (see
// scripts/satteri.mjs). The native binary is not: `satteri` is a dependency of the npm package, so
// that npm installs only the binary of the platform. dist/satteri/ holds the WebAssembly build, which
// the loader uses when there is no native binary.
/// <reference types="node" />
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { copyParser, satteriLoader } from "../../scripts/satteri.mjs";
import manifest from "./package.json" with { type: "json" };

// The guide's frontmatter gets the CLI version, so an agent can compare a saved skill with `iref --version`.
const skill = readFileSync(new URL("../../skills/iref/SKILL.md", import.meta.url), "utf8");
const frontmatterEnd = skill.indexOf("\n---\n", 4);
if (!skill.startsWith("---\n") || frontmatterEnd === -1 || /^metadata:/mu.test(skill.slice(0, frontmatterEnd))) {
  throw new Error("skills/iref/SKILL.md must start with a frontmatter that has no metadata key");
}
const guide = `${skill.slice(0, frontmatterEnd)}\nmetadata:\n  interref-version: "${manifest.version}"${skill.slice(frontmatterEnd)}`;

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/interref.mjs",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  conditions: ["source"],
  plugins: [satteriLoader("package")],
  define: {
    INTERREF_VERSION: JSON.stringify(manifest.version),
    INTERREF_GUIDE: JSON.stringify(guide),
  },
  // The yaml package that core uses is CommonJS, and it requires Node modules such as `process`.
  // An ES module has no `require`, so the bundle makes one. It also has no `__dirname`, which the
  // loader of the WebAssembly build of Sätteri uses to find dist/satteri/.
  banner: {
    js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst __dirname = import.meta.dirname;',
  },
  logLevel: "warning",
});
copyParser(import.meta.dirname, { native: false });
