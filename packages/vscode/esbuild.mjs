// Bundles the extension and @interref/core (from its TypeScript source) into one CommonJS file.
// The native binaries and the WebAssembly build of Sätteri go to dist/satteri/ (see scripts/satteri.mjs).
import { build } from "esbuild";
import { copyParser, satteriLoader } from "../../scripts/satteri.mjs";

await build({
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  conditions: ["source"],
  plugins: [satteriLoader("files")],
  sourcemap: true,
  logLevel: "warning",
});
copyParser(import.meta.dirname, { native: true });
