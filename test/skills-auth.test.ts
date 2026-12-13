import { test } from "node:test";
import assert from "node:assert/strict";
import { getGitHubToken } from "../vendor/skills/src/lock/global.ts";
import { fetchRepoTree } from "../vendor/skills/src/sources/blob.ts";

test("explicit tokens remain local to github.com; enterprise uses host-scoped gh", async (t) => {
  const previous = process.env;
  process.env = { ...previous, PATH: "", GH_TOKEN: "fixture-secret" };
  delete process.env.GITHUB_TOKEN;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    assert.equal(new Headers(init.headers).has("authorization"), false);
    return new Response("", { status: 404 });
  });
  try {
    assert.equal(getGitHubToken(), "fixture-secret");
    assert.equal(await fetchRepoTree("fixture/private", "main", getGitHubToken, "git.example.org"), null);
    assert.deepEqual(requests, ["https://git.example.org/api/v3/repos/fixture/private/git/trees/main?recursive=1"]);
    delete process.env.GH_TOKEN;
    assert.equal(getGitHubToken(), null);
  } finally {
    process.env = previous;
  }
});
