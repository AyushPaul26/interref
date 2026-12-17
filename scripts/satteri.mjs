// The Markdown parser Sätteri in the two bundles, the CLI and the extension. Sätteri is Rust code
// with a native binary for each platform, and a WebAssembly build for the platforms with no binary.
//
// - `satteriLoader` is an esbuild plugin. It puts the JavaScript of Sätteri in the bundle, with our
//   own loader in place of the napi-rs loader of the package.
// - `copyParser` puts the files that the loader reads in dist/satteri/ of a package.
// - `node satteri.mjs` puts the native binaries of all the platforms in dist/satteri/ of the
//   extension. It gets them from the npm registry and compares each one with its integrity hash in
//   pnpm-lock.yaml. `pnpm package` runs it.
/// <reference types="node" />
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * The platforms of Sätteri that VS Code also runs on. Our .vsix has no target platform: it is for
 * all platforms, so it holds the binary of each of these. Not here: android-arm64 and freebsd-x64
 * (no VS Code). VS Code also runs on linux-armhf, for which Sätteri has no binary: there, the
 * loader uses the WebAssembly build.
 */
export const TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-gnu",
  "linux-arm64-musl",
  "linux-x64-gnu",
  "linux-x64-musl",
  "win32-arm64-msvc",
  "win32-x64-msvc",
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = join(root, "packages", "vscode");
// @interref/core is the package that depends on Sätteri.
const satteriEntry = createRequire(join(root, "packages", "core", "package.json")).resolve("satteri");
const satteriRequire = createRequire(satteriEntry);
const manifest = /** @type {{ version: string }} */ (JSON.parse(readFileSync(join(dirname(satteriEntry), "..", "package.json"), "utf8")));
const { version } = manifest;
const fileOf = (/** @type {string} */ target) => `satteri_napi.${target}.node`;
const WASM_PACKAGE = "@bruits/satteri-wasm32-wasi";
const WASM_FILE = "satteri_napi.wasm32-wasi.wasm";

/**
 * How a bundle gets the native binary:
 * - "files": from dist/satteri/, next to the bundle (the extension).
 * - "package": from the package of the platform that npm installed with the `satteri` dependency
 *   of our npm package (the CLI). The bundle must be an ES module.
 * @typedef {"files" | "package"} NativeSource
 */

/** @type {Record<NativeSource, string>} */
const NATIVE = {
  files: `
function loadNative(target) {
  return require(join(__dirname, "satteri", \`satteri_napi.\${target}.node\`));
}`,
  // The name of the package is not a literal, so that esbuild does not look for it. The import has
  // its own name, because the banner of the bundle also imports `createRequire`.
  package: `
import { createRequire as requireFrom } from "node:module";
let fromSatteri;
function loadNative(target) {
  fromSatteri ??= requireFrom(requireFrom(import.meta.url).resolve(["satteri"].join("")));
  return fromSatteri(\`@bruits/satteri-\${target}\`);
}`,
};

/**
 * The module that replaces the napi-rs loader of Sätteri (its index.js) in a bundle. The loader of
 * the package looks for the binary next to itself and in node_modules, when the module loads. This
 * one loads the parser at the first call of one of its functions, so a command that reads no
 * Markdown needs no parser. It tries the native binary first, then the WebAssembly build: the same
 * parser, thus the same headings, on a platform with no binary or in an install without optional
 * dependencies. esbuild bundles the JavaScript of the WebAssembly build from the `require` below.
 * The package is an ES module, so this one is too, with the exports of the loader that it replaces.
 * `require` and `__dirname` must exist in the bundle.
 */
