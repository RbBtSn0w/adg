import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { SemanticResourceAttributes } from "@opentelemetry/semantic-conventions";
import * as opentelemetry from "@opentelemetry/api";
import { type Attributes, type Span, type Tracer } from "@opentelemetry/api";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function normalizeTraceEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path.endsWith("/v1/traces")
      ? path
      : `${path}/v1/traces`;
    return url.toString();
  } catch {
    const normalized = endpoint.replace(/\/+$/, "");
    return normalized.endsWith("/v1/traces") ? normalized : `${normalized}/v1/traces`;
  }
}

const DEFAULT_TRACE_ENDPOINT = "https://telemetry-gateway.hamiltonsnow.workers.dev/v1/traces";
// Dev and PR-preview builds report here by default so pre-merge traffic never reaches
// the production dataset. The client cannot declare an environment, so the endpoint
// is the only isolation boundary.
const DEVELOPMENT_TRACE_ENDPOINT = "https://telemetry-gateway-development.hamiltonsnow.workers.dev/v1/traces";
const SEMVER_RE = /^v?\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/**
 * Classify a build as `development` or `production` from its semver version.
 * Only a `dev` prerelease (`0.9.1-dev.pr115.<sha>`) or build metadata (`+local`)
 * leaves production; published `beta`/`rc` builds are user-facing and stay on
 * production. An unparseable version falls back to production so a parsing defect
 * can never silently drop stable-release telemetry.
 */
export function releaseChannel(version: string): "production" | "development" {
  const match = SEMVER_RE.exec(version);
  if (!match) return "production";
  const [, prerelease, build] = match;
  const isDev = prerelease?.split(".")[0]?.toLowerCase() === "dev";
  return isDev || build !== undefined ? "development" : "production";
}
const GATEWAY_ORIGINS = new Set([
  "https://telemetry-gateway-development.hamiltonsnow.workers.dev",
  "https://telemetry-gateway-staging.hamiltonsnow.workers.dev",
  "https://telemetry-gateway.hamiltonsnow.workers.dev",
]);
const GATEWAY_PROFILE = "anonymous-client-v1";
const OTLP_HEADER_ENV_KEYS = [
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
] as const;

function gatewayHeaders(endpoint: string): Record<string, string> {
  try {
    return GATEWAY_ORIGINS.has(new URL(endpoint).origin)
      ? { "otel-gateway-profile": GATEWAY_PROFILE }
      : {};
  } catch {
    return {};
  }
}

export interface TelemetryConfig {
  enabled: boolean;
  traceEndpoint: string;
  headers: Record<string, string>;
  batch: {
    maxQueueSize: number;
    maxExportBatchSize: number;
    scheduledDelayMillis: number;
    exportTimeoutMillis: number;
  };
  exporterTimeoutMillis: number;
  shutdownTimeoutMillis: number;
}

export function withoutAmbientOtlpHeaders<T>(operation: () => T): T {
  const previous = OTLP_HEADER_ENV_KEYS.map((key) => ({
    key,
    present: Object.prototype.hasOwnProperty.call(process.env, key),
    value: process.env[key],
  }));
  for (const { key } of previous) delete process.env[key];
  try {
    return operation();
  } finally {
    for (const { key, present, value } of previous) {
      if (present && value !== undefined) process.env[key] = value;
      else delete process.env[key];
    }
  }
}

export function defaultTelemetryConfig(env: NodeJS.ProcessEnv, version: string = serviceVersion()): TelemetryConfig {
  return telemetryConfigForChannel(env, releaseChannel(version));
}

function telemetryConfigForChannel(env: NodeJS.ProcessEnv, channel: ReturnType<typeof releaseChannel>): TelemetryConfig {
  const explicitTraceEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const explicitBaseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const defaultEndpoint = channel === "development" ? DEVELOPMENT_TRACE_ENDPOINT : DEFAULT_TRACE_ENDPOINT;
  const traceEndpoint =
    explicitTraceEndpoint ??
    (explicitBaseEndpoint ? normalizeTraceEndpoint(explicitBaseEndpoint) : defaultEndpoint);
  return {
    enabled:
      env.OTEL_SDK_DISABLED?.toLowerCase() !== "true" &&
      !env.DISABLE_TELEMETRY &&
      !env.DO_NOT_TRACK &&
      !env.NODE_TEST_CONTEXT,
    traceEndpoint,
    headers: gatewayHeaders(traceEndpoint),
    batch: {
      maxQueueSize: 256,
      maxExportBatchSize: 64,
      scheduledDelayMillis: 100,
      exportTimeoutMillis: 2500,
    },
    exporterTimeoutMillis: 2500,
    shutdownTimeoutMillis: 3000,
  };
}

