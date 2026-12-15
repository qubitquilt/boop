// The embedded OpenCode host the runner calls models through.
//
// One host per process. It runs in-process (no listener), keeps its
// database in a scratch directory, and loads no project config: the
// review clone is never a configuration source. Native OpenCode tools
// are removed per request by the context hook (bridge.ts) and denied by
// policy here, so the only tools a model can reach are the runner's.

// The first import is load-bearing: global-dirs.ts redirects the
// host's XDG global directories to writable scratch before
// @opencode/util snapshots them at module load (the Job's rootfs is
// read-only, so the default $HOME roots cannot be created).
import "./global-dirs.ts";
import { Plugin } from "@opencode/plugin";
import { OpenCode } from "@opencode/sdk";
import { RUNNER_TOOL_NAMES, applySessionSpec, dispatchToolCall, refreshBudget, type SessionSpec } from "./bridge.ts";

export type Host = Awaited<ReturnType<typeof OpenCode.create>>;

// Native OpenCode tools a review must never reach. The hook already
// strips them from each request; these policies make a missed one a
// hard deny instead of a prompt.
const NATIVE_TOOLS = [
  "shell",
  "edit",
  "read",
  "write",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "question",
  "skill",
  "subagent",
  "execute",
  "experimental_image_generate",
] as const;

// Subsystems that would hand the model outside capability. Denied for
// every provider and server; the review never needs them.
const DENY_POLICIES = [
  { action: "mcp.use", resource: "*", effect: "deny" },
  { action: "skill.use", resource: "*", effect: "deny" },
  { action: "plugin.use", resource: "*", effect: "deny" },
  { action: "websearch.use", resource: "*", effect: "deny" },
] as const;

// Registry of per-session specs, read by the executors and the hook.
export class SessionRegistry {
  private readonly specs = new Map<string, SessionSpec>();
  set(sessionID: string, spec: SessionSpec): void {
    this.specs.set(sessionID, spec);
  }
  get(sessionID: string): SessionSpec | undefined {
    return this.specs.get(sessionID);
  }
  delete(sessionID: string): void {
    this.specs.delete(sessionID);
  }
}

const PLUGIN_ID = "boop.runner";
const HOST_READY_TIMEOUT_MS = 30_000;

export function makePlugin(registry: SessionRegistry) {
  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        for (const name of RUNNER_TOOL_NAMES) {
          editor.add({
            name,
            description: `boop runner tool: ${name}`,
            // Overwritten per request by the context hook with the
            // caller's exact schema; this one only admits any object.
            input: { type: "object", properties: {}, additionalProperties: true },
            // Not reachable through Code Mode: the model calls the tool
            // directly, and only the tools the hook offers.
            options: { codemode: false },
            execute: async (input: unknown, context: { sessionID: string }) => {
              const spec = registry.get(context.sessionID);
              if (!spec) {
                return { content: JSON.stringify({ error: "no runner session for this call" }) };
              }
              return dispatchToolCall(spec, name, input);
            },
          });
        }
      });

      await ctx.session.hook("context", async (event) => {
        const spec = registry.get(event.sessionID);
        if (spec) {
          await refreshBudget(spec);
          applySessionSpec(event, spec);
          return;
        }
        // A session this runner did not create gets no tools and no
        // OpenCode system prompt.
        for (const name of Object.keys(event.tools)) delete event.tools[name];
        event.system.length = 0;
      });

      // Titles are cosmetic and cost a model call per session.
      await ctx.session.hook("title", (event) => {
        event.result = "boop review";
      });
    },
  });
}

export type HostOptions = {
  providerID: string;
  apiKey: string;
  baseURL?: string;
  // Custom providers need a package and a model entry; built-in
  // providers ignore both.
  model?: string;
  protocol?: string;
  headers?: Record<string, string>;
  databasePath: string;
  locationDirectory: string;
  registry: SessionRegistry;
  onError?: (message: string) => void;
};

export async function createHost(opts: HostOptions): Promise<Host> {
  const providerSettings: Record<string, unknown> = {};
  if (opts.apiKey) providerSettings.apiKey = opts.apiKey;
  if (opts.baseURL) providerSettings.baseURL = opts.baseURL;
  const providerHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  const providerEntry: Record<string, unknown> = {
    settings: providerSettings,
    ...(Object.keys(providerHeaders).length > 0 ? { headers: providerHeaders } : {}),
  };
  if (opts.providerID === "custom") {
    if (!opts.model) {
      throw new Error("opencode host: a custom provider needs a model id");
    }
    providerEntry.name = "Custom";
    providerEntry.package =
      opts.protocol === "anthropic-compatible"
        ? "@opencode/ai/providers/anthropic-compatible"
        : "@opencode/ai/providers/openai-compatible";
    providerEntry.models = { [opts.model]: {} };
  }

  const policies = [
    ...DENY_POLICIES,
    ...NATIVE_TOOLS.map((tool) => ({ action: "tool.use", resource: `${tool}:*`, effect: "deny" })),
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: opts.providerID, effect: "allow" },
  ];

  const content = JSON.stringify({
    providers: {
      [opts.providerID]: providerEntry,
    },
    policies,
    compaction: { auto: false },
    snapshots: false,
  });

  const host = await OpenCode.create({
    log: {
      level: "error",
      emit: (entry: { message: string }) => opts.onError?.(entry.message),
    },
    database: { path: opts.databasePath },
    config: { project: false, claude: false, content },
    plugins: [makePlugin(opts.registry)],
  });
  try {
    await waitForPluginActivation(host, opts.locationDirectory);
  } catch (err) {
    await host.close().catch(() => undefined);
    throw err;
  }
  return host;
}

// OpenCode 2.5 activates location plugins (including builtin providers,
// config overlays, and boop.runner) asynchronously after create(). Wait
// on plugin.updated before returning so the first model.list() sees the
// activated catalog instead of an empty inventory.
async function waitForPluginActivation(host: Host, locationDirectory: string): Promise<void> {
  const location = { directory: locationDirectory };
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, HOST_READY_TIMEOUT_MS);
  timer.unref?.();

  try {
    const stream = host.events.subscribe({
      types: ["plugin.updated"],
      signal: ac.signal,
    });
    for await (const _event of stream) {
      const plugins = await host.plugin.list({ location });
      const runner = plugins.data.find((p) => p.id === PLUGIN_ID);
      if (!runner) continue;
      if (runner.state.status === "failed") {
        throw new Error(`opencode host: ${PLUGIN_ID} plugin failed to activate: ${runner.state.error}`);
      }
      return;
    }
    throw new Error("opencode host: event stream ended before plugin activation");
  } catch (err) {
    if (timedOut) {
      throw new Error(`opencode host: timed out waiting for ${PLUGIN_ID} plugin activation`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}
