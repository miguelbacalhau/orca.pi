import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { refreshLogRoot } from "../../../src/session/agents/api.ts";
import { checksFile } from "../../../src/workflows/orca/checks.ts";
import { conversationFile } from "../../../src/workflows/orca/objective-conversations.ts";
import {
  type HostEvent,
  ObjectiveHost,
  type ObjectiveSession,
  type OpenObjective,
} from "../../../src/workflows/orca/objective-host.ts";
import { sessionLock } from "../../../src/workflows/orca/objective-owner.ts";
import { createObjectiveWorktree } from "../../../src/workflows/orca/objective-session.ts";
import {
  installPlan,
  journalEvents,
  saveDecision,
  saveProposal,
  updateObjective,
} from "../../../src/workflows/orca/objective-store.ts";
import { repository } from "../../../src/workflows/orca/store.ts";
import {
  createAgentDir,
  createBareRepo,
  exec,
  git,
} from "../../core/worktree/fixture.ts";
import { draft } from "./objective-fixture.ts";

/** The extension the sessions load: Orca with a scripted model and agents. */
export const ENTRY = fileURLToPath(
  new URL("../../rpc/child.ts", import.meta.url),
);
/** The Pi they are. */
export const PI = fileURLToPath(
  new URL("../../../node_modules/.bin/pi", import.meta.url),
);

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A repository, an agent directory whose default model is the scripted one,
 * and what a hub needs in it. Every process it starts reads both from the
 * environment, as a user's do. `cleanup` stops every host it made.
 */
export async function hostFixture() {
  const bare = createBareRepo();
  for (const [name, value] of [
    ["user.name", "Test"],
    ["user.email", "test@example.com"],
    ["commit.gpgSign", "false"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
  ])
    git(bare.commonDir, "config", name, value);
  const agent = createAgentDir();
  fs.writeFileSync(
    path.join(agent.dir, "settings.json"),
    JSON.stringify({ defaultProvider: "faux", defaultModel: "scripted" }),
  );
  vi.stubEnv("PI_CODING_AGENT_DIR", agent.dir);
  vi.stubEnv("PI_OFFLINE", "1");
  const repo = await repository(exec, bare.main);
  // As a hub's session resolves it, which this process then reads it from too.
  const logs = await refreshLogRoot(exec, bare.main);
  // Written before any plan: a plan is validated against them.
  fs.mkdirSync(path.dirname(checksFile(repo.root)), { recursive: true });
  fs.writeFileSync(
    checksFile(repo.root),
    JSON.stringify({
      provenance: { derivedAt: "2026-11-06T12:00:00.000Z", sources: {} },
      checks: [{ id: "lint", run: "test -d .", timeout: 60, gate: "phase" }],
    }),
  );
  const hosts: ObjectiveHost[] = [];

  /** A host of its own, as another hub has, and what it was told. */
  const hub = () => {
    const host = new ObjectiveHost();
    const events: HostEvent[] = [];
    host.listen((event) => events.push(event));
    hosts.push(host);
    return {
      host,
      events,
      open: (key: string, options: Partial<OpenObjective> = {}) =>
        host.open({
          repo,
          key,
          entry: ENTRY,
          hub: bare.main,
          logs,
          pi: PI,
          ...options,
        }),
    };
  };
  return {
    bare,
    agentDir: agent.dir,
    repo,
    /** The log root, where the objectives' conversations are. */
    logs,
    /** The conversation of objective `key`, which has one. */
    conversation(key: string): string {
      const file = conversationFile(logs, key);
      if (file === undefined) throw new Error(`${key} has no conversation`);
      return file;
    },
    hub,
    /** An objective with its worktree and, `planned`, a plan ready to build. */
    async objective(idea: string, planned = false): Promise<string> {
      const { key } = await createObjectiveWorktree(exec, repo, {
        idea,
        base: "main",
        cwd: bare.main,
      });
      if (planned) {
        updateObjective(repo, key, {
          outcome: "Two files",
          requirements: [
            { id: "R1", text: "Deliver a.txt" },
            { id: "R2", text: "Deliver b.txt" },
          ],
          constraints: [{ id: "C1", text: "Write nothing else" }],
        });
        saveDecision(repo, key, {
          question: "Which line ending?",
          state: "decided",
          source: "discussion",
          options: [],
          decision: "LF",
        });
        installPlan(repo, key, saveProposal(repo, key, draft()).number);
      }
      return key;
    },
    /** The process that owns objective `key`. */
    pid: (key: string): number =>
      JSON.parse(
        fs.readFileSync(
          path.join(sessionLock(repo, key), "owner.json"),
          "utf8",
        ),
      ).pid,
    /** Lets the lock at `directory`, whose owner is dead, be taken at once. */
    expire(directory: string): void {
      const long = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(directory, "owner.json"), long, long);
    },
    journal: (key: string) => journalEvents(repo, key).map((e) => e.type),
    async cleanup() {
      await Promise.all(hosts.map((host) => host.stopAll(3000)));
      vi.unstubAllEnvs();
      bare.cleanup();
      agent.cleanup();
    },
  };
}
export type HostFixture = Awaited<ReturnType<typeof hostFixture>>;

/** Waits until a planner of `session` works for the `n`th time: one that never ends. */
export const plansForGood = (session: ObjectiveSession, n = 1) =>
  vi.waitFor(
    async () => {
      const { entries } = await session.entries();
      const stuck = entries.filter((entry) => entry.customType === "stuck");
      if (stuck.length !== n) throw new Error("It does not plan yet");
    },
    { interval: 50 },
  );

/** What `session` notified its user of, among `events`. */
export const notified = (events: HostEvent[], session: ObjectiveSession) =>
  events.flatMap((e) =>
    e.session === session && e.type === "record" && e.record.method === "notify"
      ? [String(e.record.message)]
      : [],
  );
