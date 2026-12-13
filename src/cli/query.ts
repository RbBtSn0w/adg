import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type { Span } from "@opentelemetry/api";
import { operations, query, type Request } from "../application/query.ts";
import { commandOutcome } from "../command-outcome.ts";

export async function runQuery(args: string[], span: Span) {
  const usage = "adg query <plugins|skills> <list|discover|check|search|inspect|resolve> [name] [--global|--project] [--json|--quiet|--verbose]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return commandOutcome("success");
  }
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      global: { type: "boolean" }, project: { type: "boolean" }, json: { type: "boolean" },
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
  const request: Request = { domain, operation, term };
  const data = await query({ cwd: process.cwd(), home: homedir(), env: process.env,
    scope: values.global ? "global" : "project", span, credentials: "none", network: "offline" }, request);
  if (values.json) console.log(JSON.stringify(data));
  else if (!values.quiet) {
    for (const item of data.items) console.log(item.name, item.state);
    for (const diagnostic of data.diagnostics) console.error(diagnostic.code, diagnostic.remediation);
    if (values.verbose) console.error(data.status, data.items.length);
  }
  return data.status === "success" ? commandOutcome("success") : data.status === "cancelled"
    ? commandOutcome("cancelled") : commandOutcome(data.status === "partial" ? "partial" : "failure",
      data.status === "retryable" ? "dependency" : "user");
}
