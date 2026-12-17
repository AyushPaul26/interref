// Bundles the extension and @interref/core (from its TypeScript source) into one CommonJS file.
// The .wasm file of the Markdown parser Sätteri goes to dist/satteri/ (see scripts/satteri.mjs).
import { build } from "esbuild";
import { copyWasm, satteriLoader } from "../../scripts/satteri.mjs";

await build({
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  conditions: ["source"],
  plugins: [satteriLoader("wasm")],
  sourcemap: true,
  logLevel: "warning",
});
copyWasm(import.meta.dirname);
