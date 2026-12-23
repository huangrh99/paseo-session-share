#!/usr/bin/env node
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outFile = path.join(os.tmpdir(), `paseo-context-share-test-${process.pid}.mjs`);

const candidateNodePaths = [
  path.join(rootDir, "node_modules"),
  "/opt/homebrew/lib/node_modules/@getpaseo/cli/node_modules",
  "/usr/local/lib/node_modules/@getpaseo/cli/node_modules",
];

let esbuild = null;
for (const dir of candidateNodePaths) {
  try {
    const req = createRequire(path.join(dir, "package.json"));
    esbuild = req("esbuild");
    break;
  } catch {
    // try next
  }
}

if (!esbuild) {
  console.error("Could not locate esbuild (install devDependencies or @getpaseo/cli).");
  process.exit(1);
}

await esbuild.build({
  entryPoints: [path.join(rootDir, "tests", "context-share.test.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  format: "esm",
  nodePaths: candidateNodePaths,
  external: ["node:*"],
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

const result = spawnSync(process.execPath, ["--test", outFile], { stdio: "inherit" });
process.exit(result.status ?? 1);
