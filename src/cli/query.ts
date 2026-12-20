import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type { Span } from "@opentelemetry/api";
import { queryConfig } from "./config.ts";
import { operations, query, type Request, type Context } from "../application/query.ts";
import { commandOutcome } from "../command-outcome.ts";
import { maybeShowTelemetryNotice } from "../telemetry.ts";

export async function runQuery(args: string[], span: Span) {
  const usage = "adg query <plugins|skills> <list|discover|check|search|inspect|resolve> [name] [--target <agent|none>] [--global|--project] [--json|--quiet|--verbose]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return commandOutcome("success");
  }
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      target: { type: "string" }, global: { type: "boolean" }, project: { type: "boolean" }, json: { type: "boolean" },
      quiet: { type: "boolean", short: "q" }, verbose: { type: "boolean", short: "v" },
    } });
  } catch {
    console.error(usage);
    return commandOutcome("failure", "user");
  }
  const { values, positionals: [domain, op, term, ...extra] } = parsed;
  const operation = operations.find(o => o === op);
  if ((domain !== "plugins" && domain !== "skills") || !operation || extra.length ||
      (values.global && values.project) || (term !== undefined) !== ["resolve", "inspect", "search"].includes(operation)) {
    console.error(usage);
    return commandOutcome("failure", "user");
  }
  const ctx: Context = { cwd: process.cwd(), home: homedir(), env: process.env,
    scope: values.global ? "global" : "project", span, credentials: "none", network: "offline" };
  const config = queryConfig(ctx, values.json, {
    target: values.target, format: values.json ? "json" : values.quiet ? "quiet" : values.verbose ? "text" : undefined,
  });
  if (!config) return commandOutcome("failure", "user");
  const { format, target } = config.values;
  maybeShowTelemetryNotice({ argv: args, suppress: format === "quiet" || format === "json" });
  const request: Request = { domain, operation, term, target: target === "none" ? undefined : target };
  const data = await query(ctx, request);
  if (format === "json") console.log(JSON.stringify(data));
  else if (format !== "quiet") {
    if (data.agent) console.log(data.agent.displayName, data.agent.detected ? "detected" : "not detected", "activation unchecked");
    for (const item of data.items) console.log(item.name, item.state, ...(item.supported ? [item.supported.join(",") || "no supported components"] : []));
    for (const diagnostic of data.diagnostics) console.error(diagnostic.code, diagnostic.remediation);
    if (values.verbose) console.error(data.status, data.items.length);
  }
  return data.status === "success" ? commandOutcome("success") : data.status === "cancelled"
    ? commandOutcome("cancelled") : commandOutcome(data.status === "partial" ? "partial" : "failure",
      data.status === "retryable" ? "dependency" : "user");
}
