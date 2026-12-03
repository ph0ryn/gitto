#!/usr/bin/env bun
/**
 * Browser E2E entry point.
 *
 *   GITTO_BIN=/absolute/path/to/gitto bun run --cwd e2e test:e2e
 *
 * GITTO_BIN must be a binary built from this worktree that includes the web
 * assets and the authenticated --status/--stop commands. GITTO_CHROME
 * optionally names the system Chrome/Chromium executable; otherwise standard
 * installation paths are tried. The runner selects a free loopback port, keeps
 * gitto's data directory inside a temp directory, and passes GITTO_TEST_PORT
 * and GITTO_DATA_DIR only to the CLI it starts. It never uses the default user
 * daemon or settings. The daemon is stopped only by gitto --stop after this run
 * has proven ownership through its control secret; no PID lookup or signal is
 * used.
 */

import assert from "node:assert/strict";
import { access, constants, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveChrome } from "./lib/chrome.mjs";
import { verifyContract } from "./lib/contract.mjs";
import { createFixture } from "./lib/fixture.mjs";
import {
  HOST,
  assertDaemonOwnership,
  assertPortFree,
  createFakeBrowser,
  portInUse,
  queryStatus,
  registerWorktree,
  runCLI,
  selectFreePort,
  stopOwnedDaemon,
  stopWithCLI,
} from "./lib/process.mjs";
import { runScenario } from "./scenario.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));

function requiredBinary(environment) {
  const value = environment.GITTO_BIN;
  if (value === undefined || value === "") {
    throw new Error(
      "E2E: GITTO_BIN is required and must name a built gitto binary. " +
        "Build the UI and the Go binary first, then pass its absolute path.",
    );
  }
  return resolve(value);
}

function lastLine(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== "").at(-1);
}

/** The documented commands must fail nonzero when the CLI cannot run. */
async function verifyCommandErrors(cli) {
  for (const args of [["--status"], ["--stop"]]) {
    const result = await runCLI({ ...cli, port: 0 }, args);
    assert.notEqual(
      result.code,
      0,
      `gitto ${args[0]} with an invalid GITTO_TEST_PORT must exit nonzero`,
    );
  }
}

/**
 * Start gitto --stop and a regular open of the same worktree as two real
 * processes at once. Both commands use the same isolated port and data
 * directory. The open must succeed in both valid lock orderings:
 *
 * - stop acquires the lock first, then open restarts one daemon, or
 * - open acquires the lock first, then stop leaves no listener; a subsequent
 *   real open must reuse the same stable URL.
 *
 * A listener left on the port without a daemon that proves ownership of this
 * run's secret fails the test.
 */
async function verifyConcurrentStopAndOpen({ cli, root, expectedUrl, order }) {
  assert.equal((await queryStatus(cli)).status, "running");

  // Start both real processes before awaiting either one. Process launch
  // order varies, but the scheduler decides which CLI gets the lock first.
  let stopPromise;
  let openPromise;
  if (order === "stop-first") {
    stopPromise = stopWithCLI(cli);
    openPromise = runCLI(cli, [root]);
  } else {
    openPromise = runCLI(cli, [root]);
    stopPromise = stopWithCLI(cli);
  }
  const [stop, open] = await Promise.all([stopPromise, openPromise]);
  const status = await queryStatus(cli);

  if (open.code !== 0) {
    throw new Error(
      "E2E: the regular open failed while only racing gitto --stop " +
        `(exit ${open.code}): ${open.stderr || open.launchError || "no stderr"}`,
    );
  }
  assert.equal(lastLine(open.stdout), expectedUrl, "a concurrent open must print the same stable URL");

  if (status.status === "running") {
    assert.equal(await portInUse(cli.port), true, "a running daemon must hold the test port");
    await assertDaemonOwnership(cli.state, cli.port);
    return {
      order,
      outcome: "one daemon",
      stop: stop.outcome,
      openExit: open.code,
      status: status.status,
    };
  }

  assert.equal(status.status, "stopped");
  assert.equal(await portInUse(cli.port), false, "a stopped run must leave no listener");
  const restart = await registerWorktree({
    binary: cli.binary,
    root,
    state: cli.state,
    port: cli.port,
    fakeBrowser: cli.fakeBrowser,
  });
  assert.equal(restart.url.href, expectedUrl, "a stopped run must be restartable at the same URL");
  await assertDaemonOwnership(cli.state, cli.port);
  return {
    order,
    outcome: "fully stopped and restarted",
    stop: stop.outcome,
    openExit: open.code,
    status: status.status,
    restartURL: restart.url.href,
  };
}

