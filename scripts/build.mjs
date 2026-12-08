/**
 * Production build for both extension stores:
 *  1. Clean dist/
 *  2. Build inject/content/popup IIFE bundles once per browser target
 *  3. Copy the matching MV3 manifest, popup assets and PNG icons
 *
 * Outputs:
 *   dist/chromium  → load in chrome://extensions or upload the ZIP
 *   dist/firefox   → load as a temporary add-on in about:debugging
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, copyFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distRoot = join(root, "dist");
const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");

if (!existsSync(viteBin)) {
  console.error("Vite is not installed. Run `npm install` first.");
  process.exit(1);
}

rmSync(distRoot, { recursive: true, force: true });
mkdirSync(distRoot, { recursive: true });

const browsers = ["chromium", "firefox"];
const targets = ["inject", "content", "popup"];

for (const browser of browsers) {
  const outDir = join(distRoot, browser);
  mkdirSync(outDir, { recursive: true });

  for (const target of targets) {
    console.log(`\n▶ [${browser}] Building ${target}.js …`);
    execFileSync(process.execPath, [viteBin, "build"], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, BUILD_TARGET: target, BUILD_BROWSER: browser },
    });
  }

  console.log(`\n▶ [${browser}] Copying extension assets …`);
  mkdirSync(join(outDir, "popup"), { recursive: true });
  mkdirSync(join(outDir, "icons"), { recursive: true });
  copyFileSync(
    join(root, browser === "firefox" ? "manifest.firefox.json" : "manifest.json"),
    join(outDir, "manifest.json"),
  );
  copyFileSync(join(root, "src", "popup", "popup.html"), join(outDir, "popup", "popup.html"));
  copyFileSync(join(root, "src", "popup", "popup.css"), join(outDir, "popup", "popup.css"));

  console.log(`✅ [${browser}] bundles and assets copied: ${outDir}`);
}

/* -------------------------------------------------------------------------- */
/* Minimal deterministic PNG writer (no native dependencies)                  */
/* -------------------------------------------------------------------------- */

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function makeIconPng(size) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const background = [15, 17, 21, 255];
  const primary = [232, 236, 245, 255];
  const secondary = [124, 138, 165, 255];
  const accent = [77, 125, 255, 255];
  const rowLength = size * 4 + 1;
  const raw = Buffer.alloc(rowLength * size);

  for (let y = 0; y < size; y++) {
    const row = y * rowLength;
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const ny = y / size;
      const inPrimaryBar = nx >= 0.16 && nx <= 0.84 && ny >= 0.38 && ny <= 0.47;
      const inSecondaryBar = nx >= 0.22 && nx <= 0.78 && ny >= 0.56 && ny <= 0.64;
      const dx = nx - 0.5;
      const dy = ny - 0.76;
      const inAccentDot = dx * dx + dy * dy <= 0.055 * 0.055;

      let colour = background;
      if (inPrimaryBar) colour = primary;
      else if (inSecondaryBar) colour = secondary;
      else if (inAccentDot) colour = accent;

      const offset = row + 1 + x * 4;
      raw[offset] = colour[0];
      raw[offset + 1] = colour[1];
      raw[offset + 2] = colour[2];
      raw[offset + 3] = colour[3];
    }
  }

  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const browser of browsers) {
  const iconDir = join(distRoot, browser, "icons");
  mkdirSync(iconDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    writeFileSync(join(iconDir, `icon${size}.png`), makeIconPng(size));
  }
}

console.log("\n✅ Both store builds are ready in dist/chromium and dist/firefox.");
