/**
 * MAIN-world network & DOM interceptor.
 *
 * Runs at document_start in every frame before page players initialise.
 * Wraps fetch/XHR non-destructively, captures subtitle payloads, buffers them
 * and broadcasts them to the ISOLATED content script via window.postMessage.
 */
import {
  CONTENT_READY_MESSAGE,
  TRACK_CAPTURED_MESSAGE,
  type CapturedTrackMessage,
} from "./types";

const SUBTITLE_EXTENSION_RE = /\.(vtt|srt|ttml|dfxp|srv[123])(?:$|[?#])/i;
const SUBTITLE_CONTENT_TYPE_RE =
  /^(text\/vtt|application\/vtt(\+xml)?|text\/srt|application\/(x-)?subrip|application\/ttml\+xml|text\/ttml|application\/dfxp\+xml|application\/x-ttml)$/i;
const SUBTITLE_QUERY_RE =
  /[?&](fmt|format|sub_format|subformat)=(vtt|srt|ttml|dfxp|srv[123]|json3|json)\b/i;
const TIMEDTEXT_RE = /\/(api\/)?timedtext\b/i;

const LANGUAGE_CODES = new Set(
  (
    "en,es,fr,de,it,pt,pt-br,ru,uk,ja,ko,zh,zh-cn,zh-tw,ar,he,hi,bn,ta,te,ml,kn,mr,gu,pa,ur," +
    "tr,pl,nl,sv,da,fi,no,nb,nn,cs,sk,sl,hr,sr,bs,ro,hu,bg,el,ca,eu,gl,cy,ga,is,et,lv,lt,vi," +
    "th,id,ms,fil,tl,fa,sw,am,af,sq,mk,be,ka,hy,az,kk,uz,km,lo,my,ne,si,mn"
  ).split(","),
);

const LANGUAGE_NAME_TO_CODE: Record<string, string> = {
  english: "en",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  "brazilian portuguese": "pt-br",
  russian: "ru",
  japanese: "ja",
  korean: "ko",
  chinese: "zh",
  arabic: "ar",
  hindi: "hi",
  turkish: "tr",
  polish: "pl",
  dutch: "nl",
  swedish: "sv",
  danish: "da",
  finnish: "fi",
  norwegian: "no",
  czech: "cs",
  greek: "el",
  hebrew: "he",
  thai: "th",
  vietnamese: "vi",
  indonesian: "id",
  malay: "ms",
  ukrainian: "uk",
  romanian: "ro",
  hungarian: "hu",
  bulgarian: "bg",
  croatian: "hr",
  serbian: "sr",
  catalan: "ca",
};

function normaliseLanguage(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/^a\./, "") // YouTube timedtext sometimes prefixes a.
    .replace(/^\.+|\.+$/g, "");
  if (!cleaned) return "";
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(cleaned)) return cleaned;
  return "";
}

