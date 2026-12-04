/**
 * The browser regression from docs/verification.md: two tabs of one worktree.
 *
 * Tab A reads HEAD and shows a partially staged file: Changes lists the same
 * path twice, once for HEAD -> index and once for index -> disk. Tab B reads
 * the initial commit by full object ID, so it must not show the uncommitted
 * edits even while HEAD still names that commit. The test then stages and
 * commits from outside the browser. Tab A must catch up without a reload; tab
 * B must keep its commit text, its selected line and its URL. Its Back to branch
 * button returns to the separate branch it was browsing.
 *
 * Assertions use the user-visible controls and the URL. Playwright Core drives
 * the system Chrome resolved by chrome.mjs; it never downloads a browser.
 */

import assert from "node:assert/strict";

import { chromium } from "playwright-core";

import { CHROME_ARGS } from "./lib/chrome.mjs";
import { git } from "./lib/fixture.mjs";
import {
  assertDaemonOwnership,
  assertPortFree,
  queryStatus,
  registerWorktree,
  stopOwnedDaemon,
  waitFor,
  WORKSPACE_ROUTE,
} from "./lib/process.mjs";

const LINE = 2;

function rowName(path, comparison) {
  return `${path} diff (${comparison} · modified)`;
}

function reconnectBanner(page) {
  return page.getByRole("status").filter({ hasText: "Connection lost." });
}

function urlFor(base, parameters) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(parameters)) {
    url.searchParams.set(key, value);
  }
  return url.href;
}

function watchPage(page, label, diagnostics) {
  page.on("console", (message) => {
    if (message.type() === "error") diagnostics.push(`${label} console: ${message.text()}`);
  });
  page.on("pageerror", (error) => diagnostics.push(`${label} pageerror: ${error.message}`));
  page.on("crash", () => diagnostics.push(`${label} crashed`));
}

async function gotoWorkspace(page, url, label) {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (response !== null && response.status() !== 200) {
    throw new Error(
      `E2E: ${label} got HTTP ${response.status()} for ${url}. ` +
        "The browser app or its embedded assets are not available in this build.",
    );
  }
  await page.getByRole("heading", { name: "Changes", exact: true }).waitFor({
    state: "visible",
    timeout: 30_000,
  });
}

async function codeText(page) {
  const code = page.locator("pre.code-view code").first();
  await code.waitFor({ state: "visible", timeout: 15_000 });
  return code.innerText();
}

/**
 * Run the scenario. `url` is the workspace URL printed by the real CLI and
 * `baseOrigin` is the exact loopback origin the browser may reach. `cli`
 * carries the same binary, state directory, port and fake launcher so the test
 * can stop and restart the daemon through its own commands while both tabs are
 * subscribed.
 */
