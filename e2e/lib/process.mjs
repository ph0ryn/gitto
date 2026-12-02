/**
 * Process side of the browser regression: a free loopback port, the isolated
 * gitto CLI registration, the fake browser that captures the URL, and daemon
 * cleanup through the CLI's own authenticated --status and --stop commands.
 *
 * The runner never uses the user's gitto data directory and never talks to an
 * existing daemon. It selects a free unprivileged loopback port, passes
 * GITTO_TEST_PORT and GITTO_DATA_DIR only to the CLI it starts, verifies the
 * listener with the control secret created in that data directory, and stops
 * only that listener afterwards. No PID lookup or signal is used for cleanup.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const HOST = "127.0.0.1";
export const WORKSPACE_ROUTE = /^\/w\/[A-Za-z0-9_-]+$/;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll condition until it returns true, or throw with the given message. */
export async function waitFor(condition, message, timeout = 15000, interval = 100) {
  const deadline = Date.now() + timeout;
  let lastError;
  for (;;) {
    try {
      if (await condition()) return;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const detail = lastError === undefined ? "" : ` Last error: ${lastError.message}`;
      throw new Error(`${message} (waited ${timeout}ms).${detail}`);
    }
    await sleep(interval);
  }
}

/** Whether something accepts TCP connections on host:port. */
export function portInUse(port, host = HOST) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Ask the kernel for a free unprivileged loopback port, then release it. The
 * test CLI gets this port as GITTO_TEST_PORT, so the run binds only 127.0.0.1
 * and never competes with a user daemon on the default port.
 */
