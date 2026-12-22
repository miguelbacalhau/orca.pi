import * as fs from "node:fs";
import * as path from "node:path";
import { createFauxCore, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
  type AgentSessionRuntime,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionAPI,
  type ExtensionUIContext,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

export interface PiOptions {
  cwd: string;
  /** Wires the modules under test, as the root entry does. */
  wire: (pi: ExtensionAPI) => void;
  /** An extension loaded before the one under test, or after it. */
  before?: (pi: ExtensionAPI) => void;
  after?: (pi: ExtensionAPI) => void;
  session?: SessionManager;
  mode?: "rpc" | "tui";
  /** Pi's settings, over those that keep it from compacting on its own. */
  settings?: Parameters<typeof SettingsManager.inMemory>[0];
}

/**
 * A real pi session around `wire`: pi's own agent loop, tools, extension
 * runner and session files, with a scripted model and no terminal. What is
 * asserted through it holds for pi's order of events, not for a stub's.
 */
export async function startPi(options: PiOptions) {
  const agentDir = path.join(path.dirname(options.cwd), "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const faux = createFauxCore({
    provider: "faux",
    api: "faux",
    models: [{ id: "scripted", name: "Scripted" }],
  });
  /** What the model was sent, one JSON text per request. */
  const requests: string[] = [];
  const provider = (pi: ExtensionAPI) => {
    pi.registerProvider("faux", {
      baseUrl: "http://faux.invalid",
      apiKey: "faux",
      api: "faux",
      streamSimple: (model, context, opts) => {
        requests.push(JSON.stringify(context.messages));
        return faux.streamSimple(model, context, opts);
      },
      models: [
        {
          id: "scripted",
          name: "Scripted",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 8000,
        },
      ],
    });
  };
  /** The live extension API: a session replacement loads another. */
  let api: ExtensionAPI | undefined;
  const factories = [
    provider,
    ...(options.before ? [options.before] : []),
    (pi: ExtensionAPI) => {
      api = pi;
      options.wire(pi);
    },
    ...(options.after ? [options.after] : []),
  ];
  const ui = {
    notify: vi.fn(),
    setStatus: vi.fn(),
    select: vi.fn(async (): Promise<string | undefined> => undefined),
    confirm: vi.fn(async () => false),
    input: vi.fn(async (): Promise<string | undefined> => undefined),
    setWidget: vi.fn(),
    setHeader: vi.fn(),
    setFooter: vi.fn(),
    setEditorComponent: vi.fn(),
    getEditorComponent: () => undefined,
    getToolsExpanded: () => false,
  };
  const errors: string[] = [];
  const runtime: AgentSessionRuntime = await createAgentSessionRuntime(
    async ({ cwd, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: false, keepRecentTokens: 1 },
          ...options.settings,
        }),
        resourceLoaderOptions: {
          extensionFactories: factories,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
        model: services.modelRuntime.getModel("faux", "scripted"),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    {
      cwd: options.cwd,
      agentDir,
      sessionManager:
        options.session ??
        SessionManager.create(options.cwd, path.join(agentDir, "s")),
    },
  );
  const bind = async () => {
    await runtime.session.bindExtensions({
      uiContext: ui as unknown as ExtensionUIContext,
      mode: options.mode ?? "rpc",
      commandContextActions: {
        waitForIdle: () => runtime.session.waitForIdle(),
        newSession: (o) => runtime.newSession(o),
        fork: (id, o) => runtime.fork(id, o),
        navigateTree: async (id, o) => {
          const { cancelled } = await runtime.session.navigateTree(id, o);
          return { cancelled };
        },
        switchSession: (file, o) => runtime.switchSession(file, o),
        reload: () => runtime.session.reload(),
      },
      onError: (error) => errors.push(`${error.event}: ${error.error}`),
    });
  };
  runtime.setRebindSession(bind);
  await bind();
  return {
    runtime,
    ui,
    errors,
    requests,
    get session() {
      return runtime.session;
    },
    get api(): ExtensionAPI {
      if (api === undefined) throw new Error("no extension loaded");
      return api;
    },
    /** What the scripted model answers, one step a request. */
    script: (...steps: FauxResponseStep[]) => faux.setResponses(steps),
    /** A line typed by the user, a slash command included. */
    say: (text: string) => runtime.session.prompt(text),
    active: () => [...runtime.session.getActiveToolNames()].sort(),
    /** The results of the calls the model made, `name: text`. */
    results: () =>
      runtime.session.messages.flatMap((m) =>
        m.role === "toolResult"
          ? [
              `${m.toolName}: ${m.content.map((c) => (c.type === "text" ? c.text : "")).join("")}`,
            ]
          : [],
      ),
    said: () => ui.notify.mock.calls.map((call) => String(call[0])),
    dispose: () => runtime.dispose(),
  };
}
export type PiSession = Awaited<ReturnType<typeof startPi>>;