export async function runScenario({ url, baseOrigin, fixture, chromePath, artifactsDir, cli }) {
  const partial = fixture.partialPath;
  const stable = fixture.stablePath;
  const diagnostics = [];
  const external = { commit: "", done: false };
  let browser;

  const workingUrl = urlFor(url, {
    view: "diff",
    path: partial,
    compare: "staged",
  });
  const fixedUrl = urlFor(url, {
    rev: `commit:${fixture.initialCommit}`,
    history: fixture.initialCommit,
    historyBranch: "feature",
    view: "file",
    path: partial,
    compare: "committed",
    line: LINE,
  });

  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: CHROME_ARGS,
  });

  try {
    await git(fixture.root, ["branch", "feature", fixture.initialCommit]);
    const context = await browser.newContext({ serviceWorkers: "block" });
    // Guarantee no test-runtime network: only this run's loopback origin may be
    // fetched. Anything else is aborted and reported.
    await context.route("**/*", (route) => {
      const requestURL = route.request().url();
      if (new URL(requestURL).origin === baseOrigin) return route.continue();
      diagnostics.push(`blocked non-loopback request: ${requestURL}`);
      return route.abort();
    });

    const working = await context.newPage();
    const fixed = await context.newPage();
    watchPage(working, "working tab", diagnostics);
    watchPage(fixed, "fixed tab", diagnostics);

    // ---- Tab A: partially staged work in the live worktree. ----------------
    const navigationStarted = performance.now();
    await gotoWorkspace(working, workingUrl, "working tab");
    assert.match(new URL(working.url()).pathname, WORKSPACE_ROUTE);
    assert.equal(new URL(working.url()).searchParams.get("compare"), "staged");

    const stagedRow = working.getByRole("button", {
      name: rowName(partial, "Staged"),
      exact: true,
    });
    const unstagedRow = working.getByRole("button", {
      name: rowName(partial, "Unstaged"),
      exact: true,
    });
    await stagedRow.waitFor({ state: "visible", timeout: 30_000 });
    await unstagedRow.waitFor({ state: "visible", timeout: 30_000 });
    await stagedRow.getByText("+ 1", { exact: true }).waitFor({ state: "visible" });
    await unstagedRow.getByText("− 1", { exact: true }).waitFor({ state: "visible" });
    const workingTotal = working.locator(".changes-total");
    await workingTotal.getByTitle("2 added, 2 deleted").waitFor({ state: "visible" });

    const folder = working.locator(".change-tree summary.tree-row").filter({ hasText: /^src$/ });
    await folder.click();
    await stagedRow.waitFor({ state: "hidden" });
    await folder.click();
    await stagedRow.waitFor({ state: "visible" });

    const stagedDiff = working.getByRole("table", { name: `${partial} diff`, exact: true });
    await stagedDiff.waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(await working.locator(".viewer-heading").textContent(), partial);
    const firstDisplayMs = Math.round(performance.now() - navigationStarted);
    assert.match(await stagedDiff.innerText(), /beta-staged/);

    // ---- Tab B: the initial commit, fixed by full OID. ---------------------
    await gotoWorkspace(fixed, fixedUrl, "fixed tab");
    assert.equal(new URL(fixed.url()).searchParams.get("rev"), `commit:${fixture.initialCommit}`);
    assert.equal(new URL(fixed.url()).searchParams.get("compare"), "committed");
    await fixed
      .getByRole("heading", { name: partial, exact: true })
      .waitFor({ state: "visible", timeout: 30_000 });

    const fixedText = await codeText(fixed);
    await fixed.locator(".changes-total").getByTitle("4 added, 0 deleted").waitFor({
      state: "visible",
    });
    assert.match(fixedText, /alpha/);
    assert.match(fixedText, /\nbeta\n/);
    assert.match(fixedText, /gamma/);
    assert.doesNotMatch(fixedText, /beta-staged/);
    assert.doesNotMatch(fixedText, /gamma-disk/);

    await fixed.getByRole("img", { name: `Selected line ${LINE}`, exact: true }).waitFor({
      state: "visible",
      timeout: 15_000,
    });
    const fixedSelectionURL = fixed.url();
    assert.equal(new URL(fixedSelectionURL).searchParams.get("line"), String(LINE));

    // A marker on the window proves the working tab does not reload itself.
    await working.evaluate(() => {
      window.__gittoE2E = "kept";
    });

    // ---- External stage and commit, as another terminal would do it. ------
    external.commit = await fixture.stageAndCommitExternally();
    const commitFinished = performance.now();
    external.done = true;
    assert.notEqual(external.commit, fixture.initialCommit);

    // Tab A catches up without a reload: the staged/unstaged rows of the now
    // committed path disappear and the new unstaged change appears.
    await waitFor(
      async () => (await stagedRow.count()) === 0 && (await unstagedRow.count()) === 0,
      "working tab drops the staged and unstaged rows after the external commit",
      20_000,
    );
    const stableRow = working.getByRole("button", {
      name: rowName(stable, "Unstaged"),
      exact: true,
    });
    await stableRow.waitFor({ state: "visible", timeout: 20_000 });
    await workingTotal.getByTitle("1 added, 1 deleted").waitFor({ state: "visible" });
    const externalUpdateMs = Math.round(performance.now() - commitFinished);
    assert.equal(
      await working.evaluate(() => window.__gittoE2E),
      "kept",
      "the working tab must update without a page reload",
    );

    // ---- Stop and restart the daemon while both subscriptions are live. ---
    // The test never signals a PID: --status and --stop go through the CLI,
    // and ownership of the listener is proven with this run's control secret
    // before and after the restart.
    const beforeStop = await queryStatus(cli);
    assert.equal(beforeStop.status, "running");
    const stopResult = await stopOwnedDaemon(cli);
    assert.equal(stopResult.output, "gitto stopped");
    // The CLI has returned, so its listener must be gone and --status must
    // report the stopped state.
    await assertPortFree(cli.port);
    const afterStop = await queryStatus(cli);
    assert.equal(afterStop.status, "stopped");

    const workingBanner = reconnectBanner(working);
    const fixedBanner = reconnectBanner(fixed);
    await workingBanner.waitFor({ state: "visible", timeout: 20_000 });
    await fixedBanner.waitFor({ state: "visible", timeout: 20_000 });
    assert.equal(fixed.url(), fixedSelectionURL, "the fixed tab's URL must survive the stop");
    assert.equal(await codeText(fixed), fixedText, "the fixed text must survive the stop");
    assert.equal(
      await working.evaluate(() => window.__gittoE2E),
      "kept",
      "a daemon stop must not reload the working tab",
    );

    const restart = await registerWorktree({
      binary: cli.binary,
      root: fixture.root,
      state: cli.state,
      port: cli.port,
      fakeBrowser: cli.fakeBrowser,
    });
    assert.equal(
      restart.url.href,
      url,
      "restarting the same worktree must reuse the same stable URL",
    );
    await assertDaemonOwnership(cli.state, cli.port);
    await workingBanner.waitFor({ state: "hidden", timeout: 30_000 });
    await fixedBanner.waitFor({ state: "hidden", timeout: 30_000 });
    assert.equal(
      await working.evaluate(() => window.__gittoE2E),
      "kept",
      "reconnecting must not reload the working tab",
    );
    assert.equal(await codeText(fixed), fixedText, "the fixed text must survive the restart");

    // Tab B keeps the fixed text, the selection and the URL.
    assert.equal(fixed.url(), fixedSelectionURL, "the fixed tab's URL must not change");
    const fixedAfter = await codeText(fixed);
    assert.equal(fixedAfter, fixedText, "the fixed commit's text must stay the same");
    await fixed.getByRole("img", { name: `Selected line ${LINE}`, exact: true }).waitFor({
      state: "visible",
      timeout: 15_000,
    });

    // Returning to the checked-out branch restores the working changes.
    await working.getByRole("button", { name: /initial commit/ }).click();
    await stableRow.waitFor({ state: "hidden" });
    await working.getByRole("button", { name: "Back to branch", exact: true }).click();
    await stableRow.waitFor({ state: "visible" });
    assert.equal(new URL(working.url()).searchParams.get("rev"), "branch:main");

    // Advance the branch tab B came from without changing the worktree's HEAD.
    const featureTip = (
      await git(fixture.root, [
        "commit-tree",
        `${external.commit}^{tree}`,
        "-p",
        fixture.initialCommit,
        "-m",
        "feature tip",
      ])
    ).trim();
    await git(fixture.root, ["update-ref", "refs/heads/feature", featureTip]);
    assert.notEqual(featureTip, external.commit);

    await fixed.getByRole("button", { name: "Back to branch", exact: true }).click();
    await waitFor(
      async () => new URL(fixed.url()).searchParams.get("rev") === "branch:feature",
      "Back to branch returns to the feature branch",
    );
    await fixed.getByRole("button", { name: /feature tip/, pressed: false }).waitFor();
    await fixed.getByText("Open a file", { exact: true }).waitFor({ state: "visible" });

    // The picker switches branches without opening the tip's diff.
    await working.getByRole("button", { name: "Revision: main", exact: true }).click();
    await working.getByRole("button", { name: "feature", exact: true }).click();
    await working.getByRole("button", { name: /feature tip/, pressed: false }).waitFor();
    await working.getByText("Open a file", { exact: true }).waitFor({ state: "visible" });
    const files = working.getByRole("complementary", { name: "File tree" });
    const sourceFolder = files.getByRole("button", { name: "src", exact: true });
    const branchChanges = working.getByRole("complementary", { name: "Changed files" });
    const commitChange = branchChanges.getByRole("button", {
      name: rowName(partial, "Commit"),
      exact: true,
    });
    await branchChanges.getByText("No commit selected").waitFor({ state: "visible" });
    assert.equal(await commitChange.count(), 0);
    assert.equal(await sourceFolder.getAttribute("data-change"), null);
    assert.equal(new URL(working.url()).searchParams.get("rev"), "branch:feature");
    await working.getByRole("button", { name: /feature tip/, pressed: false }).click();
    await commitChange.waitFor({ state: "visible" });
    await working.getByRole("heading", { name: `${featureTip.slice(0, 8)} changes` }).waitFor();
    await working.getByRole("table", { name: `${partial} diff` }).waitFor();
    assert.equal(await sourceFolder.getAttribute("data-change"), "modified");
    assert.equal(new URL(working.url()).searchParams.get("rev"), `commit:${featureTip}`);

    const fileOpenStarted = performance.now();
    await fixed
      .getByRole("complementary", { name: "File tree" })
      .getByRole("button", { name: "partial.txt", exact: true })
      .click();
    const tipText = await codeText(fixed);
    const fileOpenMs = Math.round(performance.now() - fileOpenStarted);
    assert.equal(tipText, await fixture.show(featureTip, partial));
    assert.equal(new URL(fixed.url()).searchParams.get("rev"), "branch:feature");
    assert.equal(
      await fixed.getByRole("button", { name: rowName(stable, "Unstaged"), exact: true }).count(),
      0,
    );

    return {
      workingUrl,
      fixedUrl,
      fixedSelectionURL,
      initialCommit: fixture.initialCommit,
      externalCommit: external.commit,
      restartURL: new URL(restart.url.href).href,
      stopOutput: stopResult.output,
      statusAfterStop: afterStop.status,
      finalURL: fixed.url(),
      firstDisplayMs,
      fileOpenMs,
      externalUpdateMs,
    };
  } catch (error) {
    if (artifactsDir !== undefined) {
      for (const [name, page] of [
        ["working", await browser.contexts()[0]?.pages()[0]],
        ["fixed", await browser.contexts()[0]?.pages()[1]],
      ]) {
        if (page === undefined) continue;
        try {
          const path = `${artifactsDir}/${name}.png`;
          await page.screenshot({ path, fullPage: true });
          diagnostics.push(`screenshot: ${path}`);
        } catch (screenshotError) {
          diagnostics.push(`screenshot failed for ${name}: ${screenshotError.message}`);
        }
      }
    }
    if (diagnostics.length > 0) {
      error.message += `\nBrowser diagnostics:\n- ${diagnostics.join("\n- ")}`;
    }
    throw error;
  } finally {
    await browser.close();
  }
}