export function selectFreePort(host = HOST) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("E2E: could not read the selected loopback port"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

/** Fail before startup if the port selected for this run was taken meanwhile. */
export async function assertPortFree(port, host = HOST) {
  if (await portInUse(port, host)) {
    throw new Error(
      `E2E: ${host}:${port} is already in use. The runner selected this test port and will not ` +
        "take over another process; re-run the E2E so it can select a free port.",
    );
  }
}

/**
 * Create an executable named like the browser launcher of the platform. gitto
 * runs `open` on macOS and `xdg-open` on Linux; the shim appends the URL to a
 * log, which is how the scenario obtains the URL the CLI opened.
 */
export async function createFakeBrowser(directory, platform = process.platform) {
  const command = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : undefined;
  if (command === undefined) {
    throw new Error(
      `E2E: the fake browser shim supports macOS and Linux, not ${platform}. ` +
        "Run the browser regression on macOS or Linux.",
    );
  }

  const bin = join(directory, "bin");
  const log = join(directory, "browser-url.log");
  await mkdir(bin, { recursive: true });
  const script = join(bin, command);
  await writeFile(
    script,
    [
      "#!/bin/sh",
      "# Capture the URL gitto asked the desktop to open; open nothing.",
      'printf \'%s\\n\' "$1" >> "$GITTO_E2E_BROWSER_LOG"',
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(script, 0o755);

  return {
    command,
    script,
    log,
    path: `${bin}:${process.env.PATH ?? ""}`,
    environment: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITTO_E2E_BROWSER_LOG: log,
    },
  };
}

/**
 * Read the last URL the fake browser captured.
 *
 * gitto starts the desktop opener detached, so the shim can append its line
 * after the CLI process has already exited. Wait a bounded time for the log
 * instead of reading it immediately.
 */
export async function readCapturedUrl(fakeBrowser, timeout = 5000) {
  const read = async () => {
    const text = await readFile(fakeBrowser.log, "utf8");
    return text.split(/\r?\n/).filter((line) => line !== "");
  };

  await waitFor(
    async () => (await read().catch(() => [])).length > 0,
    `fake browser ${fakeBrowser.command} recorded the opened URL`,
    timeout,
    50,
  );
  const lines = await read();
  return lines.at(-1);
}

function gittoURL(text, port) {
  let url;
  try {
    url = new URL(text.trim());
  } catch {
    throw new Error(`E2E: gitto printed something that is not a URL: ${JSON.stringify(text)}`);
  }
  if (url.protocol !== "http:" || url.hostname !== HOST || url.port !== String(port)) {
    throw new Error(
      `E2E: gitto URL ${url.href} does not point at the test listener http://${HOST}:${port}. ` +
        "The built binary may predate GITTO_TEST_PORT support.",
    );
  }
  if (!WORKSPACE_ROUTE.test(url.pathname)) {
    throw new Error(`E2E: gitto URL ${url.href} has no /w/{id} workspace route`);
  }
  return url;
}

/**
 * Run the real gitto CLI for the fixture worktree and return the URL it printed
 * and asked the fake browser to open.
 *
 * Only the child environment carries the test data directory, test port and
 * fake launcher; the user's gitto settings and daemon are untouched.
 */
export async function registerWorktree({ binary, root, state, port, fakeBrowser }) {
  await mkdir(state, { recursive: true, mode: 0o700 });
  let result;
  try {
    result = await exec(binary, [root], {
      env: {
        ...process.env,
        GITTO_DATA_DIR: state,
        GITTO_TEST_PORT: String(port),
        ...fakeBrowser.environment,
      },
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const stdout = error.stdout?.trim();
    const stderr = error.stderr?.trim();
    throw new Error(
      `E2E: gitto CLI failed for ${root}: ${error.message}` +
        (stdout ? `\nstdout:\n${stdout}` : "") +
        (stderr ? `\nstderr:\n${stderr}` : ""),
    );
  }

  const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    throw new Error(
      `E2E: gitto CLI printed no URL. stderr: ${result.stderr.trim() || "(empty)"}`,
    );
  }
  const url = gittoURL(lines.at(-1), port);
  const captured = gittoURL(await readCapturedUrl(fakeBrowser), port);
  if (captured.href !== url.href) {
    throw new Error(
      `E2E: fake browser received ${captured.href} but gitto printed ${url.href}; ` +
        "URL capture and CLI output disagree",
    );
  }
  return { url, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Prove the listener on the selected port is the daemon this run started, not
 * a coincidental service or a user daemon. The control handshake uses the
 * secret written into this run's data directory.
 */
export async function assertDaemonOwnership(state, port) {
  const secret = (await readFile(join(state, "control.key"), "utf8")).trim();
  const nonce = randomBytes(32).toString("hex");
  const response = await fetch(`http://${HOST}:${port}/control/ready`, {
    method: "POST",
    redirect: "error",
    headers: { "Gitto-Challenge": nonce },
    signal: AbortSignal.timeout(5000),
  });
  const expected = createHmac("sha256", secret).update(nonce).digest("hex");
  if (response.status !== 204 || response.headers.get("gitto-proof") !== expected) {
    throw new Error(
      `E2E: the listener on ${HOST}:${port} did not prove ownership of this run's control secret ` +
        `(HTTP ${response.status}). Refusing to use or stop it.`,
    );
  }
}

/**
 * Environment for one CLI invocation of this run. Only the child receives the
 * isolated data directory and test port; the fake launcher is inherited so an
 * open records the URL it asks the desktop to open.
 */
function cliEnvironment({ state, port, fakeBrowser }) {
  return {
    ...process.env,
    GITTO_DATA_DIR: state,
    GITTO_TEST_PORT: String(port),
    ...(fakeBrowser?.environment ?? {}),
  };
}

/** Run the real CLI and report its exit status instead of throwing on error. */
export async function runCLI(cli, args, { timeout = 30_000 } = {}) {
  try {
    const { stdout, stderr } = await exec(cli.binary, args, {
      env: cliEnvironment(cli),
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    return {
      code: typeof error.code === "number" ? error.code : null,
      stdout: (error.stdout ?? "").trim(),
      stderr: (error.stderr ?? "").trim(),
      launchError: typeof error.code === "number" ? undefined : error.message,
    };
  }
}

function failureDetail(result) {
  const code = result.code === null ? "unknown" : result.code;
  return (
    `exit ${code}` +
    (result.stdout ? `, stdout ${JSON.stringify(result.stdout)}` : "") +
    (result.stderr ? `, stderr ${JSON.stringify(result.stderr)}` : "") +
    (result.launchError ? `, ${result.launchError}` : "")
  );
}

/** Read gitto --status and accept only the documented running/stopped lines. */
export async function queryStatus(cli) {
  const result = await runCLI(cli, ["--status"]);
  if (result.code !== 0) {
    throw new Error(`E2E: gitto --status failed (${failureDetail(result)})`);
  }
  if (result.stdout === "gitto is running") return { status: "running", ...result };
  if (result.stdout === "gitto is stopped") return { status: "stopped", ...result };
  throw new Error(
    `E2E: gitto --status printed ${JSON.stringify(result.stdout)}; expected ` +
      '"gitto is running" or "gitto is stopped"',
  );
}

/** Run gitto --stop and accept only the documented stopped/already lines. */
export async function stopWithCLI(cli) {
  const result = await runCLI(cli, ["--stop"]);
  if (result.code !== 0) {
    throw new Error(`E2E: gitto --stop failed (${failureDetail(result)})`);
  }
  if (result.stdout === "gitto stopped") return { outcome: "stopped", ...result };
  if (result.stdout === "gitto is already stopped") return { outcome: "already stopped", ...result };
  throw new Error(
    `E2E: gitto --stop printed ${JSON.stringify(result.stdout)}; expected ` +
      '"gitto stopped" or "gitto is already stopped"',
  );
}

/**
 * Stop the daemon this run owns through the CLI, not through a PID.
 *
 * Ownership is re-proven with this run's control secret before --stop is
 * invoked, so an unrelated listener is reported and left alone. After the CLI
 * returns, the port must be free and --status must report stopped.
 */
export async function stopOwnedDaemon({ binary, state, port, fakeBrowser }) {
  const cli = { binary, state, port, fakeBrowser };
  if (!(await portInUse(port))) {
    const status = await queryStatus(cli);
    if (status.status !== "stopped") {
      throw new Error(
        `E2E: nothing listens on ${HOST}:${port} but gitto --status printed ` +
          JSON.stringify(status.stdout),
      );
    }
    return { stopped: false, reason: "listener already gone", status: status.stdout };
  }

  try {
    await assertDaemonOwnership(state, port);
  } catch (error) {
    return { stopped: false, reason: `left another listener alone: ${error.message}` };
  }

  const command = await stopWithCLI(cli);
  await waitFor(
    async () => !(await portInUse(port)),
    `gitto --stop released ${HOST}:${port}`,
    10_000,
  );
  const status = await queryStatus(cli);
  if (status.status !== "stopped") {
    throw new Error(
      `E2E: gitto --status printed ${JSON.stringify(status.stdout)} after --stop returned ` +
        JSON.stringify(command.stdout),
    );
  }
  return { stopped: true, output: command.stdout, status: status.stdout };
}

/** True when a Chrome binary exists, used by the preflight report only. */
export async function executableExists(path) {
  try {
    execFileSync(path, ["--version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}
