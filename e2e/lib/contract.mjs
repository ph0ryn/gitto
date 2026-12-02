/**
 * Read-only contract checks against the real daemon before the browser starts.
 *
 * These checks use the same HTTP endpoints the app uses, with the same working
 * generation and fixed commit. They catch an incomplete server build early,
 * with a message that names the missing endpoint, instead of letting the
 * browser fail on an empty page.
 */

import assert from "node:assert/strict";

import { DISK_PARTIAL, INITIAL_PARTIAL } from "./fixture.mjs";

async function readJSON(baseOrigin, workspaceId, endpoint, parameters) {
  const url = new URL(`/api/w/${workspaceId}/${endpoint}`, baseOrigin);
  for (const [key, value] of Object.entries(parameters)) {
    url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const text = await response.text();
  if (!response.ok) {
    const hint =
      response.status === 404
        ? ` The server has no /${endpoint} endpoint yet; the browser/server work is still in flight.`
        : "";
    throw new Error(
      `E2E: GET ${url.pathname}${url.search} returned HTTP ${response.status}${hint}\n${text.trim()}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`E2E: GET ${url.pathname} did not return JSON:\n${text.slice(0, 500)}`);
  }
}

/**
 * Verify that /view reports the partially staged fixture and that /file and
 * /diff can read both the worktree and the fixed initial commit.
 */
export async function verifyContract({ baseOrigin, workspaceId, fixture }) {
  const partial = fixture.partialPath;

  const live = await readJSON(baseOrigin, workspaceId, "view", { kind: "head", name: "" });
  assert.equal(live.target.working, true, "/view must resolve HEAD to the worktree");
  assert.equal(live.target.oid, fixture.initialCommit, "HEAD must still name the initial commit");
  assert.equal(typeof live.generation, "string");
  assert.equal(typeof live.version, "string");
  assert.ok(live.version.length > 0, "/view must include a non-empty version");

  const sides = live.changes
    .filter((change) => change.path === partial)
    .map((change) => change.comparison)
    .sort();
  assert.deepEqual(
    sides,
    ["staged", "unstaged"],
    `the fixture must be partially staged: ${JSON.stringify(live.changes)}`,
  );

  const target = {
    working: true,
    oid: live.target.oid,
    generation: live.generation,
  };
  const liveFile = await readJSON(baseOrigin, workspaceId, "file", {
    path: partial,
    compare: "worktree",
    ...target,
  });
  assert.equal(liveFile.text, DISK_PARTIAL, "/file must read the worktree bytes");

  const stagedDiff = await readJSON(baseOrigin, workspaceId, "diff", {
    path: partial,
    compare: "staged",
    ...target,
  });
  const stagedText = (stagedDiff.files ?? [])
    .flatMap((file) => file.hunks ?? [])
    .flatMap((hunk) => hunk.lines ?? [])
    .map((line) => line.text)
    .join("\n");
  assert.match(stagedText, /beta-staged/, "the staged diff must show HEAD -> index");

  const fixed = await readJSON(baseOrigin, workspaceId, "view", {
    kind: "commit",
    name: fixture.initialCommit,
  });
  assert.equal(fixed.target.working, false, "a commit selection must be a fixed target");
  assert.equal(fixed.target.oid, fixture.initialCommit);

  const fixedFile = await readJSON(baseOrigin, workspaceId, "file", {
    path: partial,
    compare: "committed",
    working: false,
    oid: fixture.initialCommit,
    generation: fixed.generation,
  });
  assert.equal(
    fixedFile.text,
    INITIAL_PARTIAL,
    "the fixed commit must not include the worktree edits",
  );

  return { live, fixed };
}
