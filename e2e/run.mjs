#!/usr/bin/env node
/**
 * Browser E2E entry point.
 *
 *   GITTO_BIN=/absolute/path/to/gitto pnpm --dir e2e test:e2e
 *
 * GITTO_BIN must be a binary built from this worktree that includes the web
 * assets. GITTO_CHROME optionally names the system Chrome/Chromium executable;
 * otherwise standard installation paths are tried. The runner selects a free
 * loopback port, keeps gitto's data directory inside a temp directory, and
 * passes GITTO_TEST_PORT and GITTO_DATA_DIR only to the CLI it starts. It never
 * uses the default user daemon or settings, and stops only the daemon it
 * proved ownership of.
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
  registerWorktree,
  selectFreePort,
  stopDaemon,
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
  let registrationAttempted = false;
  let port;
  let failed = false;

  try {
    fixture = await createFixture();
    const fakeBrowser = await createFakeBrowser(workdir);
    await mkdir(artifactsDir, { recursive: true });

    port = await selectFreePort();
    await assertPortFree(port);
    const baseOrigin = `http://${HOST}:${port}`;

    registrationAttempted = true;
    const launchStarted = performance.now();
    const registration = await registerWorktree({
      binary,
      root: fixture.root,
      state,
      port,
      fakeBrowser,
    });
    const launchMs = Math.round(performance.now() - launchStarted);
    await assertDaemonOwnership(state, port);

    const workspaceId = new URL(registration.url).pathname.split("/").at(-1);
    assert.ok(workspaceId, "the CLI URL must contain a workspace ID");

    // Independent check of the fixture and the server contract before the
    // browser starts, so a missing endpoint is reported precisely.
    await verifyContract({ baseOrigin, workspaceId, fixture });

    const facts = await runScenario({
      url: registration.url.href,
      baseOrigin,
      fixture,
      chromePath,
      artifactsDir,
    });

    console.log("PASS gitto browser E2E");
    console.log(`  binary:          ${binary}`);
    console.log(`  chrome:          ${chromePath}`);
    console.log(`  test origin:     ${baseOrigin}`);
    console.log(`  worktree:        ${fixture.root}`);
    console.log(`  initial commit:  ${facts.initialCommit}`);
    console.log(`  external commit: ${facts.externalCommit}`);
    console.log(`  working URL:     ${facts.workingUrl}`);
    console.log(`  fixed URL:       ${facts.fixedUrl}`);
    console.log(`  final URL:       ${facts.finalURL}`);
    console.log(`  CLI to URL:      ${launchMs} ms`);
    console.log(`  first display:   ${facts.firstDisplayMs} ms from navigation`);
    console.log(`  file open:       ${facts.fileOpenMs} ms`);
    console.log(`  external update: ${facts.externalUpdateMs} ms after commit`);
    await rm(artifactsDir, { recursive: true, force: true });
  } catch (error) {
    failed = true;
    console.error(`FAIL ${error.message}`);
    if (error.stack !== undefined) console.error(error.stack.split("\n").slice(1).join("\n"));
    console.error(`Artifacts: ${artifactsDir}`);
    process.exitCode = 1;
  } finally {
    if (registrationAttempted && port !== undefined) {
      const result = await stopDaemon({ state, port });
      if (result.stopped) {
        console.error(`Stopped test daemon (${result.signal}): ${result.pids.join(", ")}`);
      } else {
        console.error(`Test daemon: ${result.reason}`);
        if (result.reason.startsWith("left another listener")) process.exitCode = 1;
      }
    }
    await fixture?.cleanup();
    if (!failed) await rm(workdir, { recursive: true, force: true });
    else console.error(`Run directory kept: ${workdir}`);
  }
}

await main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
