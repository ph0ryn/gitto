import { describe, expect, it } from "vite-plus/test";

import {
  ApiError,
  COMPARISONS,
  createClient,
  createEventSource,
  diffURL,
  eventsURL,
  fileURL,
  historyURL,
  isStale,
  parseUpdateEvent,
  searchURL,
  targetParams,
  treeURL,
  viewURL,
} from "./client";

import type {
  ApiResponse,
  Comparison,
  FetchLike,
  FileQuery,
  SearchQuery,
  TargetParams,
  ViewPayload,
} from "./client";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const ID = "Mp_123-G";

const working: TargetParams = { working: true, oid: HEAD, generation: "server/3" };
const fixed: TargetParams = { working: false, oid: OTHER, generation: "server/4" };

type Call = { url: string; init?: RequestInit };

function responder(response: { status?: number; payload?: unknown; text?: string }): {
  calls: Call[];
  fetch: FetchLike;
} {
  const calls: Call[] = [];
  const status = response.status ?? 200;
  const body = response.text ?? JSON.stringify(response.payload);
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    const answer: ApiResponse = {
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(response.payload),
    };
    return Promise.resolve(answer);
  };
  return { calls, fetch };
}

function queryOf(url: string): URLSearchParams {
  const index = url.indexOf("?");
  return new URLSearchParams(index < 0 ? "" : url.slice(index + 1));
}

describe("request URLs", () => {
  it("asks /view for each selector", () => {
    expect(viewURL(ID, { kind: "head", name: "" })).toBe(`/api/w/${ID}/view?kind=head`);
    expect(viewURL(ID, { kind: "branch", name: "feature/x" })).toBe(
      `/api/w/${ID}/view?kind=branch&name=feature%2Fx`,
    );
    expect(viewURL(ID, { kind: "commit", name: OTHER })).toBe(
      `/api/w/${ID}/view?kind=commit&name=${OTHER}`,
    );
  });

  it("repeats the working target and generation on a subordinate read", () => {
    expect(treeURL(ID, { ...working, dir: "" })).toBe(
      `/api/w/${ID}/tree?dir=&working=true&oid=${HEAD}&generation=server%2F3`,
    );
    expect(treeURL(ID, { ...fixed, dir: "src/app" })).toBe(
      `/api/w/${ID}/tree?dir=src%2Fapp&working=false&oid=${OTHER}&generation=server%2F4`,
    );
  });

  it("omits the OID of an unborn HEAD", () => {
    expect(treeURL(ID, { working: true, oid: "", generation: "server/1", dir: "src" })).toBe(
      `/api/w/${ID}/tree?dir=src&working=true&generation=server%2F1`,
    );
  });

  it("asks /history with an empty OID for an unborn HEAD", () => {
    expect(historyURL(ID, { oid: "", offset: 0 })).toBe(`/api/w/${ID}/history?oid=&offset=0`);
    expect(historyURL(ID, { oid: OTHER, offset: 50 })).toBe(
      `/api/w/${ID}/history?oid=${OTHER}&offset=50`,
    );
  });

  it("asks /file for a path, comparison, rename origin and old side", () => {
    const query: FileQuery = {
      ...fixed,
      path: "src/new name.ts",
      compare: "committed",
      oldPath: "src/old name.ts",
      side: "old",
    };
    expect(fileURL(ID, query)).toBe(
      `/api/w/${ID}/file?path=src%2Fnew+name.ts&compare=committed` +
        `&oldPath=src%2Fold+name.ts&side=old&working=false&oid=${OTHER}&generation=server%2F4`,
    );
  });

  it("does not send the default side of a diff line", () => {
    expect(fileURL(ID, { ...working, path: "a.ts", compare: "worktree", side: "new" })).toBe(
      `/api/w/${ID}/file?path=a.ts&compare=worktree&working=true&oid=${HEAD}&generation=server%2F3`,
    );
  });

  it("asks /diff with no path for a whole commit diff", () => {
    expect(diffURL(ID, { ...fixed, compare: "committed" })).toBe(
      `/api/w/${ID}/diff?compare=committed&working=false&oid=${OTHER}&generation=server%2F4`,
    );
    expect(diffURL(ID, { ...working, path: "a.ts", compare: "staged" })).toBe(
      `/api/w/${ID}/diff?path=a.ts&compare=staged&working=true&oid=${HEAD}&generation=server%2F3`,
    );
  });

  it("asks /search with the literal query", () => {
    const query: SearchQuery = { ...working, q: "a+b & c=d #e" };
    expect(searchURL(ID, query)).toBe(
      `/api/w/${ID}/search?q=a%2Bb+%26+c%3Dd+%23e&working=true&oid=${HEAD}&generation=server%2F3`,
    );
  });

  it("keeps unusual paths and search text inside their own parameter", () => {
    const search = searchURL(ID, {
      ...working,
      q: "x&generation=forged&oid=other",
    });
    const searchParams = queryOf(search);
    expect([...searchParams.keys()]).toEqual(["q", "working", "oid", "generation"]);
    expect(searchParams.get("q")).toBe("x&generation=forged&oid=other");
    expect(searchParams.getAll("generation")).toEqual(["server/3"]);
    expect(searchParams.get("oid")).toBe(HEAD);

    const file = fileURL(ID, {
      ...working,
      path: "docs/ü #1?.md",
      compare: "worktree",
    });
    expect(file).not.toContain("#");
    expect(queryOf(file).get("path")).toBe("docs/ü #1?.md");
  });

  it("opens the update stream from the same worktree route", () => {
    expect(eventsURL(ID)).toBe(`/api/w/${ID}/events`);
  });
});