async function main() {
  const artifactRoot = join(here, "artifacts");
  const binary = requiredBinary(process.env);
  try {
    await access(binary, constants.X_OK);
  } catch {
    throw new Error(`E2E: GITTO_BIN is not an executable file: ${binary}`);
  }
  const chromePath = await resolveChrome();

  const workdir = await mkdtemp(join(tmpdir(), "gitto-e2e-run-"));
  const state = join(workdir, "state");
  const artifactsDir = join(artifactRoot, `run-${Date.now()}`);
  let fixture;
  let fakeBrowser;
  let cli;
  let port;
  let registrationAttempted = false;
  let facts;
  let concurrency;
  let launchMs;
  let failed = false;

  try {
    fixture = await createFixture();
    fakeBrowser = await createFakeBrowser(workdir);
    await mkdir(artifactsDir, { recursive: true });

    port = await selectFreePort();
    await assertPortFree(port);
    const baseOrigin = `http://${HOST}:${port}`;

    // Set the CLI identity before startup, so a failure after the daemon has
    // started still lets the finally block stop it through --stop.
    cli = { binary, state, port, fakeBrowser };
    registrationAttempted = true;
    const launchStarted = performance.now();
    const registration = await registerWorktree({
      binary,
      root: fixture.root,
      state,
      port,
      fakeBrowser,
    });
    launchMs = Math.round(performance.now() - launchStarted);
    await assertDaemonOwnership(state, port);

    const running = await queryStatus(cli);
    assert.equal(running.status, "running", "gitto --status must report the started daemon");
    await verifyCommandErrors(cli);

    const workspaceId = new URL(registration.url).pathname.split("/").at(-1);
    assert.ok(workspaceId, "the CLI URL must contain a workspace ID");

    // Independent check of the fixture and the server contract before the
    // browser starts, so a missing endpoint is reported precisely.
    await verifyContract({ baseOrigin, workspaceId, fixture });

    facts = await runScenario({
      url: registration.url.href,
      baseOrigin,
      fixture,
      chromePath,
      artifactsDir,
      cli,
    });

    concurrency = [
      await verifyConcurrentStopAndOpen({
        cli,
        root: fixture.root,
        expectedUrl: registration.url.href,
        order: "stop-first",
      }),
      await verifyConcurrentStopAndOpen({
        cli,
        root: fixture.root,
        expectedUrl: registration.url.href,
        order: "open-first",
      }),
    ];

    for (const result of concurrency) {
      console.error(`Concurrent stop/open (${result.order}): ${result.outcome}`);
    }

    if (facts === undefined) throw new Error("E2E: the browser scenario returned no facts");
  } catch (error) {
    failed = true;
    console.error(`FAIL ${error.message}`);
    if (error.stack !== undefined) console.error(error.stack.split("\n").slice(1).join("\n"));
    console.error(`Artifacts: ${artifactsDir}`);
    process.exitCode = 1;
  } finally {
    if (registrationAttempted && cli !== undefined) {
      try {
        const result = await stopOwnedDaemon(cli);
        if (result.stopped) {
          console.error(`Stopped test daemon with gitto --stop: ${result.output}`);
        } else if (result.reason === "listener already gone") {
          console.error("Test daemon: already stopped");
        } else {
          console.error(`Test daemon: ${result.reason}`);
          process.exitCode = 1;
          failed = true;
        }
      } catch (error) {
        console.error(`Test daemon cleanup failed: ${error.message}`);
        process.exitCode = 1;
        failed = true;
      }
    }
    try {
      await fixture?.cleanup();
    } catch (error) {
      console.error(`Fixture cleanup failed: ${error.message}`);
      process.exitCode = 1;
      failed = true;
    }
  }

  if (failed) {
    console.error(`Run directory kept: ${workdir}`);
    return;
  }

  await rm(artifactsDir, { recursive: true, force: true });
  await rm(workdir, { recursive: true, force: true });
  console.log("PASS gitto browser E2E");
  console.log(`  binary:          ${binary}`);
  console.log(`  chrome:          ${chromePath}`);
  console.log(`  test origin:     http://${HOST}:${port}`);
  console.log(`  worktree:        ${fixture.root}`);
  console.log(`  initial commit:  ${facts.initialCommit}`);
  console.log(`  external commit: ${facts.externalCommit}`);
  console.log(`  working URL:     ${facts.workingUrl}`);
  console.log(`  fixed URL:       ${facts.fixedUrl}`);
  console.log(`  restarted URL:   ${facts.restartURL}`);
  console.log(`  stop output:     ${facts.stopOutput}`);
  console.log(`  status stopped:  ${facts.statusAfterStop}`);
  for (const result of concurrency) {
    console.log(
      `  concurrent:      ${result.order} -> ${result.outcome} ` +
        `(--stop ${result.stop}, open exit ${result.openExit})`,
    );
  }
  console.log(`  final URL:       ${facts.finalURL}`);
  console.log(`  first display:   ${facts.firstDisplayMs} ms from navigation`);
  console.log(`  file open:       ${facts.fileOpenMs} ms`);
  console.log(`  external update: ${facts.externalUpdateMs} ms after commit`);
  console.log(`  CLI to URL:      ${launchMs} ms`);
}

await main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
