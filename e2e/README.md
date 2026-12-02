# Browser E2E

This directory holds the two-tab browser regression described in
[the verification criteria](../docs/verification.md): one tab shows a partially
staged file in the live worktree, another reads a fixed commit by full object
ID, an external stage and commit happen while both are open, and the working
tab catches up while the fixed tab keeps its text, selected line and URL. The
fixed tab then returns through **Back to HEAD**.

While both tab subscriptions are live, the scenario also runs `gitto --stop`,
checks that the port is free and `gitto --status` reports stopped, restarts
through the CLI and requires the same workspace URL. Both tabs must show the
connection-lost state, keep their text and URLs, and recover without a page
reload.

Playwright Core drives an already installed system Chrome or Chromium. It never
downloads or installs a browser. Every request the page makes outside this run's
loopback origin is aborted, so the test needs no network at runtime.

## Setup

```sh
pnpm --dir e2e install --frozen-lockfile
```

Build a gitto binary that contains the web assets and the authenticated
`--status`/`--stop` commands; `GITTO_BIN` must point at it.

```sh
pnpm --dir web install --frozen-lockfile
pnpm --dir web build
go build -o /tmp/gitto-e2e ./cmd/gitto
```

## Run

```sh
GITTO_BIN=/tmp/gitto-e2e pnpm --dir e2e test:e2e
```

Set `GITTO_CHROME` to an explicit Chrome or Chromium executable when the
standard installation paths on the host are wrong:

```sh
GITTO_BIN=/tmp/gitto-e2e \
GITTO_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
pnpm --dir e2e test:e2e
```

The runner refuses to continue when `GITTO_BIN` is missing or not executable,
when no system browser is found, or when the selected loopback port is taken.

## Isolation and cleanup

- The runner asks the kernel for a free loopback port and passes it, together
  with a temporary `GITTO_DATA_DIR`, only to the gitto CLI it starts
  (`GITTO_TEST_PORT`). The default user data directory and any user daemon on
  the normal port are never touched.
- A temporary executable named `open` (macOS) or `xdg-open` (Linux) is placed
  first in the child `PATH`; it records the URL gitto asks the desktop to open.
  No real browser window is opened by the CLI.
- The daemon is identified by the control secret written into this run's data
  directory. Teardown re-checks that secret and stops only that listener through
  the real `gitto --stop`; no PID lookup or signal is used. A listener that does
  not prove ownership is left running and reported.
- The CLI contract is checked directly: `--status` prints `gitto is running` or
  `gitto is stopped` with exit 0, `--stop` prints `gitto stopped` or
  `gitto is already stopped`, and an error exit is nonzero. The same
  `GITTO_DATA_DIR` and `GITTO_TEST_PORT` are used for every command.
- A separate real-process check starts `gitto --stop` and a regular open of the
  same worktree together in both start orders. The open must succeed; the run
  must end as either one daemon or a fully stopped run with no listener, and a
  stopped run must restart at the same URL.
- The fixture repository lives in the system temp directory and is removed
  after the run. On failure, screenshots and the run directory path are printed
  and the directory is kept for inspection.

## Offline helper checks

```sh
pnpm --dir e2e test
```

These checks need no built gitto binary and no browser app. They cover the
partially staged Git fixture, external stage-and-commit, fake browser URL
capture, test-port selection and collision reporting, `GITTO_CHROME` resolution,
launching system Chrome through Playwright Core, the documented `--status` and
`--stop` output and error handling, and the rule that teardown leaves a listener
it does not own alone.