describe("payload helpers", () => {
  const view: ViewPayload = {
    root: "/repo",
    name: "repo",
    target: { working: true, oid: HEAD, head: { oid: HEAD, branch: "main" } },
    refs: [{ name: "main", kind: "branch" }],
    changes: [],
    generation: "server/3",
    version: "0.2.1",
  };

  it("carries the overview target into subordinate reads", () => {
    expect(targetParams(view)).toEqual({ working: true, oid: HEAD, generation: "server/3" });
  });

  it("parses update notifications", () => {
    expect(parseUpdateEvent(JSON.stringify({ generation: "server/5" }))).toEqual({
      generation: "server/5",
    });
    expect(
      parseUpdateEvent(JSON.stringify({ generation: "server/5", error: "watch failed" })),
    ).toEqual({ generation: "server/5", error: "watch failed" });
  });

  it.each([
    ["[]", "no generation"],
    ["null", "not an object"],
    ['{"error":"x"}', "no generation"],
    ['{"generation":5}', "no generation"],
    ['{"generation":"s","error":5}', "error is not a string"],
  ])("rejects a malformed update notification (%s)", (data, message) => {
    expect(() => parseUpdateEvent(data)).toThrow(message);
  });

  it("creates its EventSource from the update URL without React", () => {
    const source = { close() {} } as unknown as EventSource;
    let opened: string | undefined;
    expect(
      createEventSource(ID, (url) => {
        opened = url;
        return source;
      }),
    ).toBe(source);
    expect(opened).toBe(`/api/w/${ID}/events`);
  });
});

describe("client", () => {
  it("builds each route and passes the abort signal", async () => {
    const { calls, fetch } = responder({ payload: {} });
    const client = createClient({ workspaceId: ID, fetch });
    const controller = new AbortController();
    const signal = controller.signal;

    await client.view({ kind: "head", name: "" }, signal);
    await client.tree({ ...working, dir: "src" }, signal);
    await client.history({ oid: "", offset: 0 }, signal);
    await client.file({ ...working, path: "a.ts", compare: "worktree" }, signal);
    await client.diff({ ...fixed, compare: "committed" }, signal);
    await client.search({ ...working, q: "needle" }, signal);

    expect(calls.map((call) => call.url)).toEqual([
      viewURL(ID, { kind: "head", name: "" }),
      treeURL(ID, { ...working, dir: "src" }),
      historyURL(ID, { oid: "", offset: 0 }),
      fileURL(ID, { ...working, path: "a.ts", compare: "worktree" }),
      diffURL(ID, { ...fixed, compare: "committed" }),
      searchURL(ID, { ...working, q: "needle" }),
    ]);
    expect(calls.map((call) => call.init?.signal)).toEqual(Array(6).fill(signal));
  });

  it("returns the decoded payload", async () => {
    const payload = {
      nodes: [{ path: "src", name: "src", kind: "tree" }],
    };
    const { fetch } = responder({ payload });
    const client = createClient({ workspaceId: ID, fetch });
    await expect(client.tree({ ...working, dir: "" })).resolves.toEqual(payload);
  });

  it("distinguishes a stale generation from another failure", async () => {
    const stale = responder({ status: 409, text: "worktree changed; refresh the view\n" });
    const error = await createClient({ workspaceId: ID, fetch: stale.fetch })
      .file({ ...working, path: "a.ts", compare: "worktree" })
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiError);
    const failure = error as ApiError;
    expect(failure.status).toBe(409);
    expect(failure.stale).toBe(true);
    expect(failure.body).toBe("worktree changed; refresh the view\n");
    expect(failure.message).toBe("worktree changed; refresh the view");
    expect(isStale(failure)).toBe(true);
    expect(isStale(new Error("offline"))).toBe(false);
    expect(isStale(undefined)).toBe(false);

    const invalid = responder({ status: 422, text: "invalid directory\n" });
    const other = await createClient({ workspaceId: ID, fetch: invalid.fetch })
      .tree({ ...working, dir: "../.." })
      .catch((caught: unknown) => caught);
    expect(other).toBeInstanceOf(ApiError);
    expect((other as ApiError).stale).toBe(false);
    expect(isStale(other)).toBe(false);
  });

  it("keeps a meaningful message for an empty error body", async () => {
    const { fetch } = responder({ status: 500, text: "" });
    const error = await createClient({ workspaceId: ID, fetch })
      .view({ kind: "head", name: "" })
      .catch((caught: unknown) => caught);
    expect((error as ApiError).message).toBe("HTTP 500");
  });

  it("keeps the comparison list the server accepts", () => {
    const expected: readonly Comparison[] = [
      "worktree",
      "staged",
      "unstaged",
      "untracked",
      "conflict",
      "committed",
    ];
    expect(COMPARISONS).toEqual(expected);
  });
});
