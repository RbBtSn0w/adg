import { isAbsolute, join } from "node:path";
import type { AgentType } from "../../vendor/skills/src/types.ts";
import { ADAPTER_COMPONENTS, ADAPTER_TARGETS, type AdapterTarget } from "../adapters/index.ts";
import { recordTelemetryEvent } from "../telemetry.ts";
import type { Context } from "../application/query.ts";
import { getAgent } from "./registry.ts";
import type { Agent } from "./types.ts";

export type Target = AdapterTarget;
export const TARGET_ALIASES: Record<string, AdapterTarget> = {
  anthropic: "claude", openai: "codex", agy: "antigravity", gemini: "antigravity",
};

interface Definition {
  skillsId: AgentType;
  load: () => Promise<Agent>;
  homeKey: string;
  homeFolder: string;
  project: string;
  global: (home: string, config: string) => string;
}

const definitions: Record<Target, Definition> = {
  claude: { skillsId: "claude-code", load: async () => (await import("./claude.ts")).claudeAgent,
    homeKey: "CLAUDE_CONFIG_DIR", homeFolder: ".claude", project: ".claude/skills",
    global: (_, config) => join(config, "skills") },
  codex: { skillsId: "codex", load: async () => (await import("./codex.ts")).codexAgent,
    homeKey: "CODEX_HOME", homeFolder: ".codex", project: ".agents/skills",
    global: home => join(home, ".agents/skills") },
  antigravity: { skillsId: "antigravity", load: async () => (await import("./antigravity.ts")).antigravityAgent,
    homeKey: "GEMINI_HOME", homeFolder: ".gemini", project: ".agents/skills",
    global: home => join(home, ".gemini/config/skills") },
};

export function targetId(name: string): Target | undefined {
  if (Object.hasOwn(TARGET_ALIASES, name)) return TARGET_ALIASES[name];
  return ADAPTER_TARGETS.find(id => id === name || definitions[id].skillsId === name);
}

/** Allocate per request. Adapter modules are shared, observations are not. */
export function capabilities(ctx: Context) {
  const { home, cwd, scope, span } = ctx;
  const env = { ...ctx.env };
  async function inspect(id: Target) {
    const definition = definitions[id];
    const config = env[definition.homeKey]?.trim() || join(home, definition.homeFolder);
    if (![home, cwd, config].every(isAbsolute)) throw Error("Absolute agent roots required");
    // Honor an adapter already registered by the plugin host. An offline-only
    // invocation imports just the requested built-in adapter.
    const agent = getAgent(id) ?? await definition.load();
    const detected = agent.detect({ [definition.homeKey]: config });
    const components = [...ADAPTER_COMPONENTS[agent.adaptTarget]];
    return {
      skillsDir: scope === "global" ? definition.global(home, config) : join(cwd, definition.project),
      evidence: {
        id, displayName: agent.displayName, skillsId: definition.skillsId, detected,
        components, registration: id === "antigravity" ? "directory" : "native",
        pluginScope: id === "codex" ? "global" : scope,
        verification: Boolean(agent.inspectPlugins || agent.listInstalled),
        retrySafe: [...(agent.retrySafeOperations ?? [])],
        availability: "unchecked", activation: "unchecked",
      },
    };
  }
  const cache = new Map<Target, ReturnType<typeof inspect>>();
  return (id: Target) => {
    const found = cache.get(id);
    recordTelemetryEvent("adg.agent.inspect", { "adg.cache.hit": Boolean(found) }, span);
    if (found) return found;
    const pending = inspect(id);
    cache.set(id, pending);
    return pending;
  };
}
