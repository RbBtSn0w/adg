import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { recordTelemetryEvent } from "../telemetry.ts";
import { targetId, type Target } from "../agents/capabilities.ts";
import type { Context } from "./query.ts";

type Layer = "default" | "user" | "project" | "environment" | "cli";
type Format = "text" | "json" | "quiet";
export interface Preferences {
  target?: string;
  format?: string;
}
type Policy = { allowProject: boolean };
export class ConfigError extends Error {}

function load(file: string, layer: "user" | "project") {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile() || stat.size > 16384) throw Error();
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let input: string;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > 16384) throw Error();
      const bytes = Buffer.alloc(opened.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== opened.size) throw Error();
      input = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, opened.size));
    } finally {
      closeSync(fd);
    }
    const doc = parseDocument(input, { schema: "core", uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw Error();
    const map: unknown = doc.toJS({ mapAsMap: true, maxAliasCount: 0 });
    if (!(map instanceof Map)) throw Error();
    const prefs: Preferences & Partial<Policy> = {};
    for (const [key, value] of map) {
      if (layer === "user" && key === "allowProject" && typeof value === "boolean") prefs.allowProject = value;
      else if ((key === "format" || key === "target") && typeof value === "string") prefs[key as keyof Preferences] = value;
      else throw Error();
    }
    return prefs;
  } catch {
    throw new ConfigError(`Invalid ${layer} configuration. Use a small YAML mapping with supported keys only.`);
  }
}

/** Only the query CLI consumes these preferences. No execution settings are accepted. */
export function resolveConfig(ctx: Context, cli: Preferences = {}) {
  const user = load(join(ctx.home, ".agents", "adg.yaml"), "user");
  const policy: Policy = { allowProject: user.allowProject === true };
  const project = policy.allowProject ? load(join(ctx.cwd, ".adg.yaml"), "project") : {};
  const values: { format: Format; target: Target | "none"; allowProject: boolean } =
    { format: "text", target: "none", ...policy };
  const sources: Record<"format" | "target" | "allowProject", Layer> = {
    format: "default", target: "default", allowProject: user.allowProject === undefined ? "default" : "user",
  };
  function apply(layer: Layer, prefs: Preferences) {
    if (prefs.format !== undefined) {
      const value = prefs.format;
      if (value !== "text" && value !== "json" && value !== "quiet") {
        throw new ConfigError(`Invalid ${layer} format. Use text, json or quiet.`);
      }
      values.format = value;
      sources.format = layer;
    }
    if (prefs.target !== undefined) {
      const target = prefs.target === "none" ? undefined : targetId(prefs.target);
      if (!target && prefs.target !== "none") throw new ConfigError(`Unknown ${layer} target. Use claude, codex, antigravity or none.`);
      values.target = target ?? "none";
      sources.target = layer;
    }
  }
  apply("user", user);
  apply("project", project);
  apply("environment", { format: ctx.env.ADG_QUERY_FORMAT, target: ctx.env.ADG_QUERY_TARGET });
  apply("cli", cli);
  recordTelemetryEvent("adg.config.resolve", { "adg.config.project_allowed": policy.allowProject,
    "adg.config.format_source": sources.format, "adg.config.target_source": sources.target }, ctx.span);
  return { values, sources };
}
