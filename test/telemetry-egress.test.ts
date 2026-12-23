import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { telemetryNoticePath } from "../src/telemetry.ts";
import { writeUpdateCache } from "../src/update-check.ts";
import { tmp } from "./helpers.ts";
import { spawnAdg } from "./sandbox-helpers.mjs";

interface CollectorRequest {
  method: string;
  url: string;
  contentType: string;
  bodyBytes: number;
}

interface LocalCollector {
  endpoint: string;
  getRequests: () => Promise<CollectorRequest[]>;
  resetRequests: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Run a local HTTP OTLP collector on 127.0.0.1:0 inside a Worker thread so its
 * event loop stays responsive while the test thread runs `spawnAdg()` (which
 * uses `spawnSync` to keep subprocess isolation consistent across the suite).
 */
async function startLocalCollector(): Promise<LocalCollector> {
  const workerCode = `
    import { createServer } from "node:http";
    import { parentPort } from "node:worker_threads";

    const requests = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          contentType: String(req.headers["content-type"] ?? ""),
          bodyBytes: Buffer.concat(chunks).length,
        });
        res.writeHead(200, { "Content-Type": "application/x-protobuf" });
        res.end();
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      parentPort.postMessage({ type: "ready", port: addr.port });
    });

    parentPort.on("message", (msg) => {
      if (msg.type === "get") {
        parentPort.postMessage({ type: "requests", id: msg.id, requests: [...requests] });
      } else if (msg.type === "reset") {
        requests.length = 0;
        parentPort.postMessage({ type: "reset-ok", id: msg.id });
      } else if (msg.type === "close") {
        server.close(() => {
          parentPort.postMessage({ type: "closed", id: msg.id });
        });
      }
    });
  `;

  const worker = new Worker(workerCode, { eval: true });
  const port = await new Promise<number>((resolve, reject) => {
    worker.once("message", (msg: { type: string; port?: number }) => {
      if (msg.type === "ready" && typeof msg.port === "number") resolve(msg.port);
      else reject(new Error(`Unexpected collector message: ${JSON.stringify(msg)}`));
    });
    worker.once("error", reject);
  });

  let nextId = 1;
  const rpc = <T>(payload: Record<string, unknown>, responseType: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const onMessage = (msg: { type: string; id?: number; requests?: CollectorRequest[] }) => {
        if (msg.id !== id || msg.type !== responseType) return;
        worker.off("message", onMessage);
        worker.off("error", onError);
        resolve(msg as unknown as T);
      };
      const onError = (err: Error) => {
        worker.off("message", onMessage);
        reject(err);
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.postMessage({ ...payload, id });
    });

  return {
    endpoint: `http://127.0.0.1:${port}/v1/traces`,
    async getRequests() {
      const res = await rpc<{ requests: CollectorRequest[] }>({ type: "get" }, "requests");
      return res.requests;
    },
    async resetRequests() {
      await rpc({ type: "reset" }, "reset-ok");
    },
    async close() {
      await rpc({ type: "close" }, "closed");
      await worker.terminate();
    },
  };
}

function baseTelemetryEnv(stateHome: string, endpoint: string): Record<string, string> {
  // Pre-seed a fresh update-check cache so the CLI does not schedule a
  // background registry fetch during the test.
  writeUpdateCache({ latestVersion: "0.0.0", checkedAt: new Date().toISOString() }, { XDG_STATE_HOME: stateHome });
  return {
    XDG_STATE_HOME: stateHome,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
    // Explicitly clear NODE_TEST_CONTEXT and opt-out vars inherited from the
    // test runner or developer shell so each case tests its exact condition.
    NODE_TEST_CONTEXT: "",
    DO_NOT_TRACK: "",
    DISABLE_TELEMETRY: "",
    OTEL_SDK_DISABLED: "",
    ADG_TELEMETRY_NOTICE_FORCE: "",
  };
}

test("CLI telemetry exports when enabled and has strictly zero egress when opted out", async (t) => {
  const root = tmp();
  const collector = await startLocalCollector();
  t.after(async () => {
    await collector.close();
    rmSync(root, { recursive: true, force: true });
  });

  const storeDir = join(root, "plugins");
  const stateHome = join(root, "state");

  // Positive control: with telemetry enabled, the real CLI exports spans to the local collector.
  const enabledRun = spawnAdg(["plugins", "list", "--dir", storeDir], {
    isolationRoot: root,
    cwd: root,
    timeout: 10_000,
    env: baseTelemetryEnv(stateHome, collector.endpoint),
  });
  assert.ifError(enabledRun.result.error);
  assert.equal(enabledRun.result.status, 0, enabledRun.result.stderr);
  const enabledRequests = await collector.getRequests();
  assert.ok(enabledRequests.length >= 1, "expected enabled CLI run to send at least 1 OTLP trace request");
  assert.equal(enabledRequests[0]?.contentType, "application/x-protobuf");

  // Zero-egress guarantee: each opt-out variable must prevent any HTTP request.
  for (const [label, override] of [
    ["DO_NOT_TRACK=1", { DO_NOT_TRACK: "1" }],
    ["DISABLE_TELEMETRY=1", { DISABLE_TELEMETRY: "1" }],
    ["OTEL_SDK_DISABLED=true", { OTEL_SDK_DISABLED: "true" }],
  ] as const) {
    await collector.resetRequests();
    const optedOutRun = spawnAdg(["plugins", "list", "--dir", storeDir], {
      isolationRoot: root,
      cwd: root,
      timeout: 10_000,
      env: { ...baseTelemetryEnv(stateHome, collector.endpoint), ...override },
    });
    assert.ifError(optedOutRun.result.error);
    assert.equal(optedOutRun.result.status, 0, `${label}: ${optedOutRun.result.stderr}`);
    const requests = await collector.getRequests();
    assert.equal(requests.length, 0, `${label} must produce 0 HTTP requests, got ${requests.length}`);
  }
});

test("CLI first-run telemetry notice prints once when enabled and is suppressed on repeat, --json, or opt-out", async (t) => {
  const root = tmp();
  const collector = await startLocalCollector();
  t.after(async () => {
    await collector.close();
    rmSync(root, { recursive: true, force: true });
  });

  const storeDir = join(root, "plugins");

  // 1. First interactive enabled run: prints notice to stderr and creates marker file.
  const firstState = join(root, "state-first");
  const firstRun = spawnAdg(["plugins", "list", "--dir", storeDir], {
    isolationRoot: root,
    cwd: root,
    timeout: 10_000,
    env: { ...baseTelemetryEnv(firstState, collector.endpoint), ADG_TELEMETRY_NOTICE_FORCE: "1" },
  });
  assert.ifError(firstRun.result.error);
  assert.equal(firstRun.result.status, 0, firstRun.result.stderr);
  assert.match(firstRun.result.stderr, /anonymous command-shape telemetry/i);
  assert.match(firstRun.result.stderr, /DO_NOT_TRACK=1/);
  assert.match(firstRun.result.stderr, /DISABLE_TELEMETRY=1/);
  assert.match(firstRun.result.stderr, /OTEL_SDK_DISABLED=true/);
  assert.equal(existsSync(telemetryNoticePath({ XDG_STATE_HOME: firstState })), true);

  // 2. Second run with the same state home: notice is suppressed.
  const secondRun = spawnAdg(["plugins", "list", "--dir", storeDir], {
    isolationRoot: root,
    cwd: root,
    timeout: 10_000,
    env: { ...baseTelemetryEnv(firstState, collector.endpoint), ADG_TELEMETRY_NOTICE_FORCE: "1" },
  });
  assert.ifError(secondRun.result.error);
  assert.equal(secondRun.result.status, 0, secondRun.result.stderr);
  assert.doesNotMatch(secondRun.result.stderr, /anonymous command-shape telemetry/i);

  // 3. --json suppresses the notice and does not create the marker file.
  const jsonState = join(root, "state-json");
  const jsonRun = spawnAdg(["plugins", "list", "--dir", storeDir, "--json"], {
    isolationRoot: root,
    cwd: root,
    timeout: 10_000,
    env: { ...baseTelemetryEnv(jsonState, collector.endpoint), ADG_TELEMETRY_NOTICE_FORCE: "1" },
  });
  assert.ifError(jsonRun.result.error);
  assert.equal(jsonRun.result.status, 0, jsonRun.result.stderr);
  assert.doesNotMatch(jsonRun.result.stderr, /anonymous command-shape telemetry/i);
  assert.equal(existsSync(telemetryNoticePath({ XDG_STATE_HOME: jsonState })), false);

  // 4. Opt-out env vars suppress the notice and do not create the marker file.
  for (const [suffix, override] of [
    ["dnt", { DO_NOT_TRACK: "1" }],
    ["disable", { DISABLE_TELEMETRY: "1" }],
    ["otel", { OTEL_SDK_DISABLED: "true" }],
  ] as const) {
    const optOutState = join(root, `state-${suffix}`);
    const optOutRun = spawnAdg(["plugins", "list", "--dir", storeDir], {
      isolationRoot: root,
      cwd: root,
      timeout: 10_000,
      env: { ...baseTelemetryEnv(optOutState, collector.endpoint), ADG_TELEMETRY_NOTICE_FORCE: "1", ...override },
    });
    assert.ifError(optOutRun.result.error);
    assert.equal(optOutRun.result.status, 0, optOutRun.result.stderr);
    assert.doesNotMatch(optOutRun.result.stderr, /anonymous command-shape telemetry/i);
    assert.equal(existsSync(telemetryNoticePath({ XDG_STATE_HOME: optOutState })), false);
  }

  // 5. Resolved query format (e.g. ADG_QUERY_FORMAT=quiet/json) suppresses notice and marker.
  for (const queryFormat of ["quiet", "json"] as const) {
    const queryState = join(root, `state-query-${queryFormat}`);
    const queryHome = join(root, `home-query-${queryFormat}`);
    mkdirSync(queryHome, { recursive: true });
    const queryRun = spawnAdg(["query", "plugins", "list"], {
      isolationRoot: root,
      cwd: root,
      timeout: 10_000,
      env: {
        ...baseTelemetryEnv(queryState, collector.endpoint),
        HOME: queryHome,
        USERPROFILE: queryHome,
        ADG_TELEMETRY_NOTICE_FORCE: "1",
        ADG_QUERY_FORMAT: queryFormat,
        ADG_QUERY_TARGET: "none",
      },
    });
    assert.ifError(queryRun.result.error);
    assert.equal(queryRun.result.status, 0, queryRun.result.stderr);
    assert.doesNotMatch(queryRun.result.stderr, /anonymous command-shape telemetry/i);
    assert.equal(existsSync(telemetryNoticePath({ XDG_STATE_HOME: queryState })), false);
  }
});