export function guessLanguage(url: string, label = ""): string {
  try {
    const parsed = new URL(url, location.href);
    for (const key of ["lang", "language", "tlang", "srclang", "hl", "v"]) {
      const raw = parsed.searchParams.get(key);
      if (!raw) continue;
      const code = normaliseLanguage(raw);
      if (code) return code;
    }
  } catch {
    // Relative or malformed URL: fall through to filename heuristics.
  }

  if (label) {
    const lower = label.trim().toLowerCase();
    if (LANGUAGE_CODES.has(lower)) return normaliseLanguage(lower);
    if (LANGUAGE_NAME_TO_CODE[lower]) return LANGUAGE_NAME_TO_CODE[lower];
    const code = normaliseLanguage(lower);
    if (code) return code;
    // "English (US)" / "Spanish - Latin America"
    const words = lower.split(/[\s(/,;]+/).filter(Boolean);
    for (const word of words) {
      if (LANGUAGE_CODES.has(word)) return normaliseLanguage(word);
      if (LANGUAGE_NAME_TO_CODE[word]) return LANGUAGE_NAME_TO_CODE[word];
    }
  }

  let pathname = url.split(/[?#]/)[0] ?? "";
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep raw pathname.
  }

  const basename = pathname.split("/").pop() ?? "";
  const fileParts = basename.split(".");
  if (fileParts.length >= 2) {
    // my.movie.en.srt -> "en"
    const candidate = fileParts[fileParts.length - 2] ?? "";
    if (LANGUAGE_CODES.has(candidate.toLowerCase())) {
      return normaliseLanguage(candidate);
    }
  }

  const segments = pathname.split("/");
  for (let i = segments.length - 2; i >= 0; i--) {
    const candidate = segments[i] ?? "";
    if (LANGUAGE_CODES.has(candidate.toLowerCase())) {
      return normaliseLanguage(candidate);
    }
  }

  return "";
}

function isSubtitleUrl(url: string): boolean {
  return (
    SUBTITLE_EXTENSION_RE.test(url) ||
    SUBTITLE_QUERY_RE.test(url) ||
    TIMEDTEXT_RE.test(url)
  );
}

function isSubtitleContentType(contentType: string): boolean {
  const base = contentType.split(";")[0]?.trim() ?? "";
  return SUBTITLE_CONTENT_TYPE_RE.test(base);
}

function shouldCapture(url: string, contentType: string): boolean {
  if (!url) return false;
  return isSubtitleUrl(url) || isSubtitleContentType(contentType);
}

/* -------------------------------------------------------------------------- */
/* Capture buffer + broadcast                                                 */
/* -------------------------------------------------------------------------- */

const MAX_BUFFER = 200;
// Subtitle payloads are text; anything this large is either not subtitles or
// an attempt to exhaust the renderer. Local uploads are capped at 3 MB.
const MAX_CAPTURE_CHARS = 6 * 1024 * 1024;
const buffer: CapturedTrackMessage[] = [];
const seen = new Set<string>();

function messageKey(message: CapturedTrackMessage): string {
  return `${message.url}|${message.rawText.length}|${message.langGuess}`;
}

function publish(
  url: string,
  contentType: string,
  rawText: string,
  label?: string,
  source: CapturedTrackMessage["source"] = "network",
  headerLang = "",
): void {
  if (!rawText.trim() || rawText.length > MAX_CAPTURE_CHARS) return;
  const langGuess = guessLanguage(url, label) || normaliseLanguage(headerLang);
  const message: CapturedTrackMessage = {
    type: TRACK_CAPTURED_MESSAGE,
    url,
    contentType,
    rawText,
    langGuess,
    label,
    source,
  };
  const key = messageKey(message);
  if (seen.has(key)) return;
  seen.add(key);

  buffer.push(message);
  if (buffer.length > MAX_BUFFER) {
    const evicted = buffer.shift();
    if (evicted) seen.delete(messageKey(evicted));
  }

  try {
    window.postMessage(message, "*");
  } catch {
    // Ignore structured-clone edge cases; the buffer still serves late joiners.
  }
}

// The isolated-world content script asks for a replay once it is ready.
window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as { type?: string } | null;
  if (!data || data.type !== CONTENT_READY_MESSAGE) return;
  for (const message of buffer) {
    try {
      window.postMessage(message, "*");
    } catch {
      // Ignore.
    }
  }
});

/* -------------------------------------------------------------------------- */
/* fetch interception                                                         */
/* -------------------------------------------------------------------------- */

const nativeFetch = window.fetch.bind(window);

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof Request !== "undefined" && input instanceof Request) return input.url;
  return String(input);
}

function inspectResponse(url: string, response: Response): void {
  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (!shouldCapture(url, contentType)) return;
    if (response.type === "opaque" || response.type === "opaqueredirect") return;
    const headerLang = response.headers.get("content-language") ?? "";
    const clone = response.clone();
    void clone
      .text()
      .then((text) => publish(url, contentType, text, undefined, "network", headerLang))
      .catch(() => {
        // Non-text or aborted response: ignore.
      });
  } catch {
    // Never let interception break page behaviour.
  }
}

window.fetch = function dualSubFetch(
  this: unknown,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = requestUrl(input);
  const result = nativeFetch(input as RequestInfo, init);
  return result.then((response) => {
    inspectResponse(url || response.url, response);
    return response;
  });
};

/* -------------------------------------------------------------------------- */
/* XMLHttpRequest interception                                                */
/* -------------------------------------------------------------------------- */

interface PatchedXhr extends XMLHttpRequest {
  __dualsubUrl?: string;
  __dualsubHooked?: boolean;
}

interface PatchedXhrPrototype {
  open: (...args: unknown[]) => void;
  send: (...args: unknown[]) => void;
}

