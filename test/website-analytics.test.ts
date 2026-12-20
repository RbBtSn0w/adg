import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

interface AnalyticsDataPoint {
  indexes: string[];
  blobs: string[];
  doubles: number[];
}

interface AnalyticsBinding {
  writeDataPoint: (point: AnalyticsDataPoint) => void;
}

interface PagesRequest extends Request {
  cf?: Record<string, unknown>;
}

interface PagesContext {
  request: PagesRequest;
  env?: { ADG_ANALYTICS?: AnalyticsBinding };
  next: () => Promise<Response>;
}

interface MiddlewareModule {
  onRequest: (context: PagesContext) => Promise<Response>;
  classifyEvent: (request: Request) => { event: string; path: string } | null;
  extractRefererHost: (request: Request, requestUrl: URL) => string;
  buildAnalyticsDataPoint: (request: PagesRequest, response: Response) => AnalyticsDataPoint | null;
}

const repoRoot = resolve(import.meta.dirname, "..");
const headersPath = resolve(repoRoot, "website/_headers");
const middlewareUrl = pathToFileURL(resolve(repoRoot, "website/functions/_middleware.js")).href;
const middleware = (await import(middlewareUrl)) as MiddlewareModule;

function readWebsiteCsp(): string {
  const raw = readFileSync(headersPath, "utf8");
  const match = raw.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  assert.ok(match && match[1], "website/_headers must declare Content-Security-Policy");
  return match[1].trim();
}

function makeRequest(
  url: string,
  init: RequestInit & { cf?: Record<string, unknown> } = {},
): PagesRequest {
  const { cf, ...requestInit } = init;
  const req = new Request(url, requestInit) as PagesRequest;
  if (cf !== undefined) {
    Object.defineProperty(req, "cf", { value: cf, enumerable: true });
  }
  return req;
}

function createMockAnalytics(): { binding: AnalyticsBinding; points: AnalyticsDataPoint[] } {
  const points: AnalyticsDataPoint[] = [];
  return {
    points,
    binding: {
      writeDataPoint(point: AnalyticsDataPoint) {
        points.push(point);
      },
    },
  };
}

test("website/_headers retains strict script-src 'none' CSP and middleware preserves it untouched", async () => {
  const csp = readWebsiteCsp();
  assert.match(csp, /(?:^|;\s*)script-src\s+'none'(?:\s*;|$)/, "CSP must keep strict script-src 'none'");

  const { binding, points } = createMockAnalytics();
  const upstream = new Response("<!doctype html><title>ADG</title>", {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "X-Content-Type-Options": "nosniff",
    },
  });

  const response = await middleware.onRequest({
    request: makeRequest("https://adg.rbbtsn0w.me/"),
    env: { ADG_ANALYTICS: binding },
    next: async () => upstream,
  });

  assert.equal(response, upstream, "middleware must return the static asset Response untouched");
  assert.equal(response.headers.get("Content-Security-Policy"), csp);
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.equal(await response.text(), "<!doctype html><title>ADG</title>");
  assert.equal(points.length, 1);
});

test("classifies landing page, demo video, and demo gif while ignoring untracked assets and continuation ranges", async () => {
  const { binding, points } = createMockAnalytics();

  const cases: Array<{
    url: string;
    method?: string;
    headers?: Record<string, string>;
    status?: number;
    expectedEvent: string | null;
    expectedPath?: string;
  }> = [
    { url: "https://adg.rbbtsn0w.me/", expectedEvent: "page_view", expectedPath: "/" },
    { url: "https://adg.rbbtsn0w.me/index.html", expectedEvent: "page_view", expectedPath: "/" },
    { url: "https://adg.rbbtsn0w.me/assets/workflow.mp4", expectedEvent: "demo_video", expectedPath: "/assets/workflow.mp4" },
    {
      url: "https://adg.rbbtsn0w.me/assets/workflow.mp4",
      headers: { Range: "bytes=0-65535" },
      status: 206,
      expectedEvent: "demo_video",
      expectedPath: "/assets/workflow.mp4",
    },
    {
      url: "https://adg.rbbtsn0w.me/assets/workflow.mp4",
      headers: { Range: "bytes=65536-131071" },
      status: 206,
      expectedEvent: null,
    },
    { url: "https://adg.rbbtsn0w.me/assets/workflow.gif", expectedEvent: "demo_gif", expectedPath: "/assets/workflow.gif" },
    { url: "https://adg.rbbtsn0w.me/styles.css", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/assets/workflow-poster.png", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/assets/favicon.svg", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/robots.txt", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/sitemap.xml", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/", method: "HEAD", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/", method: "POST", expectedEvent: null },
    { url: "https://adg.rbbtsn0w.me/", status: 404, expectedEvent: null },
  ];

  for (const item of cases) {
    const before = points.length;
    const status = item.status ?? 200;
    await middleware.onRequest({
      request: makeRequest(item.url, { method: item.method ?? "GET", headers: item.headers }),
      env: { ADG_ANALYTICS: binding },
      next: async () => new Response("ok", { status }),
    });

    if (item.expectedEvent === null) {
      assert.equal(points.length, before, `expected no event for ${item.method ?? "GET"} ${item.url} (${status})`);
    } else {
      assert.equal(points.length, before + 1, `expected event for ${item.url}`);
      const recorded = points[points.length - 1]!;
      assert.deepEqual(recorded.indexes, [item.expectedEvent]);
      assert.equal(recorded.blobs[0], item.expectedEvent);
      assert.equal(recorded.blobs[1], item.expectedPath);
      assert.deepEqual(recorded.doubles, [1, status]);
    }
  }
});

