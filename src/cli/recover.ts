import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Span } from "@opentelemetry/api";
import { applyRecovery, planRecovery, type RecoveryRequest } from "../application/recovery.ts";
import { safeSegment, type Context } from "../application/query.ts";
import { commandOutcome } from "../command-outcome.ts";

export async function runRecover(args: string[], span: Span) {
  const usage = "adg recover <skills|plugins> <name> --from <backup> [--project|--global] [--dry-run|--apply <plan-id>] [--json|--quiet]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return commandOutcome("success");
  }
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      from: { type: "string" }, apply: { type: "string" }, "dry-run": { type: "boolean" },
      global: { type: "boolean" }, project: { type: "boolean" }, json: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
    } });
  } catch {
    console.error(usage);
    return commandOutcome("failure", "user");
  }
  const { values, positionals: [domain, name, ...extra] } = parsed;
  if ((domain !== "plugins" && domain !== "skills") || !name || !safeSegment(name) || extra.length ||
      (values.global && values.project) || !values.from || (values.apply !== undefined &&
      (values["dry-run"] || !/^[a-f0-9]{64}$/.test(values.apply)))) {
    console.error(usage);
    return commandOutcome("failure", "user");
  }
  const ctx: Context = { cwd: process.cwd(), home: homedir(), scope: values.global ? "global" : "project",
    env: process.env, network: "offline", credentials: "none", span };
  const request: RecoveryRequest = { domain, name, source: resolve(values.from) };
  const data = values.apply ? await applyRecovery(ctx, request, values.apply) : await planRecovery(ctx, request);
  const status = "status" in data ? data.status : data.action;
  if (values.json) console.log(JSON.stringify(data));
  else if (!values.quiet) {
    console.log(name, status);
    if ("reason" in data) {
      console.log(data.reason, data.recovery);
      if (data.requiresApproval) {
        console.log(data.visibility);
        console.log("Create payload only", JSON.stringify(data.writes));
        console.log("Review the backup and lock, then repeat with --apply", data.id);
      }
    } else if (status === "restored" && domain === "plugins") {
      console.log("Payload restored. Projections were not generated. Inspect adg plugins status before authorizing sync.");
    } else if (status === "stale" || status === "failed") console.error("Inspect the target and preview again before retrying.");
  }
  return ["restore", "restored", "keep"].includes(status) ? commandOutcome("success")
    : status === "cancelled" ? commandOutcome("cancelled") : commandOutcome("failure", "user");
}