const xhrProto = XMLHttpRequest.prototype as unknown as PatchedXhrPrototype;
const nativeOpen = XMLHttpRequest.prototype.open;
const nativeSend = XMLHttpRequest.prototype.send;

xhrProto.open = function dualSubOpen(this: PatchedXhr, ...args: unknown[]): void {
  this.__dualsubUrl = String(args[1] ?? "");
  (nativeOpen as (...a: unknown[]) => void).apply(this, args);
};

xhrProto.send = function dualSubSend(this: PatchedXhr, ...args: unknown[]): void {
  if (!this.__dualsubHooked) {
    this.__dualsubHooked = true;
    this.addEventListener("load", () => {
      try {
        const url = this.__dualsubUrl || this.responseURL || "";
        const contentType = this.getResponseHeader("content-type") ?? "";
        if (!shouldCapture(url, contentType)) return;
        const headerLang = this.getResponseHeader("content-language") ?? "";

        if (this.responseType === "" || this.responseType === "text") {
          publish(url, contentType, this.responseText, undefined, "network", headerLang);
        } else if (this.responseType === "json" && this.response) {
          publish(
            url,
            contentType,
            JSON.stringify(this.response),
            undefined,
            "network",
            headerLang,
          );
        }
      } catch {
        // Ignore blocked/invalid responses.
      }
    });
  }
  (nativeSend as (...a: unknown[]) => void).apply(this, args);
};

/* -------------------------------------------------------------------------- */
/* <video> / <track> discovery                                                */
/* -------------------------------------------------------------------------- */

function resolveUrl(src: string): string {
  try {
    return new URL(src, document.baseURI).href;
  } catch {
    return src;
  }
}

function captureTrackElement(track: HTMLTrackElement): void {
  const src = track.getAttribute("src") ?? track.src;
  if (!src) return;
  const url = resolveUrl(src);
  if (!url || url.startsWith("chrome-extension:")) return;

  const label = track.label || track.srclang || "";
  const langGuess = guessLanguage(url, label);

  // A data: URL is already local and can be read synchronously.
  if (url.startsWith("data:")) {
    try {
      const comma = url.indexOf(",");
      const meta = url.slice(5, comma);
      const payload = url.slice(comma + 1);
      const text = meta.includes("base64") ? atob(payload) : decodeURIComponent(payload);
      publish(url, "text/vtt", text, label, "track");
    } catch {
      // Ignore malformed data URLs.
    }
    return;
  }

  void nativeFetch(url)
    .then((response) => {
      const contentType = response.headers.get("content-type") ?? "";
      const headerLang = response.headers.get("content-language") ?? "";
      return response.text().then((text) => ({ contentType, text, headerLang }));
    })
    .then(({ contentType, text, headerLang }) => {
      publish(url, contentType, text, label, "track", headerLang);
    })
    .catch(() => {
      // CORS-blocked or revoked blob: the network hook may still have it.
    });
}

function scanTracks(root: ParentNode): void {
  root.querySelectorAll("track").forEach((track) => captureTrackElement(track));
}

function scanVideos(root: ParentNode): void {
  root.querySelectorAll("video").forEach((video) => {
    scanTracks(video);
  });
}

function handleAddedNode(node: Node): void {
  if (!(node instanceof Element)) return;
  const tag = node.tagName?.toLowerCase();
  if (tag === "track") {
    captureTrackElement(node as HTMLTrackElement);
    return;
  }
  if (tag === "video") {
    scanTracks(node);
    return;
  }
  scanTracks(node);
  scanVideos(node);
}

function startDomObserver(): void {
  scanVideos(document);

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes") {
        const target = mutation.target;
        if (target instanceof HTMLTrackElement && mutation.attributeName === "src") {
          captureTrackElement(target);
        }
        continue;
      }
      mutation.addedNodes.forEach(handleAddedNode);
    }
  });

  observer.observe(document.documentElement ?? document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });

  // Re-scan after player frameworks hydrate their markup.
  window.addEventListener("load", () => {
    scanVideos(document);
  });
  document.addEventListener("DOMContentLoaded", () => scanVideos(document));
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                        */
/* -------------------------------------------------------------------------- */

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", startDomObserver, { once: true });
} else {
  startDomObserver();
}