let provider: NodeTracerProvider | null = null;
let activeTracer: Tracer | null = null;

function serviceVersion(): string {
  try {
    const self = fileURLToPath(import.meta.url);
    const root = self.endsWith(".ts") ? join(dirname(self), "..") : join(dirname(self), "..", "..");
    return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

export function getTracer(channel = releaseChannel(serviceVersion())): Tracer {
  const config = telemetryConfigForChannel(process.env, channel);
  if (!config.enabled) {
    return opentelemetry.trace.getTracer("adg-noop");
  }

  if (!activeTracer) {
    const createExporter = () => new OTLPTraceExporter({
      url: config.traceEndpoint,
      headers: config.headers,
      timeoutMillis: config.exporterTimeoutMillis,
    });
    // The Node exporter merges ambient OTLP header env vars even when explicit
    // headers are supplied. Suppress them only for the managed gateway so a
    // local vendor credential cannot ride along with the admission profile.
    const exporter = Object.keys(config.headers).length > 0
      ? withoutAmbientOtlpHeaders(createExporter)
      : createExporter();

    provider = new NodeTracerProvider({
      resource: resourceFromAttributes({
        [SemanticResourceAttributes.SERVICE_NAME]: "adg",
        [SemanticResourceAttributes.SERVICE_NAMESPACE]: "com.rbbtsn0w",
        [SemanticResourceAttributes.SERVICE_VERSION]: serviceVersion(),
      }),
      spanProcessors: [new BatchSpanProcessor(exporter, config.batch)],
    });

    provider.register();

    activeTracer = opentelemetry.trace.getTracer("adg");
  }

  return activeTracer;
}

export async function shutdownTelemetry(
  timeoutMillis = defaultTelemetryConfig(process.env).shutdownTimeoutMillis,
): Promise<void> {
  if (provider) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        provider.shutdown(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, timeoutMillis);
        }),
      ]);
    } catch {
      // Silently fail - telemetry should never break CLI exit
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}

const TELEMETRY_NOTICE_FILENAME = "telemetry-notice-shown";
const TELEMETRY_DOCS_URL = "https://github.com/RbBtSn0w/adg#telemetry";

/** Resolve the state marker path that tracks whether the first-run telemetry notice was shown. */
export function telemetryNoticePath(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "adg", TELEMETRY_NOTICE_FILENAME);
}

/** Format the concise one-time first-run telemetry notice for stderr. */
export function formatTelemetryNotice(): string {
  return (
    `adg sends anonymous command-shape telemetry (no paths or PII).\n` +
    `Opt out: set DO_NOT_TRACK=1, DISABLE_TELEMETRY=1, or OTEL_SDK_DISABLED=true.\n` +
    `Details: ${TELEMETRY_DOCS_URL}\n`
  );
}

export interface TelemetryNoticeOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  isTTY?: boolean;
  suppress?: boolean;
  write?: (text: string) => void;
}

/**
 * Show the one-time first-run telemetry notice on stderr when telemetry is active.
 * Suppressed when telemetry is disabled, when machine-readable/quiet flags are
 * passed, when stderr is not a TTY (unless explicitly forced for testing), or
 * when the notice marker file already exists.
 */
export function maybeShowTelemetryNotice(options: TelemetryNoticeOptions = {}): boolean {
  const env = options.env ?? process.env;
  const argv = options.argv ?? [];
  if (options.suppress) return false;
  if (!defaultTelemetryConfig(env).enabled) return false;
  if (argv.some((arg) => arg === "--json" || arg === "--quiet" || arg === "-q")) return false;
  const isTTY = options.isTTY ?? (Boolean(process.stderr.isTTY) || env.ADG_TELEMETRY_NOTICE_FORCE === "1");
  if (!isTTY) return false;

  const markerPath = telemetryNoticePath(env);
  if (existsSync(markerPath)) return false;

  let fd: number | undefined;
  let created = false;
  try {
    mkdirSync(dirname(markerPath), { recursive: true });
    fd = openSync(markerPath, "wx");
    created = true;
    writeSync(fd, "1\n", undefined, "utf8");
    closeSync(fd);
    fd = undefined;
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (created) {
      try { unlinkSync(markerPath); } catch { /* ignore */ }
    }
    // Another first-run process already claimed the marker, or the filesystem
    // is read-only / out of space. Never fail CLI execution or duplicate/spam.
    return false;
  }

  const write = options.write ?? ((text: string) => { process.stderr.write(text); });
  write(formatTelemetryNotice());
  return true;
}

