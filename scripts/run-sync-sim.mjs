// Bundles scripts/sync-sim.ts (which drives the real server and client engines
// over a simulated network) and runs it in Node.
//
// Rapier's ES module imports its .wasm file directly, which Node cannot do, so
// we swap in a loader that instantiates the wasm from disk.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rapierDir = path.join(root, "node_modules/@dimforge/rapier2d");
const outfile = path.join(root, "node_modules/.cache/sync-sim/sync-sim.mjs");

const rapierWasmLoader = {
  name: "rapier-wasm-loader",
  setup(b) {
    b.onLoad({ filter: /rapier_wasm2d\.js$/ }, () => ({
      resolveDir: rapierDir,
      contents: `
        import * as bg from "./rapier_wasm2d_bg.js";
        import { readFileSync } from "node:fs";
        const module = new WebAssembly.Module(readFileSync(${JSON.stringify(path.join(rapierDir, "rapier_wasm2d_bg.wasm"))}));
        const instance = new WebAssembly.Instance(module, { "./rapier_wasm2d_bg.js": bg });
        bg.__wbg_set_wasm(instance.exports);
        export * from "./rapier_wasm2d_bg.js";
      `,
    }));
  },
};

await build({
  entryPoints: [path.join(root, "scripts/sync-sim.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  plugins: [rapierWasmLoader],
  logLevel: "warning",
  // Rapier's package.json "sideEffects" list makes esbuild drop the wasm setup.
  ignoreAnnotations: true,
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});

const result = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status ?? 1);
