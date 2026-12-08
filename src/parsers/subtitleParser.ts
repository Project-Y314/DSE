/**
 * Unified subtitle parsing for WebVTT, SubRip (SRT), TTML/DFXP and the
 * YouTube `timedtext` JSON/XML flavours.
 *
 * Every parser normalises into Cue[] where timestamps are seconds and `text`
 * retains line breaks but has HTML / ASS styling tags stripped.
 */

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export type SubtitleFormat = "vtt" | "srt" | "ttml" | "youtube-json" | "unknown";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
};

function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITY_MAP[name.toLowerCase()] ?? m);
}

/**
 * Removes HTML-ish tags and ASS override blocks while keeping intended line
 * breaks. Cue text is later rendered with textContent, but stripping keeps the
 * popup preview and the overlay clean.
 */
export function stripFormatting(input: string): string {
  const withBreaks = input
    .replace(/\r\n?/g, "\n")
    .replace(/\\N/gi, "\n") // ASS hard line break
    .replace(/\\n/gi, "\n") // ASS soft line break (approximation)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "") // <i>, <b>, <font ...>, <c.x>, <v Bob>, <00:00:01.000>
    .replace(/<[^>]*>/g, "") // any remaining angle bracket tag
    .replace(/\{\\[^}]*\}/g, "") // ASS override blocks: {\an8}{\pos(1,2)}
    .replace(/\{[^}]*\}/g, "") // stray brace blocks
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return decodeEntities(withBreaks);
}

/**
 * Parse `hh:mm:ss.mmm`, `mm:ss.mmm`, `ss`, `1.5s`, `1500ms`, `1500t` or
 * `hh:mm:ss:ff`. TTML documents can override the frame and tick rates; the
 * defaults match the TTML specification.
 */
export function parseTimecode(raw: string, frameRate = 25, tickRate = 1): number {
  const value = raw.trim().replace(",", ".");
  if (!value) return NaN;

  const offset = /^([+-]?\d+(?:\.\d+)?)(h|m|s|ms|f|t)$/i.exec(value);
  if (offset) {
    const amount = Number.parseFloat(offset[1] ?? "0");
    switch ((offset[2] ?? "s").toLowerCase()) {
      case "h":
        return amount * 3600;
      case "m":
        return amount * 60;
      case "ms":
        return amount / 1000;
      case "f":
        return amount / frameRate;
      case "t":
        return amount / tickRate;
      case "s":
      default:
        return amount;
    }
  }

  const parts = value.split(":").map((part) => part.trim());
  if (parts.length === 4) {
    // TTML frame-based clock: hh:mm:ss:ff
    const [h, m, s, f] = parts;
    return (
      Number(h) * 3600 +
      Number(m) * 60 +
      Number(s) +
      Number(f) / frameRate
    );
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    return Number(h) * 3600 + Number(m) * 60 + Number(s);
  }
  if (parts.length === 2) {
    const [m, s] = parts;
    return Number(m) * 60 + Number(s);
  }

  const plain = Number.parseFloat(value);
  return Number.isFinite(plain) ? plain : NaN;
}

