/**
 * Build an isolated worktree for the browser regression.
 *
 * The fixture never uses the gitto repository itself. It creates a temporary
 * repository with one committed file, stages a change to it and then edits the
 * same file again, so the worktree has exactly one file with two comparison
 * sides: staged (HEAD -> index) and unstaged (index -> disk). That shape is the
 * input the two-tab scenario needs.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const PARTIAL_PATH = "src/partial.txt";
export const STABLE_PATH = "src/stable.txt";

export const INITIAL_PARTIAL = "alpha\nbeta\ngamma\n";
export const STAGED_PARTIAL = "alpha\nbeta-staged\ngamma\n";
export const DISK_PARTIAL = "alpha\nbeta-staged\ngamma-disk\n";
export const INITIAL_STABLE = "stable-1\n";
export const EXTERNAL_STABLE = "stable-2\n";

/** Run one Git command in a fixture worktree and return its stdout. */
export async function git(cwd, args, env = {}) {
  const { stdout } = await exec("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function writeText(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, "utf8");
}

/**
 * Create the fixture described above. The returned object exposes the initial
 * commit (the fixed tab's target), the working changes, and the external
 * stage-and-commit operation the scenario performs while the browser is open.
 */
export async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "gitto-e2e-repo-"));
  await git(root, ["init", "--quiet", "--initial-branch=main"]);
  await git(root, ["config", "user.name", "gitto e2e"]);
  await git(root, ["config", "user.email", "e2e@example.invalid"]);
  await git(root, ["config", "commit.gpgsign", "false"]);

  await writeText(join(root, PARTIAL_PATH), INITIAL_PARTIAL);
  await writeText(join(root, STABLE_PATH), INITIAL_STABLE);
  await git(root, ["add", "--all"]);
  await git(root, ["commit", "--quiet", "-m", "initial commit"]);
  const initialCommit = (await git(root, ["rev-parse", "HEAD"])).trim();

  // Stage one line, then edit another line without staging it again.
  await writeText(join(root, PARTIAL_PATH), STAGED_PARTIAL);
  await git(root, ["add", "--", PARTIAL_PATH]);
  await writeText(join(root, PARTIAL_PATH), DISK_PARTIAL);

  return {
    root,
    initialCommit,
    partialPath: PARTIAL_PATH,
    stablePath: STABLE_PATH,

    /** The diff Git reports for the index and for the worktree. */
    async statusSides() {
      const staged = await git(root, ["diff", "--cached", "--name-status", "--", PARTIAL_PATH]);
      const unstaged = await git(root, ["diff", "--name-status", "--", PARTIAL_PATH]);
      return {
        staged: staged.trim(),
        unstaged: unstaged.trim(),
      };
    },

    /**
     * Do what another terminal does while the browser is open: stage the
     * working copy, commit it, then leave an unrelated unstaged change so the
     * live tab has something new to show.
     */
    async stageAndCommitExternally() {
      await git(root, ["add", "--", PARTIAL_PATH]);
      await git(root, ["commit", "--quiet", "-m", "external commit"]);
      const commit = (await git(root, ["rev-parse", "HEAD"])).trim();
      await writeText(join(root, STABLE_PATH), EXTERNAL_STABLE);
      return commit;
    },

    /** The bytes Git reports for one revision of a path. */
    async show(revision, path) {
      return git(root, ["show", `${revision}:${path}`]);
    },

    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}
