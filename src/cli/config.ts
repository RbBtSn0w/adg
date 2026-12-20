import { homedir } from "node:os";
import type { Span } from "@opentelemetry/api";
import { ConfigError, resolveConfig, type Preferences } from "../application/config.ts";
import type { Context } from "../application/query.ts";
import { commandOutcome } from "../command-outcome.ts";

export function queryConfig(ctx: Context, json = false, preferences: Preferences = {}) {
  try {
    return resolveConfig(ctx, preferences);
  } catch (error) {
    ctx.span?.addEvent("adg.config.invalid", { "adg.result": "failure" });
    const message = error instanceof ConfigError ? error.message : "Unable to load configuration.";
    if (json) console.log(JSON.stringify({ status: "failure", code: "ADG_CONFIG_INVALID", message }));
    else console.error(message);
    return undefined;
  }
}

export const CONFIG_COMMANDS = ["explain", "validate"] as const;

export function runConfig(args: string[], span: Span) {
  const [verb = "explain", ...flags] = args;
  const usage = "adg config <explain|validate> [--json]";
  if (verb === "--help" || verb === "-h") {
    console.log(usage);
    return commandOutcome("success");
  }
  if (!(CONFIG_COMMANDS as readonly string[]).includes(verb) || flags.some(arg => arg !== "--json")) {
    console.error(usage);
    return commandOutcome("failure", "user");
  }
  const json = flags.includes("--json");
  const config = queryConfig({ cwd: process.cwd(), home: homedir(), env: process.env, scope: "project",
    credentials: "none", network: "offline", span }, json);
  if (!config) return commandOutcome("failure", "user");
  if (json) console.log(JSON.stringify(verb === "validate" ? { status: "success" } : config));
  else if (verb === "validate") console.log("Effective configuration is valid.");
  else for (const key of ["target", "format", "allowProject"] as const) {
    console.log(key, config.values[key], "(" + config.sources[key] + ")");
  }
  return commandOutcome("success");
}
