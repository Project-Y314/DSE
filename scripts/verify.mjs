/**
 * Post-build verification for both store folders:
 *  - manifests parse and every referenced file exists
 *  - MV3 permissions / MAIN+ISOLATED content scripts are intact
 *  - bundles are self-contained IIFEs (no ESM import/export)
 *  - icons are valid PNGs
 *  - parser smoke tests for VTT / SRT / TTML / YouTube timedtext
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { DOMParser } from "@xmldom/xmldom";

// The TTML parser relies on DOMParser, which is available in an extension
// page but not in Node. Inject a spec-compatible XML parser for the smoke
// assertions below; the production bundle still uses the browser's parser.
globalThis.DOMParser = DOMParser;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distRoot = join(root, "dist");
let failures = 0;

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function verifyBuild(browser) {
  const dist = join(distRoot, browser);
  const prefix = `[${browser}]`;
  console.log(`\n${prefix} Manifest & bundle`);

  const manifestPath = join(dist, "manifest.json");
  check(`${prefix} manifest.json exists`, existsSync(manifestPath));
  if (!existsSync(manifestPath)) return;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  check(`${prefix} manifest_version is 3`, manifest.manifest_version === 3);
  check(
    `${prefix} permissions are storage + activeTab + scripting`,
    JSON.stringify(manifest.permissions) === JSON.stringify(["storage", "activeTab", "scripting"]),
  );
  check(`${prefix} host_permissions includes <all_urls>`, manifest.host_permissions?.includes("<all_urls>"));

  const scripts = manifest.content_scripts ?? [];
  const mainScript = scripts.find((script) => script.world === "MAIN");
  const isolatedScript = scripts.find((script) => script.world === "ISOLATED");
  check(`${prefix} MAIN-world interceptor registered`, Boolean(mainScript));
  check(`${prefix} ISOLATED-world renderer registered`, Boolean(isolatedScript));
  check(`${prefix} MAIN runs at document_start`, mainScript?.run_at === "document_start");
  check(`${prefix} renderer runs at document_idle`, isolatedScript?.run_at === "document_idle");
  check(`${prefix} all content scripts use all_frames`, scripts.every((script) => script.all_frames === true));

  for (const script of scripts) {
    for (const file of script.js ?? []) {
      check(`${prefix} content script file ${file}`, existsSync(join(dist, file)));
    }
  }

  if (manifest.action?.default_popup) {
    check(`${prefix} popup html exists`, existsSync(join(dist, manifest.action.default_popup)));
    check(`${prefix} popup css exists`, existsSync(join(dist, "popup", "popup.css")));
  }

  for (const icon of Object.values(manifest.icons ?? {})) {
    const iconPath = join(dist, icon);
    check(`${prefix} icon ${icon}`, existsSync(iconPath));
    if (existsSync(iconPath)) {
      const bytes = readFileSync(iconPath);
      check(
        `${prefix} icon ${icon} PNG signature`,
        bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      );
    }
  }

  for (const file of ["inject.js", "content.js", "popup/popup.js"]) {
    const path = join(dist, file);
    check(`${prefix} ${file} exists`, existsSync(path));
    if (!existsSync(path)) continue;
    const source = readFileSync(path, "utf8");
    check(`${prefix} ${file} is not empty`, source.length > 1000);
    check(`${prefix} ${file} has no bare ESM imports`, !/^\s*import\s/m.test(source));
    check(`${prefix} ${file} has no export statements`, !/^\s*export\s/m.test(source));
  }

  if (browser === "chromium") {
    check("Chromium manifest has no Firefox settings", !manifest.browser_specific_settings);
  } else {
    check("Firefox manifest has a Gecko ID", Boolean(manifest.browser_specific_settings?.gecko?.id));
    check("Firefox manifest requires Firefox 140+", manifest.browser_specific_settings?.gecko?.strict_min_version === "140.0");
    check("Firefox manifest declares no data collection", manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required?.includes("none"));
    check("Firefox manifest does not use a Chrome service worker", !manifest.background?.service_worker);
  }
}

for (const browser of ["chromium", "firefox"]) verifyBuild(browser);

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

const ttml = parser.parseTTML(
  `<?xml version="1.0"?>
<tt xmlns="http://www.w3.org/ns/ttml"><body><div>
  <p begin="00:00:01.500" end="00:00:04.000">Hallo <span>Welt</span><br/>zweite Zeile</p>
</div></body></tt>`,
);
check("TTML cue count", ttml.length === 1, `got ${ttml.length}`);
check("TTML text", ttml[0]?.text === "Hallo Welt\nzweite Zeile", JSON.stringify(ttml[0]?.text));
check("TTML timing", ttml[0]?.start === 1.5 && ttml[0]?.end === 4, JSON.stringify(ttml[0]));

const ttmlRates = parser.parseTTML(
  `<?xml version="1.0"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter"
    ttp:frameRate="30" ttp:tickRate="1000">
  <body><div>
    <p begin="00:00:01:15" end="00:00:02:00">Frame cue</p>
    <p begin="2500t" end="3500t">Tick cue</p>
  </div></body>
</tt>`,
);
check("TTML frame-based clock", ttmlRates[0]?.start === 1.5 && ttmlRates[0]?.end === 2, JSON.stringify(ttmlRates[0]));
check("TTML tick rate", ttmlRates[1]?.start === 2.5 && ttmlRates[1]?.end === 3.5, JSON.stringify(ttmlRates[1]));

const srv3 = parser.parseTTML(
  `<?xml version="1.0"?><timedtext><body><p t="1500" d="2500"><s>Bonjour</s><s> monde</s></p></body></timedtext>`,
);
check("YouTube srv3 milliseconds", srv3[0]?.start === 1.5 && srv3[0]?.end === 4, JSON.stringify(srv3[0]));
check("YouTube srv3 text", srv3[0]?.text === "Bonjour monde", JSON.stringify(srv3[0]?.text));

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
console.log("\nAll verification checks passed for Chromium and Firefox builds.");
