// The native binaries of the Markdown parser Sätteri, for the extension. Our .vsix has no target
// platform: it is for all platforms, so it holds the binary of each platform that VS Code runs on
// and Sätteri has.
//
// `node satteri.mjs` puts all the binaries in dist/satteri/. It gets them from the npm registry
// and compares each one with its integrity hash in pnpm-lock.yaml. `pnpm package` runs it.
/// <reference types="node" />
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * The platforms of Sätteri that VS Code also runs on. Not here: android-arm64 and freebsd-x64 (no
 * VS Code), and wasm32-wasi (it needs the packages @napi-rs/wasm-runtime and @emnapi/*). VS Code
 * also runs on linux-armhf, for which Sätteri has no binary.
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

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "dist", "satteri");
const satteriEntry = fileURLToPath(import.meta.resolve("satteri"));
const satteriRequire = createRequire(satteriEntry);
const manifest = /** @type {{ version: string }} */ (JSON.parse(readFileSync(join(dirname(satteriEntry), "..", "package.json"), "utf8")));
const { version } = manifest;
const fileOf = (/** @type {string} */ target) => `satteri_napi.${target}.node`;

/**
 * The module that replaces the napi-rs loader of Sätteri (its index.js) in the bundle. The loader of
 * the package looks for the binary next to itself and in node_modules. In the bundle, neither has
 * it, so this one loads the binary from dist/satteri/, next to the bundle. The package is an ES module, so this one is too, with the
 * exports of the loader that it replaces. The bundle is CommonJS, so `require` and `__dirname` exist.
 */
const loader = (/** @type {readonly string[]} */ names) => `
import { join } from "node:path";
const { platform, arch } = process;
// On Linux, the gnu binary needs glibc. It does not load on Alpine, where the C library is musl.
const targets = platform === "linux" ? [\`linux-\${arch}-gnu\`, \`linux-\${arch}-musl\`]
  : platform === "win32" ? [\`win32-\${arch}-msvc\`] : [\`\${platform}-\${arch}\`];
const errors = [];
let binding;
for (const target of targets) {
  try {
    binding = require(join(__dirname, "satteri", \`satteri_napi.\${target}.node\`));
    break;
  } catch (error) {
    errors.push(error);
  }
}
if (binding === undefined) {
  throw new Error(\`interref has no Markdown parser for \${platform}-\${arch}\`, { cause: new AggregateError(errors) });
}
export const { ${names.join(", ")} } = binding;
`;

/** The esbuild plugin that puts the module of `loader` in place of the loader of Sätteri. */
export const satteriLoader = {
  name: "satteri-loader",
  setup(/** @type {import("esbuild").PluginBuild} */ build) {
    // esbuild takes Go regular expressions, which have no `u` flag.
    build.onLoad({ filter: /[\\/]satteri[\\/]index\.js$/ }, (args) => {
      const original = readFileSync(args.path, "utf8");
      const names = /^const \{ ([\w, ]+) \} = nativeBinding$/mu.exec(original)?.[1]?.split(", ");
      if (names === undefined) throw new Error(`${args.path} is not the napi-rs loader that satteri.mjs knows`);
      return { contents: loader(names), loader: "js" };
    });
  },
};

/** Copies the binaries that pnpm installed (by default, only that of this machine) to dist/satteri/. */
export function copyInstalledBinaries() {
  mkdirSync(outDir, { recursive: true });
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
  const lock = readFileSync(join(here, "..", "..", "pnpm-lock.yaml"), "utf8");
  const escaped = `${name}@${version}`.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  const match = new RegExp(`^  '${escaped}':\\n    resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`, "mu").exec(lock);
  if (match?.[1] === undefined) throw new Error(`pnpm-lock.yaml has no integrity hash for ${name}@${version}`);
  return match[1];
}

/** Gets the binary of each target that dist/satteri/ does not have, from the npm registry. */
export function fetchAllBinaries() {
  mkdirSync(outDir, { recursive: true });
  const cache = join(here, "node_modules", ".cache", "satteri", version);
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
