/**
 * Cross-browser extension API handle.
 *
 * Firefox exposes the promise-based `browser` namespace. Chromium exposes
 * `chrome`, whose MV3 APIs also return promises when no callback is supplied.
 * Selecting `browser` first keeps the exact same promise-based call sites in
 * both stores' builds (and lets the Firefox build avoid callback shims).
 */
const scope = globalThis as typeof globalThis & { browser?: typeof chrome };

export const ext: typeof chrome =
  typeof scope.browser !== "undefined" && scope.browser?.runtime ? scope.browser : chrome;