function normaliseCues(cues: Cue[]): Cue[] {
  return cues
    .filter((cue) => cue.text.length > 0)
    .filter((cue) => Number.isFinite(cue.start) && Number.isFinite(cue.end))
    .map((cue) => ({
      start: Math.max(0, cue.start),
      end: Math.max(cue.start, cue.end),
      text: cue.text,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/* -------------------------------------------------------------------------- */
/* Format detection                                                           */
/* -------------------------------------------------------------------------- */

export function detectSubtitleFormat(
  text: string,
  contentType = "",
  url = "",
): SubtitleFormat {
  const ct = contentType.toLowerCase();
  const href = url.toLowerCase();
  const body = text.replace(/^\uFEFF/, "").trimStart();

  if (body.startsWith("WEBVTT")) return "vtt";
  if (body.startsWith("{") && /"events"\s*:/.test(body.slice(0, 512))) return "youtube-json";
  if (body.startsWith("<?xml") || body.startsWith("<tt") || body.includes("<tt ")) {
    if (/<tt[\s>]|<ttml[\s>]|<p\s|<text\s|<body\s/i.test(body.slice(0, 2048))) {
      return "ttml";
    }
  }

  if (ct.includes("text/vtt") || ct.includes("application/vtt") || href.includes(".vtt")) {
    return "vtt";
  }
  if (ct.includes("subrip") || ct.includes("text/srt") || href.includes(".srt")) {
    return "srt";
  }
  if (
    ct.includes("ttml") ||
    ct.includes("dfxp") ||
    href.includes(".ttml") ||
    href.includes(".dfxp")
  ) {
    return "ttml";
  }
  if (ct.includes("json") && (href.includes("timedtext") || href.includes("fmt=json3"))) {
    return "youtube-json";
  }

  // Content sniffing fallbacks for text/plain responses.
  if (/\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d{3}/.test(body)) {
    return "srt";
  }
  if (/^\d+\s*\n\s*\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->/m.test(body)) {
    return "srt";
  }
  if (/-->\s*\d{2}:\d{2}[.:]\d{2}/.test(body)) {
    return "vtt";
  }

  return "unknown";
}

/* -------------------------------------------------------------------------- */
/* WebVTT                                                                     */
/* -------------------------------------------------------------------------- */

export function parseWebVTT(input: string): Cue[] {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = text.split(/\n{2,}/);
  const cues: Cue[] = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    const first = (lines[0] ?? "").trim();
    if (
      first.length === 0 ||
      /^WEBVTT\b/i.test(first) ||
      /^NOTE\b/i.test(first) ||
      /^STYLE\b/i.test(first) ||
      /^REGION\b/i.test(first)
    ) {
      continue;
    }

    const timingIndex = lines.findIndex((line) => line.includes("-->"));
    if (timingIndex < 0) continue;

    const timing = lines[timingIndex] ?? "";
    const match = /^\s*([^\s]+)\s*-->\s*([^\s]+)/.exec(timing);
    if (!match) continue;

    const start = parseTimecode(match[1] ?? "");
    let end = parseTimecode(match[2] ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end < start) end = start + 2;

    const textLines = lines.slice(timingIndex + 1);
    const cueText = stripFormatting(textLines.join("\n"));
    if (cueText) cues.push({ start, end, text: cueText });
  }

  return normaliseCues(cues);
}

/* -------------------------------------------------------------------------- */
/* SubRip (SRT)                                                               */
/* -------------------------------------------------------------------------- */

export function parseSRT(input: string): Cue[] {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const cues: Cue[] = [];

  for (let i = 0; i < lines.length; i++) {
    const timing = lines[i] ?? "";
    const match = /^\s*([^\s]+)\s*-->\s*([^\s]+)/.exec(timing);
    if (!match) continue;

    const start = parseTimecode(match[1] ?? "");
    let end = parseTimecode(match[2] ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

    // SRT does not need blank lines between cues; stop at the next timing
    // line instead of relying on block separators. A numeric line directly
    // followed by a timing line is the next cue's index, not cue text.
    const textLines: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (/^\s*\S+\s*-->\s*\S+/.test(line)) break;
      if (/^\s*\d+\s*$/.test(line)) {
        let k = j + 1;
        while (k < lines.length && (lines[k] ?? "").trim() === "") k++;
        if (/^\s*\S+\s*-->\s*\S+/.test(lines[k] ?? "")) break;
      }
      textLines.push(line);
    }
    while (textLines.length > 0 && (textLines[0] ?? "").trim() === "") {
      textLines.shift();
    }
    while (textLines.length > 0 && (textLines[textLines.length - 1] ?? "").trim() === "") {
      textLines.pop();
    }

    const cueText = stripFormatting(textLines.join("\n"));
    if (cueText) {
      cues.push({ start, end: end < start ? start + 2 : end, text: cueText });
    }
    i = j - 1;
  }

  return normaliseCues(cues);
}

/* -------------------------------------------------------------------------- */
/* TTML / DFXP / YouTube XML                                                  */
/* -------------------------------------------------------------------------- */

function extractXmlText(node: Element): string {
  let output = "";
  const walk = (parent: Node): void => {
    // Indexed traversal works with both the browser NodeList and the XML
    // implementation used by the Node test harness.
    for (let i = 0; i < parent.childNodes.length; i++) {
      const child = parent.childNodes.item(i);
      if (!child) continue;
      if (child.nodeType === 3) {
        output += child.nodeValue ?? "";
      } else if (child.nodeType === 1) {
        const element = child as Element;
        const name = element.localName?.toLowerCase() ?? element.tagName.toLowerCase();
        if (name === "br") {
          output += "\n";
        } else {
          walk(element);
          if (name === "p" || name === "div") output += "\n";
        }
      }
    }
  };
  walk(node);
  return output;
}

interface TimingRates {
  frameRate: number;
  tickRate: number;
}

function readTimingRates(doc: Document): TimingRates {
  const root = doc.documentElement;
  const parameter = (name: string): string => {
    const qualified = root.getAttribute(`ttp:${name}`);
    if (qualified !== null) return qualified;
    try {
      return root.getAttributeNS("http://www.w3.org/ns/ttml#parameter", name) ?? "";
    } catch {
      return "";
    }
  };
  const positive = (raw: string, fallback: number): number => {
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };

  const subFrameRate = positive(parameter("subFrameRate"), 1);
  let frameRate = positive(parameter("frameRate"), 25);

  // frameRateMultiplier is two integers: numerator and denominator.
  const multiplier = parameter("frameRateMultiplier").trim().split(/\s+/);
  if (multiplier.length === 2) {
    const numerator = Number(multiplier[0]);
    const denominator = Number(multiplier[1]);
    if (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0) {
      frameRate *= numerator / denominator;
    }
  }

  return {
    frameRate,
    tickRate: positive(parameter("tickRate"), frameRate * subFrameRate),
  };
}

export function parseTTML(input: string): Cue[] {
  const text = input.replace(/^\uFEFF/, "");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return [];
  const rates = readTimingRates(doc);

  const elements: Element[] = [];
  // TTML uses <p>; YouTube srv1 XML uses <text start dur>.
  for (const tag of ["p", "text"]) {
    const found = doc.getElementsByTagName(tag);
    for (let i = 0; i < found.length; i++) {
      const element = found.item(i);
      if (element) elements.push(element);
    }
  }

  const cues: Cue[] = [];
  for (const element of elements) {
    let start = NaN;
    let end = NaN;

    // YouTube srv3 uses <p t="123000" d="2000"> with millisecond values.
    const ytStart = element.getAttribute("t");
    if (ytStart !== null) {
      start = Number(ytStart) / 1000;
      const ytDuration = Number(element.getAttribute("d"));
      end = start + (Number.isFinite(ytDuration) && ytDuration > 0 ? ytDuration / 1000 : 2);
    } else {
      // TTML/DFXP uses begin/end in clock or offset time. YouTube srv1
      // uses start/dur in seconds.
      const beginRaw = element.getAttribute("begin") ?? element.getAttribute("start");
      if (!beginRaw) continue;
      start = parseTimecode(beginRaw, rates.frameRate, rates.tickRate);
      const endRaw = element.getAttribute("end") ?? element.getAttribute("stop");
      end = endRaw ? parseTimecode(endRaw, rates.frameRate, rates.tickRate) : NaN;
      if (!Number.isFinite(end)) {
        const dur = parseTimecode(
          element.getAttribute("dur") ?? "",
          rates.frameRate,
          rates.tickRate,
        );
        end = start + (Number.isFinite(dur) && dur > 0 ? dur : 2);
      }
    }

    if (!Number.isFinite(start)) continue;
    if (!Number.isFinite(end) || end < start) end = start + 2;

    const cueText = stripFormatting(extractXmlText(element));
    if (cueText) cues.push({ start, end, text: cueText });
  }

  return normaliseCues(cues);
}

/* -------------------------------------------------------------------------- */
/* YouTube timedtext JSON (fmt=json3)                                         */
/* -------------------------------------------------------------------------- */

interface YouTubeSegment {
  utf8?: string;
}

interface YouTubeEvent {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: YouTubeSegment[];
}

export function parseYouTubeTimedTextJson(input: string): Cue[] {
  let payload: { events?: YouTubeEvent[] };
  try {
    payload = JSON.parse(input) as { events?: YouTubeEvent[] };
  } catch {
    return [];
  }
  if (!Array.isArray(payload.events)) return [];

  const cues: Cue[] = [];
  for (const event of payload.events) {
    if (typeof event.tStartMs !== "number") continue;
    const rawText = (event.segs ?? [])
      .map((segment) => segment.utf8 ?? "")
      .join("");
    const cueText = stripFormatting(rawText.replace(/\n/g, "\n"));
    if (!cueText) continue;

    const start = event.tStartMs / 1000;
    const duration =
      typeof event.dDurationMs === "number" && event.dDurationMs > 0
        ? event.dDurationMs / 1000
        : 2;
    cues.push({ start, end: start + duration, text: cueText });
  }

  return normaliseCues(cues);
}

/* -------------------------------------------------------------------------- */
/* Public entry point                                                         */
/* -------------------------------------------------------------------------- */

export function parseSubtitles(
  raw: string,
  contentType = "",
  url = "",
): Cue[] {
  if (!raw || !raw.trim()) return [];

  const format = detectSubtitleFormat(raw, contentType, url);
  switch (format) {
    case "vtt":
      return parseWebVTT(raw);
    case "srt":
      return parseSRT(raw);
    case "ttml":
      return parseTTML(raw);
    case "youtube-json":
      return parseYouTubeTimedTextJson(raw);
    case "unknown": {
      // Last-resort sniffing so unusual text/plain responses still work.
      if (raw.trimStart().startsWith("{")) return parseYouTubeTimedTextJson(raw);
      if (raw.trimStart().startsWith("<")) return parseTTML(raw);
      const vtt = parseWebVTT(raw);
      if (vtt.length > 0) return vtt;
      return parseSRT(raw);
    }
  }
}