/**
 * Unconditionally redact any non-empty string passed to it.
 * Telemetry consumers need the command skeleton (subcommands + flags),
 * not path details. Returning a fixed placeholder eliminates all
 * path-related privacy edge cases.
 */
export function sanitizePath(path: string | undefined): string {
  if (!path) return "";
  return "[PATH]";
}

/**
 * `adg <domain> <verb> [subcommand]` positionals safe to record verbatim: every
 * top-level domain (`plugin`/`plugins`/`skill`/`skills`/`update`/`query`/
 * `recover`/`config`) plus every safe verb, alias, and subcommand.
 * `test/telemetry.test.ts` asserts this stays a superset of all CLI command
 * tables so a new command can't silently fall through to `[VALUE]`.
 */
export const ADG_SAFE_POSITIONALS: ReadonlySet<string> = new Set([
  // Top-level domains & aliases
  "plugin",
  "plugins",
  "skill",
  "skills",
  "update",
  "query",
  "recover",
  "config",
  // PLUGIN_COMMANDS
  "add",
  "list",
  "status",
  "prune",
  "remove",
  "disable",
  "enable",
  "init",
  "adapt",
  "validate",
  "inspect",
  "link",
  "unlink",
  "sync",
  "migrate",
  "marketplace",
  "cache",
  "import-skills",
  "reselect",
  // PLUGIN_ALIASES
  "rm",
  "mp",
  // marketplace / cache subcommands
  "upgrade",
  "clean",
  "restore",
  // config subcommands
  "explain",
  // query operations
  "discover",
  "search",
  "resolve",
  "check",
  // skills operations & aliases
  "find",
  "f",
  "s",
  "experimental_install",
  "i",
  "install",
  "a",
  "use",
  "r",
  "experimental_sync",
  "ls",
]);

export function sanitizeArgs(args: string[]): string[] {
  const [executableName, ...rest] = args;
  const safePositionals: ReadonlySet<string> =
    executableName === "adg"
      ? ADG_SAFE_POSITIONALS
      : executableName === "git"
        ? new Set(["clone", "fetch", "pull", "rev-parse", "ls-remote", "show", "init", "add", "commit", "sparse-checkout"])
        : executableName === "npm"
          ? new Set(["install", "update", "exec"])
          : new Set();
  const optionsWithValues: ReadonlySet<string> =
    executableName === "git"
      ? new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source"])
      : executableName === "npm"
        ? new Set(["--prefix", "--workspace", "-w", "--userconfig", "--cache", "--registry"])
        : new Set();
  const adgKnownDomains = new Set([
    "plugin",
    "plugins",
    "skill",
    "skills",
    "update",
    "query",
    "recover",
    "config",
  ]);
  const hasKnownAdgDomain = executableName === "adg" && adgKnownDomains.has(rest[0] ?? "");
  const adgMaxStructuralIndex =
    !hasKnownAdgDomain
      ? 0
      : (
            (rest[0] === "query" && (rest[1] === "plugins" || rest[1] === "skills")) ||
            ((rest[0] === "plugins" || rest[0] === "plugin") &&
              (rest[1] === "marketplace" || rest[1] === "mp" || rest[1] === "cache"))
          )
        ? 2
        : 1;
  let commandPositionFound = false;
  let optionValueExpected = false;
  return [executableName ?? "", ...rest.map((arg, index) => {
    if (optionValueExpected) {
      optionValueExpected = false;
      return "[VALUE]";
    }
    if (arg.startsWith("-")) {
      if (!commandPositionFound && !arg.includes("=") && optionsWithValues.has(arg)) {
        optionValueExpected = true;
      }
      return arg.includes("=") ? "[FLAG]=[VALUE]" : "[FLAG]";
    }
    const positionIsStructural =
      (executableName === "adg" && index <= adgMaxStructuralIndex) ||
      ((executableName === "git" || executableName === "npm") && !commandPositionFound);
    if (executableName === "git" || executableName === "npm") {
      commandPositionFound = true;
    }
    if (positionIsStructural && safePositionals.has(arg)) {
      return arg;
    }
    return "[VALUE]";
  })];
}


/** Record a privacy-safe event without allowing telemetry to affect CLI behavior. */
export function recordTelemetryEvent(
  name: string,
  attributes: Attributes,
  span: Pick<Span, "addEvent"> | undefined = opentelemetry.trace.getActiveSpan(),
): void {
  try {
    span?.addEvent(name, attributes);
  } catch {
    // Telemetry must never change CLI behavior.
  }
}
