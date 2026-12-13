import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchRepoTree, resetRepoTreeAuthState } from "../vendor/skills/src/sources/blob.ts";

// Try anonymous refs before falling back to credentials. ADG also retries
// a permission-denied 403, in addition to upstream's 401, 404 and rate limit.
type FetchStub = (url: string, init: { headers: Record<string, string> }) => Promise<unknown>;

function withFetch(stub: FetchStub, fn: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  const path = process.env.PATH;
  process.env.PATH = "";
  (globalThis as { fetch: unknown }).fetch = stub as unknown;
  resetRepoTreeAuthState();
  return fn().finally(() => {
    process.env.PATH = path;
    (globalThis as { fetch: unknown }).fetch = real;
    resetRepoTreeAuthState();
  });
}

const okTree = {
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({ sha: "deadbeef", tree: [{ path: "skills/x/SKILL.md", type: "blob" }] }),
};
const notFound = {
  ok: false,
  status: 404,
  headers: { get: () => null },
  json: async () => ({}),
};

for (const status of [401, 403, 404]) test(`private repo: anonymous ${status} triggers an authenticated retry that succeeds`, async () => {
  let sawAuthHeader = false;
  await withFetch(
    async (_url, init) => {
      const auth = init.headers["Authorization"];
      if (auth) {
        sawAuthHeader = true;
        return okTree; // token unlocks the private repo
      }
      return { ...notFound, status }; // anonymous request can't see it
    },
    async () => {
      const tree = await fetchRepoTree("owner/private", "main", () => "ghp_testtoken");
      assert.ok(tree, "expected a tree once authenticated");
      assert.equal(tree!.sha, "deadbeef");
      assert.ok(sawAuthHeader, "expected the retry to send an Authorization header");
    },
  );
});

test("anonymous branch fallback finishes before consulting credentials", async () => {
  let tokenCalls = 0;
  await withFetch(
    async (url) => url.includes("/master?") ? okTree : notFound,
    async () => {
      const tree = await fetchRepoTree("owner/public", undefined, () => {
        tokenCalls++;
        return "fixture-token";
      });
      assert.equal(tree?.sha, "deadbeef");
      assert.equal(tokenCalls, 0);
    },
  );
});

test("private repo: no token available yields null (no false success)", async () => {
  await withFetch(
    async (_url, _init) => notFound,
    async () => {
      const tree = await fetchRepoTree("owner/private", "main", () => null);
      assert.equal(tree, null);
    },
  );
});

test("an enterprise rate limit does not force authenticated requests to github.com", async () => {
  let tokenCalls = 0;
  await withFetch(async url => url.startsWith("https://api.github.com/") ? okTree :
    { ...notFound, status: 403, headers: { get: () => "0" } }, async () => {
    await fetchRepoTree("owner/limited", "main", undefined, "enterprise.example.org");
    const result = await fetchRepoTree("owner/public", "main", () => {
      tokenCalls++;
      return null;
    }, "github.com");
    assert.equal(result?.sha, "deadbeef");
    assert.equal(tokenCalls, 0);
  });
});
