import { defineConfig } from "vite";
import { resolve } from "node:path";

/**
 * Three separate IIFE bundles are produced because extension content scripts
 * cannot be ES modules. `scripts/build.mjs` invokes Vite once per target and
 * per store build (BUILD_BROWSER=chromium|firefox), then copies the matching
 * manifest and popup assets into dist/<browser>/.
 */
const TARGETS = {
  inject: {
    entry: "src/inject.ts",
    name: "DualSubInject",
    fileName: "inject.js",
  },
  content: {
    entry: "src/content.ts",
    name: "DualSubContent",
    fileName: "content.js",
  },
  popup: {
    entry: "src/popup/popup.ts",
    name: "DualSubPopup",
    fileName: "popup/popup.js",
  },
} as const;

type TargetName = keyof typeof TARGETS;
type BrowserName = "chromium" | "firefox";

export default defineConfig(() => {
  const target = (process.env.BUILD_TARGET ?? "content") as TargetName;
  const browser = (process.env.BUILD_BROWSER ?? "chromium") as BrowserName;
  const config = TARGETS[target] ?? TARGETS.content;

  return {
    publicDir: false,
    build: {
      outDir: `dist/${browser === "firefox" ? "firefox" : "chromium"}`,
      emptyOutDir: false,
      target: browser === "firefox" ? "firefox128" : "chrome111",
      minify: "esbuild",
      sourcemap: false,
      lib: {
        entry: resolve(process.cwd(), config.entry),
        name: config.name,
        formats: ["iife"],
        fileName: () => config.fileName,
      },
      rollupOptions: {
        output: {
          extend: true,
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
  };
});
