#!/usr/bin/env node
import { realpathSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const provenance = readFileSync(join(root, "vendor", "skills", "PROVENANCE.md"), "utf8");
const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const commit = provenance.match(/Vendored commit \| `([0-9a-f]{40})`/)?.[1];
if (!commit) {
  console.error("vendor-upstream: PROVENANCE.md does not contain a full vendored commit.");
  process.exit(1);
}

function run(command, args, cwd, timeout = 300_000, retries = 0) {
  const env = { ...process.env, TMPDIR: realpathSync(tmpdir()), OTEL_SDK_DISABLED: "true", CI: "", DISABLE_TELEMETRY: "1" };
  delete env.CODEX_CI;
  delete env.CODEX_THREAD_ID;

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      console.warn(`Retry attempt ${attempt}/${retries} for ${command} ${args.join(" ")}...`);
    }
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: "inherit",
      timeout,
      env,
      shell: process.platform === "win32",
    });
    if (!result.error && result.status === 0) {
      return;
    }
    lastError = result.error ?? new Error(`${command} exited with status ${result.status}`);
  }
  throw lastError;
}

const scratch = mkdtempSync(join(tmpdir(), "adg-vendor-upstream-"));
const checkout = join(scratch, "vendor", "skills");
try {
  mkdirSync(join(scratch, "vendor"), { recursive: true });
  run("git", ["clone", "--quiet", "--no-checkout", "--depth", "1", "https://github.com/vercel-labs/skills.git", checkout], root, 300_000, 2);
  run("git", ["-C", checkout, "fetch", "--quiet", "--depth", "1", "origin", commit], root, 300_000, 2);
  run("git", ["-C", checkout, "checkout", "--quiet", "FETCH_HEAD"], root);

  run(process.execPath, ["scripts/skills-governance.mjs", "verify", checkout], root);
  const localSrc = join(root, "vendor", "skills", "src");
  const upstreamSrc = join(checkout, "src");
  for (const entry of readdirSync(localSrc, { withFileTypes: true })) {
    cpSync(join(localSrc, entry.name), join(upstreamSrc, entry.name), { recursive: true, force: true });
  }

  // Reproduce the root files that ADG-owned vendor patches import in the real
  // repository layout. Node resolves dependencies for these files from the
  // root, so expose the temporary checkout's node_modules at that level too.
  mkdirSync(join(scratch, "src"));
  cpSync(join(root, "src", "subprocess.ts"), join(scratch, "src", "subprocess.ts"));
  cpSync(join(root, "src", "telemetry.ts"), join(scratch, "src", "telemetry.ts"));
  cpSync(join(root, "package.json"), join(scratch, "package.json"));

  const pnpm = ["--yes", "pnpm@12.18.0"];
  run("npx", [...pnpm, "install", "--frozen-lockfile"], checkout, 300_000, 2);
  const otelDependencies = Object.entries(rootPackage.dependencies)
    .filter(([name]) => name.startsWith("@opentelemetry/"))
    .map(([name, version]) => `${name}@${version}`);
  run("npx", [...pnpm, "add", "--save-dev", ...otelDependencies], checkout, 300_000, 2);
  symlinkSync(
    join(checkout, "node_modules"),
    join(scratch, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );

  // A context-checked patch against public MIT fixtures keeps policy
  // differences reviewable. Fail before testing if any hunk no longer fits.
  run("git", ["apply", "--whitespace=error", join(root, "scripts/vendor-skills-tests.patch")], checkout);
  // ADG uses OTel without the upstream HTTP event and retries private 403s.
  const pattern = '^(?!.*(?:does not invoke the token resolver on a non-rate-limit 403|passes an AbortSignal to fetch and aborts in-flight requests on timeout)$)';
  run("npx", [...pnpm, "exec", "vitest", "run", "--testTimeout=15000", "--testNamePattern", pattern,
    "--exclude", "tests/dist.test.ts"], checkout);
  console.log(`vendor-upstream: local vendored source passed upstream tests at ${commit.slice(0, 12)}. OK`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
