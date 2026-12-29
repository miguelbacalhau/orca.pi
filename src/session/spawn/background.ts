/**
 * The agents that run beside the conversation: which ones do, and how the
 * answer of each reaches it. An answer is a message that gives the model a
 * turn, once the session is idle. It is owed until that message is in the
 * conversation: one that the session's end comes before is written into the
 * session, and told by whoever opens that again.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { HeldResults } from "../agents/api.ts";
import { SPAWNED_ANSWER, type SpawnDetails } from "./render.ts";

/** What came of a call: the text for the model, and what its row says. */
export interface Outcome {
  text: string;
  details: SpawnDetails;
}

/** An agent that runs beside the conversation, for a list of them. */
export interface Spawned {
  id: string;
  title: string;
  /** What it runs on, in words. */
  runs: string;
  /** The directory it works in. */
  cwd: string;
  startedAt: number;
  /** What it does now. */
  activity?: string;
}

interface Running extends Spawned {
  end(): void;
  outcome: Promise<Outcome>;
  /** What is known of it should the process end before its outcome is. */
  cut(): Outcome;
  /** Whoever stopped it says itself what came of it. */
  claimed?: true;
}

/** The entry that keeps an answer the conversation was not told, in the session's own file. */
const OWED = "spawn_agent:owed";

interface Answer {
  customType: typeof SPAWNED_ANSWER;
  content: string;
  display: true;
  details: SpawnDetails & { id: string };
}

/** Those of this process's session. */
const running = new Map<string, Running>();
export const spawnedAgents = (): Spawned[] => [...running.values()];

/** Those and the ones whose answer is still to be told: what the session's end would cut short. */
const pending = new Map<string, Pick<Spawned, "id" | "title">>();
export const spawnedWork = () => [...pending.values()];

const idOf = (details: unknown): string =>
  String((details as { id?: unknown } | undefined)?.id);

export class Background {
  /** Answers the conversation does not have yet, by the agent's id. */
  private readonly owed = new Map<string, Answer>();
  /** Those of them that were sent, and may have been taken back by the user since. */
  private readonly sent = new Set<string>();
  private readonly results: HeldResults;
  private ended = false;
  /** Whether everything of the session is in place, so that a turn may begin. */
  private ready = false;

  constructor(private readonly pi: ExtensionAPI) {
    this.results = new HeldResults((message) => {
      this.sent.add(idOf(message.details));
      pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
    });
    pi.on("message_start", ({ message }) => {
      if (message.role !== "custom" || message.customType !== SPAWNED_ANSWER)
        return;
      const id = idOf(message.details);
      this.owed.delete(id);
      this.sent.delete(id);
      pending.delete(id);
    });
    // Sent as a run began, it waited in Pi's queue, which the user can clear.
    pi.on("agent_settled", (_event, ctx) => {
      const lost = [...this.sent];
      this.sent.clear();
      for (const id of lost) this.hold(ctx, id);
    });
    const guard = (_event: unknown, ctx: ExtensionContext) => {
      const titles = spawnedWork().map(({ title }) => title);
      const [first] = titles;
      if (first === undefined) return;
      ctx.ui.notify(
        titles.length === 1
          ? `That would stop the agent on "${first}" before you have its answer.\nWait for it, or ask for it to be stopped.`
          : `That would stop ${titles.length} agents before you have their answers: ${titles.map((title) => `"${title}"`).join(", ")}.\nWait for them, or ask for them to be stopped.`,
        "warning",
      );
      return { cancel: true };
    };
    pi.on("session_before_switch", guard);
    pi.on("session_before_fork", guard);
    pi.on("session_start", (event, ctx) => this.begin(ctx, event.reason));
    // Pi asks for these once every handler of the start is done: an answer
    // that was owed over a reload is told by a session that is whole again.
    pi.on("resources_discover", (_event, ctx) => {
      setTimeout(() => {
        this.ready = true;
        for (const id of [...this.owed.keys()]) this.hold(ctx, id);
      }, 0);
    });
  }

  /** Tells what the session's file still owes this conversation. */
  private begin(ctx: ExtensionContext, reason: string): void {
    this.ended = false;
    this.ready = false;
    const told = new Set<string>();
    const owed = new Map<string, Answer>();
    for (const entry of ctx.sessionManager.getBranch?.() ?? [])
      if (entry.type === "custom" && entry.customType === OWED) {
        const answer = entry.data as Answer;
        owed.set(idOf(answer.details), answer);
      } else if (
        entry.type === "custom_message" &&
        entry.customType === SPAWNED_ANSWER
      )
        told.add(idOf(entry.details));
    for (const [id, answer] of owed) {
      if (told.has(id)) continue;
      // A conversation that goes on hears it in a turn. One that is opened
      // again waits for the user, and has it before their first message.
      if (reason === "reload") {
        this.owed.set(id, answer);
        pending.set(id, { id, title: answer.details.title ?? "" });
      } else this.pi.sendMessage(answer, { triggerTurn: false });
    }
  }

  private hold(ctx: ExtensionContext, id: string): void {
    if (this.ended || !this.ready || !this.owed.has(id)) return;
    this.results.add({
      ctx,
      message: async () => this.owed.get(id),
      // It is owed as before: the session's file has it at the end.
      failed: () => {},
    });
  }

  /** Has `agent` run beside the conversation, which is told its outcome. */
  add(ctx: ExtensionContext, agent: Running): void {
    const { id } = agent;
    running.set(id, agent);
    pending.set(id, agent);
    void agent.outcome.then(({ text, details }) => {
      running.delete(id);
      if (agent.claimed) {
        pending.delete(id);
        return;
      }
      this.owed.set(id, this.answer(agent, { text, details }));
      // One that its session's end stopped, or whose turn that left no time for.
      if (this.ended) this.keep();
      else this.hold(ctx, id);
    });
  }

  private answer(agent: Running, { text, details }: Outcome): Answer {
    const { id, title, runs, startedAt } = agent;
    return {
      customType: SPAWNED_ANSWER,
      content: `The agent ${id} on "${title}" is done.\n${text}`,
      display: true,
      details: { runs, ...details, id, title, tookMs: Date.now() - startedAt },
    };
  }

  /** What an agent that runs does now. */
  note(id: string, activity: string | undefined): void {
    const agent = running.get(id);
    if (agent && activity !== undefined) agent.activity = activity;
  }

  /** Stops the agent `id`, and returns what came of it by then; nothing when none of that id runs. */
  async stop(id: string): Promise<Outcome | undefined> {
    const agent = running.get(id);
    if (!agent) return undefined;
    agent.claimed = true;
    agent.end();
    return agent.outcome;
  }

  /**
   * The session ends: what the conversation was not told is written down,
   * and so is what comes of the agents that `stopAll` stops now. A quit may
   * not wait for that, so each has an entry first, which its outcome replaces.
   */
  async end(stopAll: () => Promise<unknown>): Promise<void> {
    const before = this.ended;
    this.ended = true;
    this.results.clear();
    // First of all: they end whatever can be written down of them.
    const stopped = stopAll();
    if (!before)
      for (const agent of running.values())
        this.write(this.answer(agent, agent.cut()));
    this.keep();
    await stopped;
  }

  /** A session that cannot be written to has the agent's own recording left. */
  private write(answer: Answer): void {
    try {
      this.pi.appendEntry(OWED, answer);
    } catch {}
  }

  private keep(): void {
    for (const [id, answer] of this.owed) {
      this.write(answer);
      pending.delete(id);
    }
    this.owed.clear();
    this.sent.clear();
  }
}
