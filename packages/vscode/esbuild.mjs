// Bundles the extension and @interref/core (from its TypeScript source) into one CommonJS file.
// The native binaries of Sätteri go to dist/satteri/ (see satteri.mjs).
import { build } from "esbuild";
import { copyInstalledBinaries, satteriLoader } from "./satteri.mjs";

await build({
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  conditions: ["source"],
  plugins: [satteriLoader],
  sourcemap: true,
  logLevel: "warning",
});
copyInstalledBinaries();