test("strips query strings, cookies, IP addresses, User-Agent, and Referer paths/credentials", async () => {
  const { binding, points } = createMockAnalytics();
  const request = makeRequest(
    "https://adg.rbbtsn0w.me/index.html?email=alice@example.com&token=ghp_secret123#start",
    {
      headers: {
        Cookie: "session=super-secret-cookie",
        "CF-Connecting-IP": "203.0.113.42",
        "X-Forwarded-For": "198.51.100.7",
        "User-Agent": "Mozilla/5.0 SecretDevice/1.0",
        Authorization: "Bearer top-secret",
        Referer: "https://alice:hunter2@GitHub.com:443/RbBtSn0w/private-repo?secret=xyz#top",
      },
      cf: {
        country: "US",
        city: "San Francisco",
        postalCode: "94107",
        asn: 13335,
      },
    },
  );

  await middleware.onRequest({
    request,
    env: { ADG_ANALYTICS: binding },
    next: async () => new Response("ok", { status: 200 }),
  });

  assert.equal(points.length, 1);
  const point = points[0]!;
  assert.deepEqual(point, {
    indexes: ["page_view"],
    blobs: ["page_view", "/", "github.com", "US"],
    doubles: [1, 200],
  });

  const serialized = JSON.stringify(point);
  for (const forbidden of [
    "alice",
    "example.com",
    "ghp_secret123",
    "super-secret-cookie",
    "203.0.113.42",
    "198.51.100.7",
    "SecretDevice",
    "top-secret",
    "hunter2",
    "private-repo",
    "xyz",
    "San Francisco",
    "94107",
    "13335",
  ]) {
    assert.ok(!serialized.includes(forbidden), `data point must not contain PII/secret: ${forbidden}`);
  }
  assert.equal(
    middleware.buildAnalyticsDataPoint(
      makeRequest("https://adg.rbbtsn0w.me/", { cf: { country: "XX" } }),
      new Response("ok", { status: 200 }),
    )?.blobs[3],
    "unknown",
  );
});

test("normalizes same-origin, IP-literal, invalid, and non-HTTP Referer headers", () => {
  const reqUrl = new URL("https://adg.rbbtsn0w.me/");

  assert.equal(
    middleware.extractRefererHost(makeRequest("https://adg.rbbtsn0w.me/"), reqUrl),
    "direct",
  );
  assert.equal(
    middleware.extractRefererHost(
      makeRequest("https://adg.rbbtsn0w.me/", { headers: { Referer: "https://adg.rbbtsn0w.me/index.html" } }),
      reqUrl,
    ),
    "self",
  );
  assert.equal(
    middleware.extractRefererHost(
      makeRequest("https://adg.rbbtsn0w.me/", { headers: { Referer: "http://192.168.1.50:8080/internal" } }),
      reqUrl,
    ),
    "direct",
  );
  assert.equal(
    middleware.extractRefererHost(
      makeRequest("https://adg.rbbtsn0w.me/", { headers: { Referer: "http://[2001:db8::1]/internal" } }),
      reqUrl,
    ),
    "direct",
  );
  assert.equal(
    middleware.extractRefererHost(
      makeRequest("https://adg.rbbtsn0w.me/", { headers: { Referer: "not a valid url" } }),
      reqUrl,
    ),
    "direct",
  );
  assert.equal(
    middleware.extractRefererHost(
      makeRequest("https://adg.rbbtsn0w.me/", { headers: { Referer: "javascript:alert(1)" } }),
      reqUrl,
    ),
    "direct",
  );
});

test("gracefully no-ops when ADG_ANALYTICS binding is absent or throws", async () => {
  const upstream1 = new Response("static-1", { status: 200 });
  const res1 = await middleware.onRequest({
    request: makeRequest("https://adg.rbbtsn0w.me/"),
    env: {},
    next: async () => upstream1,
  });
  assert.equal(res1, upstream1);

  const upstream2 = new Response("static-2", { status: 200 });
  const res2 = await middleware.onRequest({
    request: makeRequest("https://adg.rbbtsn0w.me/assets/workflow.mp4"),
    next: async () => upstream2,
  });
  assert.equal(res2, upstream2);

  const upstream3 = new Response("static-3", { status: 200 });
  const res3 = await middleware.onRequest({
    request: makeRequest("https://adg.rbbtsn0w.me/"),
    env: {
      ADG_ANALYTICS: {
        writeDataPoint() {
          throw new Error("simulated analytics outage");
        },
      },
    },
    next: async () => upstream3,
  });
  assert.equal(res3, upstream3);
});
