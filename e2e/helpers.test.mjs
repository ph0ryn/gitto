/**
 * Offline checks for the pieces the full browser scenario depends on.
 *
 *   bun run --cwd e2e test
 *
 * These run without GITTO_BIN and without the browser app, so fixture, URL
 * capture, port selection, Chrome resolution and daemon-safety behaviour can be
 * verified while the app/server work is still in flight. The system-Chrome test
 * launches the same Playwright Core path the scenario uses, but never downloads
 * or installs a browser.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { chromium } from "playwright-core";

import { CHROME_ARGS, resolveChrome } from "./lib/chrome.mjs";
import {
  DISK_PARTIAL,
  EXTERNAL_STABLE,
  INITIAL_PARTIAL,
  PARTIAL_PATH,
  STABLE_PATH,
  STAGED_PARTIAL,
  createFixture,
  git,
} from "./lib/fixture.mjs";
import {
  HOST,
  assertPortFree,
  createFakeBrowser,
  portInUse,
  queryStatus,
  readCapturedUrl,
  registerWorktree,
  runCLI,
  selectFreePort,
  sleep,
  stopOwnedDaemon,
  stopWithCLI,
} from "./lib/process.mjs";

const exec = promisify(execFile);
const POSIX = process.platform === "darwin" || process.platform === "linux";

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "gitto-e2e-helper-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Start a loopback server that the test owns, and close it with the test. */
async function startTcpServer(t, onSocket = () => undefined) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // Probes close abruptly; that reset is expected in this test process.
    socket.on("error", () => undefined);
    onSocket(socket);
  });
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen({ host: HOST, port: 0, exclusive: true }, resolvePromise);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  });
  const address = server.address();
  assert.notEqual(typeof address, "string");
  assert.notEqual(address, null);
  return { server, port: address.port };
}

test("fixture creates a partially staged file and commits it externally", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.cleanup());

  const sides = await fixture.statusSides();
  assert.match(sides.staged, /^M\tsrc\/partial\.txt$/);
  assert.match(sides.unstaged, /^M\tsrc\/partial\.txt$/);

  assert.equal(await fixture.show("HEAD", PARTIAL_PATH), INITIAL_PARTIAL);
  assert.equal(await fixture.show(":0", PARTIAL_PATH), STAGED_PARTIAL);
  assert.equal(await readFile(join(fixture.root, PARTIAL_PATH), "utf8"), DISK_PARTIAL);

  const commit = await fixture.stageAndCommitExternally();
  assert.notEqual(commit, fixture.initialCommit);
  assert.equal(await fixture.show(fixture.initialCommit, PARTIAL_PATH), INITIAL_PARTIAL);
  assert.equal(await fixture.show(commit, PARTIAL_PATH), DISK_PARTIAL);
  assert.equal(await readFile(join(fixture.root, STABLE_PATH), "utf8"), EXTERNAL_STABLE);
  assert.match(await git(fixture.root, ["diff", "--name-only"]), /^src\/stable\.txt$/m);
});

test("fake browser captures the URL the CLI hands it", { skip: !POSIX }, async (t) => {
  const directory = await tempDirectory(t);
  const fake = await createFakeBrowser(directory);
  const url = "http://127.0.0.1:40123/w/abc123";
  await exec(fake.script, [url], {
    env: { ...process.env, GITTO_E2E_BROWSER_LOG: fake.log },
  });
  assert.equal(await readCapturedUrl(fake), url);
});

test("fake browser rejects platforms it cannot shim", async () => {
  await assert.rejects(createFakeBrowser(tmpdir(), "win32"), /supports macOS and Linux/);
});

test("registerWorktree passes only the test port and data directory to the CLI", async (t) => {
  if (!POSIX) return t.skip("POSIX shell fake CLI");
  const directory = await tempDirectory(t);
  const fake = await createFakeBrowser(directory);
  const state = join(directory, "state");
  const port = await selectFreePort();
  const binary = join(directory, "fake-gitto");
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      'test -n "$GITTO_DATA_DIR" || exit 3',
      'test -n "$GITTO_TEST_PORT" || exit 4',
      'url="http://127.0.0.1:$GITTO_TEST_PORT/w/fake-id"',
      'printf "%s\\n" "$url"',
      `exec ${fake.command} "$url"`,
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(binary, 0o755);

  const result = await registerWorktree({
    binary,
    root: directory,
    state,
    port,
    fakeBrowser: fake,
  });
  assert.equal(result.url.href, `http://${HOST}:${port}/w/fake-id`);
});

test("port selection finds a free port and refuses an occupied one", async (t) => {
  const selected = await selectFreePort();
  assert.ok(Number.isInteger(selected) && selected > 0);
  await assert.doesNotReject(assertPortFree(selected));

  const { port } = await startTcpServer(t);
  await assert.rejects(assertPortFree(port), /already in use/);
  assert.equal(await portInUse(port), true);
});

test("GITTO_CHROME is authoritative and invalid values fail closed", async (t) => {
  const directory = await tempDirectory(t);
  const executable = join(directory, "chrome-stub");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(executable, 0o755);

  assert.equal(await resolveChrome({ GITTO_CHROME: executable }), resolve(executable));
  await assert.rejects(resolveChrome({ GITTO_CHROME: join(directory, "missing") }), /not an executable/);
});

