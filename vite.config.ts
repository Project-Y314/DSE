import { defineConfig } from "vite";
import { resolve } from "node:path";

/**
 * Three separate IIFE bundles are produced because Chrome content scripts
 * cannot be ES modules. `scripts/build.mjs` invokes Vite once per target with
 * BUILD_TARGET set, then copies the static manifest/popup assets into dist/.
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

export default defineConfig(() => {
  const target = (process.env.BUILD_TARGET ?? "content") as TargetName;
  const config = TARGETS[target] ?? TARGETS.content;

  return {
    publicDir: false,
    build: {
      outDir: "dist",
      emptyOutDir: false,
      target: "chrome111",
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
