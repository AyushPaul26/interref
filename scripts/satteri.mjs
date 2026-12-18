// The Markdown parser Sätteri in the two bundles, the CLI and the extension. Sätteri is Rust code
// with a native binary for each platform, and a WebAssembly build that runs on all platforms.
//
// - `satteriLoader` is an esbuild plugin. It puts the JavaScript of Sätteri in the bundle, with our
//   own loader in place of the napi-rs loader of the package.
// - `copyWasm` puts the .wasm file that the loader of the extension reads in dist/satteri/.
/// <reference types="node" />
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// @interref/core is the package that depends on Sätteri.
const satteriEntry = createRequire(join(root, "packages", "core", "package.json")).resolve("satteri");
const satteriRequire = createRequire(satteriEntry);
const WASM_PACKAGE = "@bruits/satteri-wasm32-wasi";
const WASM_FILE = "satteri_napi.wasm32-wasi.wasm";

/**
 * Where a bundle gets the parser:
 * - "wasm": the WebAssembly build, for the extension. One .vsix is for all the platforms of VS Code,
 *   and the extension parses few files, so it has no native binaries. esbuild bundles the JavaScript
 *   of the build from the `require` below, and the .wasm file is in dist/satteri/, next to the
 *   bundle. `require` and `__dirname` must exist in the bundle.
 * - "package": the native binary, for the CLI. `satteri` is a dependency of our npm package, so npm
 *   installs the package of the platform, and the loader finds it through `satteri`. If there is
 *   none, the loader looks for the package of the WebAssembly build in the same way, which a user
 *   can install. The bundle has neither. It must be an ES module.
 * @typedef {"wasm" | "package"} ParserSource
 */

// Node warns that WASI is experimental. That warning is not about the files of the user.
const WITHOUT_WARNING = `
function withoutWarning(run) {
  const { emitWarning } = process;
  process.emitWarning = (warning, ...rest) => {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type !== "ExperimentalWarning") emitWarning.call(process, warning, ...rest);
  };
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}`;

/** @type {Record<ParserSource, string>} */
const SOURCES = {
  wasm: `${WITHOUT_WARNING}
const attempts = [() => withoutWarning(() => require("${WASM_PACKAGE}"))];
const advice = "";`,
  // The names of the packages are not literals, so that esbuild does not look for them. The import
  // has its own name, because the banner of the bundle also imports `createRequire`.
  package: `${WITHOUT_WARNING}
import { createRequire as requireFrom } from "node:module";
const { platform, arch } = process;
// On Linux, the gnu binary needs glibc. It does not load on Alpine, where the C library is musl.
const targets = platform === "linux" ? [\`linux-\${arch}-gnu\`, \`linux-\${arch}-musl\`]
  : platform === "win32" ? [\`win32-\${arch}-msvc\`] : [\`\${platform}-\${arch}\`];
let fromSatteri;
const inSatteri = (name) => (fromSatteri ??= requireFrom(requireFrom(import.meta.url).resolve(["satteri"].join(""))))(name);
const attempts = [
  ...targets.map((target) => () => inSatteri(\`@bruits/satteri-\${target}\`)),
  () => withoutWarning(() => inSatteri(["${WASM_PACKAGE}"].join(""))),
];
const advice = \` for \${platform}-\${arch}. The parser Sätteri has no native binary for this platform, or npm did not install it (it is an optional dependency).
To use the WebAssembly build of the parser, install interref with the option --cpu=wasm32:
  npm install --global --cpu=wasm32 @normal-computing/interref\`;`,
};

/**
 * The module that replaces the napi-rs loader of Sätteri (its index.js) in a bundle. The loader of
 * the package looks for the binary when the module loads. This one gets the parser at the first
 * call of one of its functions, so a command that reads no Markdown needs no parser. The error for
 * no parser has the code INTERREF_NO_PARSER. The package is an ES module, so this one is too, with
 * the exports of the loader that it replaces.
 */
const loader = (/** @type {readonly string[]} */ names, /** @type {ParserSource} */ source) => `
${SOURCES[source]}
let binding;
let failure;
function load() {
  if (binding !== undefined) return binding;
  if (failure !== undefined) throw failure;
  const errors = [];
  for (const attempt of attempts) {
    try {
      return (binding = attempt());
    } catch (error) {
      errors.push(error);
    }
  }
  failure = new Error(\`no Markdown parser\${advice}\`, { cause: new AggregateError(errors) });
  failure.code = "INTERREF_NO_PARSER";
  throw failure;
}
${names.map((name) => `export function ${name}(...args) { return load().${name}(...args); }`).join("\n")}
`;

/**
 * The esbuild plugin that puts the module of `loader` in place of the loader of Sätteri. The type of
 * the parameter of `setup` is the part of the `PluginBuild` of esbuild that it uses.
 * @param {ParserSource} source
 */
export function satteriLoader(source) {
  return {
    name: "satteri-loader",
    /** @param {{ onLoad(options: { filter: RegExp }, callback: (args: { path: string }) => { contents: string, loader: "js", resolveDir?: string }): void }} build */
    setup(build) {
      // esbuild takes Go regular expressions, which have no `u` flag.
      build.onLoad({ filter: /[\\/]satteri[\\/]index\.js$/ }, (args) => {
        const original = readFileSync(args.path, "utf8");
        const names = /^const \{ ([\w, ]+) \} = nativeBinding$/mu.exec(original)?.[1]?.split(", ");
        if (names === undefined) throw new Error(`${args.path} is not the napi-rs loader that satteri.mjs knows`);
        // The module of `loader` exports a function for each name.
        const types = readFileSync(join(dirname(args.path), "index.d.ts"), "utf8");
        const other = names.filter((name) => !types.includes(`export declare function ${name}(`));
        if (other.length > 0) throw new Error(`${args.path} has exports that are not functions: ${other.join(", ")}`);
        return { contents: loader(names, source), loader: "js", resolveDir: dirname(args.path) };
      });
      // The JavaScript of the WebAssembly build reads the .wasm file next to itself. In the bundle of
      // the extension, the file is in dist/satteri/ (see `copyWasm`).
      build.onLoad({ filter: /[\\/]satteri_napi\.wasi\.cjs$/ }, (args) => {
        // It has 3 paths: the .wasm file, a debug .wasm file, and the worker for threads (the parser
        // makes no threads, so the bundle has no worker file).
        const parts = readFileSync(args.path, "utf8").split("__dirname");
        if (parts.length !== 4) throw new Error(`${args.path} is not the napi-rs WASI loader that satteri.mjs knows`);
        return { contents: parts.join('__nodePath.join(__dirname, "satteri")'), loader: "js" };
      });
    },
  };
}

/**
 * Copies the .wasm file of the WebAssembly build to dist/satteri/ of a package.
 * @param {string} packageDir
 */
export function copyWasm(packageDir) {
  const outDir = join(packageDir, "dist", "satteri");
  mkdirSync(outDir, { recursive: true });
  copyFileSync(join(dirname(satteriRequire.resolve(WASM_PACKAGE)), WASM_FILE), join(outDir, WASM_FILE));
}