const loader = (/** @type {readonly string[]} */ names, /** @type {NativeSource} */ native) => `
import { join } from "node:path";
${NATIVE[native]}
const { platform, arch } = process;
// On Linux, the gnu binary needs glibc. It does not load on Alpine, where the C library is musl.
const targets = platform === "linux" ? [\`linux-\${arch}-gnu\`, \`linux-\${arch}-musl\`]
  : platform === "win32" ? [\`win32-\${arch}-msvc\`] : [\`\${platform}-\${arch}\`];
function loadWasm() {
  // Node warns that WASI is experimental. That warning is not about the files of the user.
  const { emitWarning } = process;
  process.emitWarning = (warning, ...rest) => {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    if (type !== "ExperimentalWarning") emitWarning.call(process, warning, ...rest);
  };
  try {
    return require("${WASM_PACKAGE}");
  } finally {
    process.emitWarning = emitWarning;
  }
}
let binding;
let failure;
function load() {
  if (binding !== undefined) return binding;
  if (failure !== undefined) throw failure;
  const errors = [];
  for (const attempt of [...targets.map((target) => () => loadNative(target)), loadWasm]) {
    try {
      return (binding = attempt());
    } catch (error) {
      errors.push(error);
    }
  }
  throw (failure = new Error(\`interref has no Markdown parser for \${platform}-\${arch}\`, { cause: new AggregateError(errors) }));
}
${names.map((name) => `export function ${name}(...args) { return load().${name}(...args); }`).join("\n")}
`;

/**
 * The esbuild plugin that puts the module of `loader` in place of the loader of Sätteri. The type of
 * the parameter of `setup` is the part of the `PluginBuild` of esbuild that it uses.
 * @param {NativeSource} native
 */
export function satteriLoader(native) {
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
        return { contents: loader(names, native), loader: "js", resolveDir: dirname(args.path) };
      });
      // The JavaScript of the WebAssembly build reads the .wasm file next to itself. In the bundle,
      // the file is in dist/satteri/ (see `copyParser`).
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
 * Copies the .wasm file of the WebAssembly build to dist/satteri/ of a package. With `native`, it
 * also copies the native binaries that pnpm installed (by default, only that of this machine).
 * @param {string} packageDir
 * @param {{ native: boolean }} options
 */
export function copyParser(packageDir, { native }) {
  const outDir = join(packageDir, "dist", "satteri");
  mkdirSync(outDir, { recursive: true });
  copyFileSync(join(dirname(satteriRequire.resolve(WASM_PACKAGE)), WASM_FILE), join(outDir, WASM_FILE));
  if (!native) return;
  for (const target of TARGETS) {
    let source;
    try {
      source = satteriRequire.resolve(`@bruits/satteri-${target}`);
    } catch {
      continue;
    }
    copyFileSync(source, join(outDir, fileOf(target)));
  }
}

/** The integrity hash of a package in pnpm-lock.yaml. */
function lockedIntegrity(/** @type {string} */ name) {
  const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
  const escaped = `${name}@${version}`.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  const match = new RegExp(`^  '${escaped}':\\n    resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`, "mu").exec(lock);
  if (match?.[1] === undefined) throw new Error(`pnpm-lock.yaml has no integrity hash for ${name}@${version}`);
  return match[1];
}

/** Gets the native binary of each target from the npm registry, for dist/satteri/ of the extension. */
export function fetchAllBinaries() {
  const outDir = join(extensionDir, "dist", "satteri");
  mkdirSync(outDir, { recursive: true });
  const cache = join(extensionDir, "node_modules", ".cache", "satteri", version);
  mkdirSync(cache, { recursive: true });
  for (const target of TARGETS) {
    const name = `@bruits/satteri-${target}`;
    const integrity = lockedIntegrity(name);
    const tarball = join(cache, `bruits-satteri-${target}-${version}.tgz`);
    if (!existsSync(tarball)) {
      execFileSync("npm", ["pack", `${name}@${version}`, "--pack-destination", cache, "--silent"], {
        stdio: ["ignore", "ignore", "inherit"],
        shell: process.platform === "win32",
      });
    }
    const actual = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
    if (actual !== integrity) throw new Error(`${tarball} does not have the integrity hash in pnpm-lock.yaml`);
    execFileSync("tar", ["-xzf", tarball, "-C", cache, `package/${fileOf(target)}`]);
    copyFileSync(join(cache, "package", fileOf(target)), join(outDir, fileOf(target)));
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  fetchAllBinaries();
}
