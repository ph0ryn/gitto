import { describe, expect, it } from "vite-plus/test";

import config from "./vite.config";

describe("Repository development proxy", () => {
  it("only proxies repository-scoped APIs to the fixed backend", () => {
    const proxies = config.server?.proxy;
    expect(Object.keys(proxies ?? {})).toEqual(["^/api/w/[A-Za-z0-9_-]+/"]);
    const key = "^/api/w/[A-Za-z0-9_-]+/";
    expect(new RegExp(key).test("/api/w/Mp_123-G/events")).toBe(true);
    for (const path of ["/api/w/", "/assets/main.js", "/control/register", "/w/repository"])
      expect(new RegExp(key).test(path)).toBe(false);
    const proxy = proxies?.[key];
    expect(proxy).toMatchObject({ target: "http://127.0.0.1:47319", changeOrigin: true });
  });

  it.each([
    { origin: "http://127.0.0.1:5173", expected: "http://127.0.0.1:47319" },
    { origin: "https://attacker.example", expected: "https://attacker.example" },
    {
      origin: "http://127.0.0.1:5173.attacker.example",
      expected: "http://127.0.0.1:5173.attacker.example",
    },
    { origin: "null", expected: "null" },
    { origin: undefined, expected: undefined },
  ])("only rewrites the exact Vite Origin ($origin)", async ({ origin, expected }) => {
    const proxy = config.server?.proxy?.["^/api/w/[A-Za-z0-9_-]+/"];
    if (!proxy || typeof proxy === "string" || !proxy.bypass)
      throw new Error("Expected the scoped development proxy.");
    const request = { headers: { origin } };
    await proxy.bypass(request, undefined, proxy);
    expect(request.headers.origin).toBe(expected);
  });
});