test("standard Chrome discovery returns an executable when one is installed", async () => {
  const found = await resolveChrome({});
  assert.equal(typeof found, "string");
  assert.ok(found.startsWith("/"));
});

test(
  "system Chrome launches through Playwright Core without a bundled browser",
  { timeout: 90_000 },
  async (t) => {
    const chromePath = await resolveChrome();
    const browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: CHROME_ARGS,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto("about:blank");
    assert.equal(await page.title(), "");
  },
);

test("stopOwnedDaemon leaves a listener that does not own this run's secret", async (t) => {
  const directory = await tempDirectory(t);
  const state = join(directory, "state");
  await mkdir(state, { recursive: true });
  await writeFile(join(state, "control.key"), "00".repeat(32) + "\n", "utf8");

  // A CLI that would announce a stop proves the test never calls it when
  // ownership cannot be proven.
  const marker = join(directory, "stop-invoked");
  const binary = join(directory, "fake-gitto");
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      `printf 'invoked\\n' > "${marker}"`,
      "printf 'gitto stopped\\n'",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(binary, 0o755);

  const { port } = await startTcpServer(t, (socket) => {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });

  const result = await stopOwnedDaemon({ binary, state, port });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /left another listener alone/);
  await sleep(50);
  assert.equal(await portInUse(port), true, "the unrelated listener must stay alive");
  await assert.rejects(readFile(marker), /ENOENT/, "gitto --stop must not run for another listener");
});

test("status and stop helpers accept only the documented CLI contract", { skip: !POSIX }, async (t) => {
  const directory = await tempDirectory(t);
  const binary = join(directory, "fake-gitto");
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      'dir=$(dirname "$0")',
      'test -n "$GITTO_DATA_DIR" || exit 4',
      'test -n "$GITTO_TEST_PORT" || exit 5',
      'printf "%s\\n" "$1" >> "$dir/cli.log"',
      'case "$1" in',
      '  --status) cat "$dir/status.txt"; exit "$(cat "$dir/status.code")" ;;',
      '  --stop) cat "$dir/stop.txt"; exit "$(cat "$dir/stop.code")" ;;',
      "esac",
      "exit 9",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(binary, 0o755);
  const cli = { binary, state: join(directory, "state"), port: 47319 };

  const set = async (status, statusCode, stop, stopCode) => {
    await writeFile(join(directory, "status.txt"), status, "utf8");
    await writeFile(join(directory, "status.code"), `${statusCode}\n`, "utf8");
    await writeFile(join(directory, "stop.txt"), stop, "utf8");
    await writeFile(join(directory, "stop.code"), `${stopCode}\n`, "utf8");
  };

  await set("gitto is running\n", 0, "gitto stopped\n", 0);
  assert.equal((await queryStatus(cli)).status, "running");
  assert.equal((await stopWithCLI(cli)).outcome, "stopped");

  await set("gitto is stopped\n", 0, "gitto is already stopped\n", 0);
  assert.equal((await queryStatus(cli)).status, "stopped");
  assert.equal((await stopWithCLI(cli)).outcome, "already stopped");

  await set("gitto: not a status\n", 0, "gitto: not a stop\n", 0);
  await assert.rejects(queryStatus(cli), /printed "gitto: not a status"/);
  await assert.rejects(stopWithCLI(cli), /printed "gitto: not a stop"/);

  await set("gitto: status failed\n", 3, "gitto: stop failed\n", 4);
  await assert.rejects(queryStatus(cli), /gitto --status failed \(exit 3/);
  await assert.rejects(stopWithCLI(cli), /gitto --stop failed \(exit 4/);

  assert.deepEqual((await readFile(join(directory, "cli.log"), "utf8")).trim().split("\n"), [
    "--status",
    "--stop",
    "--status",
    "--stop",
    "--status",
    "--stop",
    "--status",
    "--stop",
  ]);
});

test("stopOwnedDaemon reports a stopped CLI when no listener remains", { skip: !POSIX }, async (t) => {
  const directory = await tempDirectory(t);
  const binary = join(directory, "fake-gitto");
  await writeFile(binary, "#!/bin/sh\nprintf 'gitto is stopped\\n'\n", "utf8");
  await chmod(binary, 0o755);
  const port = await selectFreePort();

  const result = await stopOwnedDaemon({ binary, state: join(directory, "state"), port });
  assert.equal(result.stopped, false);
  assert.equal(result.reason, "listener already gone");
  assert.equal(result.status, "gitto is stopped");
});

test("runCLI reports a nonzero CLI exit without throwing", { skip: !POSIX }, async (t) => {
  const directory = await tempDirectory(t);
  const binary = join(directory, "fake-gitto");
  await writeFile(binary, "#!/bin/sh\nprintf 'boom\\n' >&2\nexit 7\n", "utf8");
  await chmod(binary, 0o755);
  const result = await runCLI({ binary, state: directory, port: 47319 }, ["--status"]);
  assert.equal(result.code, 7);
  assert.equal(result.stderr, "boom");
});
