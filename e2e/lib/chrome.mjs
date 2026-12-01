/**
 * Resolve the system Chrome the scenario drives through Playwright Core.
 *
 * Playwright Core ships no browser. GITTO_CHROME is authoritative when set: if
 * it is not an executable, fail instead of silently using another browser.
 * Otherwise try the standard installation paths for the platform. There is no
 * download and no channel lookup, so the run never installs a browser.
 */

import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function standardPaths(platform) {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      join(homedir(), "Applications/Chromium.app/Contents/MacOS/Chromium"),
    ];
  }
  if (platform === "linux") {
    return [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/local/bin/google-chrome",
      "/usr/local/bin/chromium",
      "/snap/bin/chromium",
      "/opt/google/chrome/chrome",
    ];
  }
  if (platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA];
    return roots
      .filter((root) => root !== undefined)
      .flatMap((root) => [
        join(root, "Google", "Chrome", "Application", "chrome.exe"),
        join(root, "Chromium", "Application", "chrome.exe"),
      ]);
  }
  return [];
}

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Return the Chrome executable to launch. `env` and `platform` are parameters
 * so the resolution rules can be tested without changing the host.
 */
export async function resolveChrome(env = process.env, platform = process.platform) {
  if (env.GITTO_CHROME !== undefined && env.GITTO_CHROME !== "") {
    const configured = resolve(env.GITTO_CHROME);
    if (!(await isExecutable(configured))) {
      throw new Error(
        `E2E: GITTO_CHROME is not an executable file: ${configured}. ` +
          "Point it at a system Chrome or Chromium binary; the runner does not download one.",
      );
    }
    return configured;
  }

  const candidates = standardPaths(platform);
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  throw new Error(
    "E2E: no system Chrome or Chromium found. Set GITTO_CHROME to its executable path. " +
      `Looked at: ${candidates.join(", ") || "(no standard paths for this platform)"}. ` +
      "Playwright Core is used as a library only; the runner never installs a browser.",
  );
}

/** Launch flags shared by the scenario and the static launch check. */
export const CHROME_ARGS = [
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-extensions",
  "--disable-default-apps",
  "--metrics-recording-only",
  "--disable-features=Translate,MediaRouter,OptimizationHints",
];
