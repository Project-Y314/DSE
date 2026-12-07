/**
 * Post-build verification:
 *  - manifest JSON parses and every referenced file exists
 *  - content-script bundles are self-contained (no ESM import/export statements)
 *  - icons have a valid PNG signature
 *  - parser smoke tests against representative VTT / SRT / YouTube JSON
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");
let failures = 0;

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

console.log("\nManifest");
const manifestPath = join(dist, "manifest.json");
check("manifest.json exists", existsSync(manifestPath));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
check("manifest_version is 3", manifest.manifest_version === 3);
check("permissions present", JSON.stringify(manifest.permissions) === JSON.stringify(["storage", "activeTab", "scripting"]));
check("host_permissions includes <all_urls>", manifest.host_permissions?.includes("<all_urls>"));

for (const script of manifest.content_scripts ?? []) {
  for (const file of script.js ?? []) {
    check(`content script file ${file}`, existsSync(join(dist, file)));
  }
  check(`content script all_frames (${script.run_at})`, script.all_frames === true);
}
if (manifest.action?.default_popup) {
  check("popup html exists", existsSync(join(dist, manifest.action.default_popup)));
}
for (const icon of Object.values(manifest.icons ?? {})) {
  check(`icon ${icon}`, existsSync(join(dist, icon)));
}

console.log("\nContent script bundles");
for (const file of ["inject.js", "content.js", "popup/popup.js"]) {
  const source = readFileSync(join(dist, file), "utf8");
  check(`${file} is not empty`, source.length > 1000);
  check(`${file} has no bare ESM imports`, !/^\s*import\s/m.test(source));
  check(`${file} has no export statements`, !/^\s*export\s/m.test(source));
}

console.log("\nIcons");
for (const size of [16, 48, 128]) {
  const bytes = readFileSync(join(dist, "icons", `icon${size}.png`));
  check(
    `icon${size}.png signature`,
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  );
}

console.log("\nParser smoke tests");
const parserOut = join(root, "dist", ".parser-test.mjs");
await build({
  entryPoints: [join(root, "src", "parsers", "subtitleParser.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  outfile: parserOut,
  logLevel: "silent",
});
const parser = await import(pathToFileURL(parserOut).href);
rmSync(parserOut, { force: true });

const vtt = parser.parseSubtitles(
  `WEBVTT

1
00:00:01.000 --> 00:00:03.500 align:middle
<v Bob>Hello <i>world</i>!

00:00:04.000 --> 00:00:06.000
Second
line`,
  "text/vtt",
  "x.vtt",
);
check("VTT cue count", vtt.length === 2, `got ${vtt.length}`);
check("VTT strips tags + keeps speaker text", vtt[0]?.text === "Hello world!", JSON.stringify(vtt[0]));
check("VTT preserves line breaks", vtt[1]?.text === "Second\nline", JSON.stringify(vtt[1]?.text));
check("VTT timing", Math.abs((vtt[0]?.start ?? 0) - 1) < 1e-6 && Math.abs((vtt[0]?.end ?? 0) - 3.5) < 1e-6);

const srt = parser.parseSRT(
  `1
00:00:02,000 --> 00:00:04,000
{\\an8}<b>Uno</b>

2
00:00:05,000 --> 00:00:07,000
Dos
líneas`,
);
check("SRT cue count", srt.length === 2, `got ${srt.length}`);
check("SRT strips ASS/HTML", srt[0]?.text === "Uno", JSON.stringify(srt[0]));
check("SRT keeps newlines", srt[1]?.text === "Dos\nlíneas", JSON.stringify(srt[1]?.text));

const ytJson = parser.parseYouTubeTimedTextJson(
  JSON.stringify({
    events: [
      { tStartMs: 1200, dDurationMs: 2300, segs: [{ utf8: "Hola" }, { utf8: " mundo" }] },
      { tStartMs: 4000, dDurationMs: 1500, segs: [{ utf8: "\n" }] },
      { tStartMs: 5000, dDurationMs: 1000, segs: [{ utf8: "Adiós" }] },
    ],
  }),
);
check("YouTube JSON cue count", ytJson.length === 2, `got ${ytJson.length}`);
check("YouTube JSON text", ytJson[0]?.text === "Hola mundo", JSON.stringify(ytJson[0]));

const srtNoBlanks = parser.parseSubtitles(
  `1
00:00:01,000 --> 00:00:02,000
One
2
00:00:03,000 --> 00:00:04,000
Two`,
  "text/plain",
  "x.srt",
);
check("SRT without blank separators", srtNoBlanks.length === 2, `got ${srtNoBlanks.length}`);

if (failures > 0) {
  console.error(`\n${failures} verification check(s) failed.`);
  process.exit(1);
}
console.log("\nAll verification checks passed.");
