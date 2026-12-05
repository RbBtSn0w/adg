import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { prereleaseChannel } from "./semver.ts";
import { runSubprocessSync } from "./subprocess.ts";

export const PACKAGE_NAME = "@rbbtsn0w/adg";

export interface SelfUpdateOptions {
  beta: boolean;
  dev: boolean;
  tag?: string;
  dryRun: boolean;
  help: boolean;
}

export function parseSelfUpdateArgs(args: string[]): SelfUpdateOptions {
  const options: SelfUpdateOptions = {
    beta: false,
    dev: false,
    tag: undefined,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--beta" || arg === "-b") {
      options.beta = true;
      continue;
    }
    if (arg === "--dev") {
      options.dev = true;
      continue;
    }
    if (arg === "--tag" || arg === "-t") {
      const val = args[++i];
      if (!val || val.startsWith("-")) {
        throw new Error(`flag \`${arg}\` requires a version or dist-tag argument`);
      }
      options.tag = val;
      continue;
    }
    if (arg.startsWith("--tag=")) {
      const val = arg.slice("--tag=".length);
      if (!val) {
        throw new Error(`flag \`--tag\` requires a version or dist-tag argument`);
      }
      options.tag = val;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    throw new Error(arg.startsWith("-")
      ? `unknown flag for \`adg update\`: ${arg}`
      : `adg update takes no positional arguments (got: ${arg})`);
  }
  return options;
}

export type SelfUpdateTargetInput = boolean | { beta?: boolean; dev?: boolean; tag?: string };

export function selfUpdateTarget(target: SelfUpdateTargetInput): string {
  if (typeof target === "boolean") {
    return target ? "beta" : "latest";
  }
  if (target.tag) {
    return target.tag;
  }
  if (target.dev) {
    return "next";
  }
  if (target.beta) {
    return "beta";
  }
  return "latest";
}

export function selfUpdateCommand(
  target: SelfUpdateTargetInput,
  npmBin = "npm"
): { command: string; args: string[] } {
  return {
    command: npmBin,
    args: ["install", "-g", `${PACKAGE_NAME}@${selfUpdateTarget(target)}`, "--no-fund"],
  };
}

export function selfUpdateInvocation(command: string, args: string[], platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32") return { command, args, windowsVerbatimArguments: false };

  // Windows npm and ADG are .cmd shims. Pass one quoted command line to cmd.exe.
  if (args.some(arg => /["%\r\n]/.test(arg))) {
    throw new Error("The version or dist-tag contains characters unsupported by the Windows command shell.");
  }
  const line = [command, ...args.map(arg => `"${arg}"`)].join(" ");
  return { command: "cmd.exe", args: ["/d", "/s", "/v:off", "/c", line], windowsVerbatimArguments: true };
}

export function runSelfUpdateSubprocess(command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) {
  const invocation = selfUpdateInvocation(command, args);
  return runSubprocessSync(invocation.command, invocation.args, {
    ...options,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  }, { captureArgs: !invocation.windowsVerbatimArguments });
}

export function formatSelfUpdateStart(currentVersion: string, target: SelfUpdateTargetInput): string {
  return `Updating ADG ${currentVersion} from ${selfUpdateTarget(target)}…`;
}

export function formatSelfUpdateResult(elapsedMs: number, update?: { from: string; to: string }): string {
  const seconds = `${(elapsedMs / 1000).toFixed(1)}s`;
  if (!update) return `update failed · ${seconds}`;
  if (update.from === update.to) return `ADG ${update.to} is active · ${seconds}`;
  return `Updated ADG ${update.from} → ${update.to} · ${seconds}`;
}

type SelfUpdateVerification =
  | { kind: "verified"; version: string }
  | { kind: "installed-version-unavailable" }
  | { kind: "active-version-unavailable"; version: string }
  | { kind: "version-mismatch"; version: string; activeVersion: string };

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function verifySelfUpdate(npm: string): SelfUpdateVerification {
  const options: SpawnSyncOptionsWithStringEncoding = {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 15_000,
  };
  const list = runSelfUpdateSubprocess(npm, ["ls", "--global", "--depth=0", "--json", PACKAGE_NAME], options);
  if (list.error || list.status === null) return { kind: "installed-version-unavailable" };

  // npm can report dependency problems with a usable package tree on stdout.
  let version: unknown;
  try {
    const listing = JSON.parse(list.stdout) as { dependencies?: Record<string, { version?: unknown }> } | null;
    version = listing?.dependencies?.[PACKAGE_NAME]?.version;
  } catch {
    return { kind: "installed-version-unavailable" };
  }
  if (typeof version !== "string" || !VERSION.test(version)) return { kind: "installed-version-unavailable" };

  const active = runSelfUpdateSubprocess("adg", ["--version"], options);
  const activeVersion = active.stdout?.trim();
  if (active.status !== 0 || active.error || !activeVersion || !VERSION.test(activeVersion)) {
    return { kind: "active-version-unavailable", version };
  }
  return activeVersion === version
    ? { kind: "verified", version }
    : { kind: "version-mismatch", version, activeVersion };
}

/** Actionable next step when npm could not be launched or exited non-zero. */
export function selfUpdateFailureHint(target: SelfUpdateTargetInput): string {
  const { command, args } = selfUpdateCommand(target);
  return `try running it directly: ${command} ${args.join(" ")}\nif that fails with EACCES, npm's global prefix needs write access (or install via a version manager).`;
}

export function selfUpdateHint(latestVersion: string): string {
  const channel = prereleaseChannel(latestVersion);
  if (channel === "beta") return "adg update --beta";
  if (channel === "dev" || channel === "next") return "adg update --dev";
  if (channel) return `adg update --tag ${latestVersion}`;
  return "adg update";
}

export const SELF_UPDATE_USAGE = `adg update — upgrade the ADG CLI

Usage:
  adg update
        Install the latest stable release with npm.
  adg update --beta
  adg update -b
        Install the latest beta release with npm.
  adg update --dev
        Install the latest PR development / canary release (dist-tag: next).
  adg update --tag <tag|version>
  adg update -t <tag|version>
        Install a specific version or dist-tag with npm.
  adg update --dry-run
        Simulate update command without running npm.`;
