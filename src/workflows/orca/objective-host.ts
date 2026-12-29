import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  ExecutionScope,
  holderOf,
  ManualRecovery,
  type Ownership,
  probeOwnership,
} from "../../core/execution/api.ts";
import type { RoomInput } from "../../core/modal/api.ts";
import { errorMessage, type NoticeLevel } from "../../core/notice/api.ts";
import { QUESTION_STATUS } from "../../core/questions/api.ts";
import {
  type OpenQuestion,
  RpcChild,
  type RpcExit,
  type RpcRecord,
} from "../../core/rpc/api.ts";
import { findOnPath } from "../../core/subagents/api.ts";
import { knownVersion, versionLabel } from "../../session/version/api.ts";
import type { Objective } from "./objective.ts";
import {
  type Announcement,
  type Beside,
  type Halt,
  type Halted,
  type HubRequest,
  hubPrompt,
  isHubPrompt,
  readAnnouncement,
  readAsked,
  readBeside,
} from "./objective-child.ts";
import { newConversation } from "./objective-conversations.ts";
import { ORCA_ENTRY, sessionArgs } from "./objective-launch.ts";
import { holdLaunch, ownedElsewhere, sessionLock } from "./objective-owner.ts";
import type { ChatQuestion } from "./objective-questions.ts";
import { loadObjective, objectiveDir } from "./objective-store.ts";
import { excerptOf } from "./reply-excerpt.ts";
import type { Repository } from "./store.ts";

/**
 * The objective sessions of a hub: one background `pi --mode rpc` per
 * objective, in the objective's worktree, on the objective's conversation,
 * the latest of its session files in the log root. They belong to the process, not to the session that opened them, so the host
 * is anchored on `globalThis` and they go on over `/reload`, `/new`, `/resume`
 * and `/fork`; only quitting ends them. It knows nothing of the hub's current
 * session but its one listener, which each `session_start` replaces.
 *
 * Who owns an objective is its lease's to say, never this table's: a session
 * takes it itself as it starts, and one that finds it taken fails with the
 * owner's name.
 */

/** How long a session gets to end in order: a build's agents get five seconds. */
export const STOP_MS = 10_000;
/** How long a launch may take until its Pi answers: the worktree's setup is not in it. */
const START_MS = 60_000;
/** What a session that hangs in its start gets to end: it reads no request to. */
const HUNG_MS = 2_000;
/** What quitting waits beyond it, for the killed to be gone. */
const REAP_MS = 2_000;

export type SessionState =
  /** From the launch until it says that it holds the lease. Nothing is sent to it. */
  | { name: "launching" }
  /** It holds the lease, and its Pi does not read what it is sent yet. */
  | { name: "owned" }
  /** Usable already: only the worktree's setup still runs. */
  | { name: "provisioning" }
  | { name: "ready"; warning?: string; says?: string }
  /** It never got ready. */
  | { name: "failed"; reason: string }
  | { name: "exited"; reason: string };

export interface OpenObjective {
  repo: Repository;
  key: string;
  /**
   * The directory the hub runs in: the user's stored trust in it holds for the
   * session, where they stored none for its worktree.
   */
  hub: string;
  /** The log root of the repository, where the objective's conversations are. */
  logs: string;
  /** For tests, in place of this Orca, the Pi on `PATH` and `START_MS`. */
  entry?: string;
  pi?: string;
  startMs?: number;
}

/** Pi's own controls a user has over a session (`control`). */
/** Those of them that only read: ending the session cuts nothing of them off. */
const READS: readonly string[] = ["get_commands", "get_last_assistant_text"];
const CONTROLS = [
  "clear_queue",
  "bash",
  "abort_bash",
  "compact",
  "set_model",
  "cycle_model",
  "cycle_thinking_level",
  "get_commands",
  "get_last_assistant_text",
] as const;

/** Something about `session` changed, or it said something. */
export type HostEvent = { session: ObjectiveSession } & (
  | { type: "state" }
  | { type: "questions" }
  /** It went to work, or is done with it; or its build began or ended. */
  | { type: "activity" }
  | { type: "record"; record: RpcRecord }
  | { type: "problem"; message: string }
);

/** One thing a session does: it is that thing by identity, not by its name. */
export interface Work {
  kind: "agent" | "compaction" | "command";
  /** In a few words, for the user. */
  what: string;
}

/** One thing that is new of an objective, once. */
export interface News {
  /** What happened. */
  what: string;
  /** What was asked, or why it ended, in the session's own words. */
  says?: string;
  level: NoticeLevel;
  /** Its standing does not show this. */
  unseen?: boolean;
  /** The question or the reply it is about: news for as long as that waits. */
  request?: string;
  /** The launch whose end it is. */
  launch?: number;
  /** For a build's end, when the journal has it: only a build begun since supersedes it. */
  build?: string;
  /** The hub's model has it already, from the tool that failed over it. */
  heard?: boolean;
  /** When it was noted: for what waits, since when (`notedAt`). */
  at: number;
  /**
   * The user was in the objective's room with this unread: it waits on as
   * one they know of, until it is true no more or they dismiss it. A host
   * from before an update says it of none.
   */
  seen?: boolean;
}

/**
 * When `news` was noted. A host from before an update, which a reload does
 * not replace, notes none: its news counts as the oldest.
 */
export const notedAt = (news: { at?: number }): number => news.at ?? 0;

/**
 * What the hub noted of one objective, over every launch of its session and
 * every reload of the hub. `newsOf` alone adds what the sessions show, `lose`
 * what was asked of them in vain.
 */
export interface Notes {
  readonly news: News[];
  /**
   * How much of it was taken in for the user: kept in `unread`, or left to
   * the state that is its notification for as long as it lasts.
   */
  told: number;
  /**
   * What ended there and is not over for the user, oldest first: a build
   * its session ran, or that session by itself, until the same began
   * again, they closed or archived it, or dismissed it; and what its
   * standing does not show, until they were told. Being in the objective's
   * room only marks an end as `seen` (`unreadOf`).
   */
  readonly unread: News[];
  /**
   * How much of it the hub's model was; undefined until a tool of its
   * conversation asks something of the objective.
   */
  heard?: number;
  /** What is in `news` already: the questions and the replies, by id, */
  readonly questions: Set<string>;
  /** when the last build that was looked at ended, */
  build: string;
  /** and the last launch whose end was. */
  ended: number;
}

/** The last reply of a session, once the turn it ended was over. */
export interface Reply {
  id: string;
  /** What it is shown by, a line of it (`excerptOf`); empty when it has no words. */
  says: string;
  /** Whether the user was in the session's room since. */
  read: boolean;
  /** When it was said. */
  at: number;
  /**
   * The user dismissed its notification: no row says it any more, read or
   * not. Nothing else goes by it, and a host from before an update has none.
   */
  hidden?: boolean;
}

/**
 * What an assistant's `message` is shown by (`excerptOf`); undefined when it
 * failed, was aborted, or only called tools.
 */
export function replyExcerpt({
  stopReason,
  content,
}: Partial<AssistantMessage>): string | undefined {
  if (stopReason !== "stop" && stopReason !== "length") return undefined;
  return excerptOf(
    (content ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n"),
  );
}

/**
 * What ended in an objective and is not over for its user, seen or not. The
 * notes of a host from before an update have no such list, and get it here.
 */
export const unreadOf = (notes: { unread?: News[] }): News[] => {
  notes.unread ??= [];
  return notes.unread;
};

/**
 * What `session` runs beside its conversation. The host outlives a reload that
 * brings another Orca, and a session of an older one says nothing of it.
 */
export const besideOf = (session: {
  beside?: readonly Beside[];
}): readonly Beside[] => session.beside ?? [];
/** What `session` asks in its chat, of which an older one says nothing either. */
export const askedOf = (session: {
  asked?: readonly ChatQuestion[];
}): readonly ChatQuestion[] => session.asked ?? [];

/** One launch of an objective's session. */
export class ObjectiveSession {
  /**
   * That it carries the user's orders as `HubRequest` has them now. One that an
   * older Orca's host launched does not say so, since a `/reload` leaves both
   * as they were: it would drop what it does not know of an order, such as
   * where a build stops.
   */
  readonly takesOrders: boolean = true;
  state: SessionState = { name: "launching" };
  /** Resolves once it is ready; rejects with why it failed or ended before. */
  readonly ready: Promise<void>;
  /** The same, once it can be talked to: its worktree may still be set up. */
  readonly reached: Promise<void>;
  /** Resolves once nothing of it runs. */
  readonly ended: Promise<void>;
  private child: RpcChild | undefined;
  private stopping = false;
  /** What makes the arguments runs in it, and nothing else. */
  private preparing: ExecutionScope | undefined;
  /** What its extensions say in the footer, by key, as it stands. */
  readonly statuses = new Map<string, string>();
  /** What it does now, oldest first. */
  private readonly doing: Work[] = [];
  /** What it runs beside its conversation, as it last said. */
  beside: readonly Beside[] = [];
  /** The questions in its chat that wait for an answer, as it last said. */
  asked: readonly ChatQuestion[] = [];
  /**
   * The reply its last turn ended with, since this launch. A new turn takes
   * one that was read with it: what comes of that turn is what counts then.
   */
  reply: Reply | undefined;
  /**
   * What the turn in progress said last, if that ended well: the reply once the
   * turn is over. It is on screen before that, a compaction long.
   */
  ending: Reply | undefined;
  /**
   * When it took the objective, and when it was stopped or gone. It owns the
   * objective in between, so what was built then it built.
   */
  readonly owned: { from?: string; to?: string } = {};
  /** The hub's messages it gave up, until their responses, which come after. */
  private readonly undelivered = new Set<string>();
  /** The hub's messages that are not in the conversation yet, by id. */
  private readonly sending = new Map<string, string>();
  /** What it answered to the hub's requests, until their responses. */
  private readonly answered = new Map<
    string,
    Extract<Announcement, { state: "answered" }>
  >();
  /** Who hears that it plans for a request, until its response. */
  private readonly planning = new Map<string, (because?: string) => void>();
  private launchLock: Ownership | undefined;
  private starting: ReturnType<typeof setTimeout> | undefined;
  /** Whether it owns the objective and its Pi answered a request. */
  private reachable = false;
  /**
   * The question its start waits for, as part of a reason. Pi reads no answer
   * then, and with nothing else left to do it just ends.
   */
  private held = "";
  /** The last it said of its start, which counts once it is reachable. */
  private said: SessionState | undefined;
  private settle: {
    reach(): void;
    resolve(): void;
    reject(error: Error): void;
  } = { reach() {}, resolve() {}, reject() {} };

  constructor(
    private readonly request: OpenObjective & {
      /** It starts with the research while it is empty (`sessionArgs`). */
      begin: boolean;
    },
    /** Which launch of the host's it is: a later one of an objective replaces it. */
    readonly generation: number,
    /** Of its objective, which this shares with every other launch. */
    readonly notes: Notes,
    private readonly tell: (event: HostEvent) => void,
    previous: Promise<void> | undefined,
  ) {
    const reached = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    this.reached = reached.promise;
    this.ready = ready.promise;
    this.settle = {
      reach: reached.resolve,
      resolve: ready.resolve,
      reject: (error) => {
        reached.reject(error);
        ready.reject(error);
      },
    };
    // Whoever opened it hears of it; a state has the reason too.
    this.reached.catch(() => {});
    this.ready.catch(() => {});
    this.ended = this.run(previous);
  }

  get key(): string {
    return this.request.key;
  }
  get repo(): Repository {
    return this.request.repo;
  }
  /** Whether it failed or exited, or is about to. */
  get over(): boolean {
    return (
      this.stopping ||
      this.state.name === "failed" ||
      this.state.name === "exited"
    );
  }

  /** Whether it can be talked to. */
  get up(): boolean {
    return (
      !this.over &&
      (this.state.name === "provisioning" || this.state.name === "ready")
    );
  }

  /** Whether it ended because it was asked to. */
  get stopped(): boolean {
    return this.stopping && this.state.name === "exited";
  }

  /**
   * Whether it sets its worktree up: from when it said so, which may be
   * before its Pi answers and the state shows it (`said`).
   */
  get settingUp(): boolean {
    return (
      this.state.name === "provisioning" || this.said?.name === "provisioning"
    );
  }
  /** What it does now, oldest first. */
  get work(): readonly Work[] {
    return this.doing;
  }
  /** Whether it is at work: anything but waiting for a prompt. */
  get busy(): boolean {
    return this.doing.length > 0;
  }
  /** The command of the user's that runs, if one does. */
  get command(): string | undefined {
    return this.doing.find(({ kind }) => kind === "command")?.what;
  }

  private enter(state: SessionState): void {
    // How it ended stays, whatever is still heard of it.
    if (this.state.name === "failed" || this.state.name === "exited") return;
    this.state = state;
    if (state.name === "owned") this.owned.from = new Date().toISOString();
    if ("reason" in state) this.owned.to ??= new Date().toISOString();
    if (this.up) this.settle.reach();
    if (state.name === "ready") this.settle.resolve();
    else if ("reason" in state) this.settle.reject(new Error(state.reason));
    this.tell({ session: this, type: "state" });
  }

  private problem(message: string): void {
    this.tell({ session: this, type: "problem", message });
  }

  private async run(previous: Promise<void> | undefined): Promise<void> {
    let exit: RpcExit | undefined;
    try {
      await previous;
      this.assertWanted();
      this.starting = setTimeout(
        () => this.hang(),
        this.request.startMs ?? START_MS,
      );
      await this.launch();
      exit = await this.child?.exited;
    } catch (error) {
      if (!this.stopping)
        this.enter({ name: "failed", reason: errorMessage(error) });
      else if (error instanceof ManualRecovery) this.problem(error.message);
    } finally {
      // However it went, the lock is let go and the state is its last.
      clearTimeout(this.starting);
      this.releaseLaunch();
      this.enter({
        name:
          exit?.how === "unexpected" && this.state.name !== "ready"
            ? "failed"
            : "exited",
        reason: exit
          ? exit.reason + (this.reachable ? "" : this.held)
          : "Stopped before it started",
      });
    }
  }

  private assertWanted(): void {
    if (this.stopping) throw new Error("Stopped before it started");
  }

  private releaseLaunch(): void {
    try {
      this.launchLock?.release();
    } catch (error) {
      this.problem(errorMessage(error));
    }
  }

  /** The arguments of its Pi. What this ran is gone once it returns or throws. */
  private async arguments(objective: Objective): Promise<string[]> {
    const { repo, hub, logs, begin, entry = ORCA_ENTRY } = this.request;
    const scope = new ExecutionScope();
    this.preparing = scope;
    try {
      return await sessionArgs(repo, objective, {
        entry,
        hub,
        logs,
        begin,
        scope,
        problem: (message) => this.problem(message),
      });
    } finally {
      this.preparing = undefined;
      await scope.drain();
    }
  }

  private async launch(): Promise<void> {
    const { repo, key } = this.request;
    if (process.platform === "win32")
      throw new Error("Objective sessions require POSIX");
    const objective = loadObjective(repo, key);
    if (objective.archive)
      throw new Error(`Objective ${objective.title} is archived`);
    if (!fs.existsSync(objective.worktree))
      throw new Error(
        `Its worktree ${objective.worktree} is missing: /obj open ${objective.slug} adds it back`,
      );
    this.launchLock = holdLaunch(repo, key);
    // Only spares a launch that would fail: the session's own claim decides.
    if (holderOf(sessionLock(repo, key)))
      throw new Error(
        ownedElsewhere(repo, key) ??
          `Objective ${key} is this conversation's own: it needs no other session`,
      );
    const pi = this.request.pi ?? findOnPath("pi", process.env);
    if (!pi) throw new Error('"pi" is not on PATH');
    const args = await this.arguments(objective);
    this.assertWanted();
    this.child = new RpcChild({
      command: pi,
      args,
      cwd: objective.worktree,
      listener: {
        record: (record) => {
          const beside = readBeside(record);
          if (beside) {
            this.beside = beside;
            // The end of it may be what a reply waited for to need the user.
            this.tell({ session: this, type: "activity" });
            return;
          }
          const asked = readAsked(record);
          if (asked) {
            this.asked = asked;
            this.tell({ session: this, type: "questions" });
            return;
          }
          const said = readAnnouncement(record);
          if (said?.state === "undelivered") this.undelivered.add(said.id);
          else if (said?.state === "answered") this.answered.set(said.id, said);
          else if (said?.state === "planning")
            this.planning.get(said.id)?.(said.because);
          else if (said) this.hear(said);
          else {
            const changed = this.keepStatus(record) || this.keepRun(record);
            this.tell({ session: this, type: "record", record });
            if (changed) this.tell({ session: this, type: "activity" });
          }
        },
        questions: () => {
          const asked = this.questions[0];
          if (asked && !this.reachable)
            this.held = `: an extension asks "${asked.question?.title ?? asked.record.title}" as it starts, which cannot be answered`;
          this.tell({ session: this, type: "questions" });
        },
        problem: (message) => this.problem(message),
      },
    });
  }

  /**
   * It says a status only as it changes, and whoever draws it may come later,
   * after a reload of the hub. This hears every record from the first. Returns
   * whether its build began or ended by it: one may end before it said a word.
   */
  private keepStatus({ method, statusKey, statusText }: RpcRecord): boolean {
    if (method !== "setStatus" || statusKey === QUESTION_STATUS) return false;
    const key = String(statusKey);
    const had = this.statuses.has(key);
    if (typeof statusText === "string")
      this.statuses.set(key, statusText.slice(0, 1024));
    else this.statuses.delete(key);
    return key === "orca" && !(had && this.statuses.has(key));
  }

  /** Whether it went to work or stopped by `record`, or finished a turn. */
  private keepRun({ type, message, aborted }: RpcRecord): boolean {
    const { busy } = this;
    if (type === "agent_start") {
      this.begin("agent", "the turn it is in");
      this.ending = undefined;
      if (this.reply?.read) this.reply = undefined;
    } else if (type === "message_end") {
      const said = message as Partial<AssistantMessage> | undefined;
      if (said?.role === "assistant") {
        const says = replyExcerpt(said);
        this.ending =
          says === undefined
            ? undefined
            : { id: randomUUID(), says, read: false, at: Date.now() };
      }
    } else if (type === "agent_settled") {
      this.finish("agent");
      if (this.ending && aborted !== true) this.reply = this.ending;
      this.ending = undefined;
      return true;
    } else if (type === "compaction_start")
      this.begin("compaction", "its compaction");
    else if (type === "compaction_end") this.finish("compaction");
    return busy !== this.busy;
  }
  private begin(kind: Work["kind"], what: string): Work {
    // One at a time, but for the commands.
    if (kind !== "command") this.finish(kind);
    const work = { kind, what };
    this.doing.push(work);
    return work;
  }
  private finish(done: Work | Work["kind"]): void {
    const at = this.doing.findIndex(
      (work) => work === done || work.kind === done,
    );
    if (at >= 0) this.doing.splice(at, 1);
  }

  /** `work`, during which it is at work on `command`. */
  private async working<T>(command: string, work: Promise<T>): Promise<T> {
    const mine = this.begin("command", command);
    this.tell({ session: this, type: "activity" });
    try {
      return await work;
    } finally {
      this.finish(mine);
      this.tell({ session: this, type: "activity" });
    }
  }

  private hear(
    said: Exclude<
      Announcement,
      { state: "undelivered" | "planning" | "answered" }
    >,
  ): void {
    const { repo, key } = this.request;
    if (said.state === "provisioning" || said.state === "ready") {
      const { state: name, ...rest } = said;
      const state = { name, ...rest };
      if (this.reachable) this.enter(state);
      else this.said = state;
    } else if (
      said.state === "owned" &&
      probeOwnership(sessionLock(repo, key)).owner?.token === said.token
    ) {
      this.releaseLaunch();
      // Said by each instance as it starts, which runs and asks nothing yet.
      this.beside = [];
      this.asked = [];
      this.enter({ name: "owned" });
      // Pi reads no request before every extension's start is over.
      this.child?.request({ type: "get_state" }).then(
        () => {
          clearTimeout(this.starting);
          this.reachable = true;
          const { said } = this;
          this.said = undefined;
          if (said) this.enter(said);
        },
        () => {},
      );
    } else {
      this.enter({
        name: "failed",
        reason:
          said.state === "failed"
            ? said.reason
            : `Objective ${key} is not owned by the session that says so`,
      });
      void this.stop();
    }
  }

  /** Gives up on a start that takes too long. */
  private hang(): void {
    this.enter({
      name: "failed",
      reason: `It did not start in time${this.held}`,
    });
    void this.stop(HUNG_MS);
  }

  private get running(): RpcChild {
    if (this.child && this.reachable && !this.over) return this.child;
    throw new Error(
      "reason" in this.state
        ? this.state.reason
        : `The objective's session is ${this.over ? "stopping" : "still starting"}`,
    );
  }

  /** Its open questions, oldest first; none once it ended. */
  get questions(): OpenQuestion[] {
    return this.child?.questions ?? [];
  }

  /** What the user sends, one after the other up to where each is on its way to Pi. */
  private typed: Promise<unknown> = Promise.resolve();
  /** How much was sent to it that its Pi has not said it took. */
  private underway = 0;
  /**
   * Whether something it was sent is still on its way: what comes of that is
   * heard only afterwards, so nobody knows yet what it does.
   */
  get handing(): boolean {
    return this.underway > 0;
  }
  /** `sent`, underway until it settled. */
  private hand<T>(sent: Promise<T>): Promise<T> {
    this.underway++;
    const over = () => {
      this.underway--;
    };
    sent.then(over, over);
    return sent;
  }
  /**
   * The last send that said a question first, while Pi has not taken its
   * words: until then the next ones say first what they were sent with, were
   * it nothing. Only that send's own words settle it, no earlier one's.
   */
  private unsure: object | undefined;

  /**
   * What the user typed for this session: a prompt, which steers a run in
   * progress, or a slash command, which ends when its handler does and rejects
   * when that failed. Never for anything a model wrote. `question` is the one
   * of its chat that they had before them, of those it says it asks
   * (`askedOf`): the session is told right before the words, as a request that
   * holds for nothing but what reaches its Pi next, and no other send of
   * theirs comes between the two.
   */
  async fromUser(
    text: string,
    how?: Parameters<RpcChild["prompt"]>[1],
    question?: string,
  ): ReturnType<RpcChild["prompt"]> {
    if (isHubPrompt(text)) throw new Error("Not a message a user can type");
    let taken: ReturnType<RpcChild["prompt"]> | undefined;
    const sent = this.typed.then(async () => {
      const mine = {};
      if (question !== undefined || this.unsure) {
        this.unsure = mine;
        await this.ask({
          sent: {
            words: text,
            ...(question === undefined ? {} : { question }),
          },
        });
      }
      // On its way, in this order: the next one need not wait for its end.
      taken = this.running.prompt(text, how);
      taken.then(
        () => {
          if (this.unsure === mine) this.unsure = undefined;
        },
        () => {},
      );
    });
    this.typed = sent.catch(() => {});
    await this.hand(sent);
    const done = this.hand(taken as ReturnType<RpcChild["prompt"]>);
    return text.startsWith("/") ? this.working(text, done) : done;
  }

  /**
   * What a key or a command of Pi's own does to its session, by the name RPC
   * has for it. Never a prompt: what the user says goes through `fromUser`.
   */
  async control(
    type: (typeof CONTROLS)[number],
    options: Record<string, unknown> = {},
  ): Promise<unknown> {
    const sent = this.running.request({ ...options, type });
    // What changes it is underway until it answered: a model's check may be slow.
    const done = READS.includes(type) ? sent : this.hand(sent);
    return type === "bash" ? this.working(`!${options.command}`, done) : done;
  }

  /**
   * A message of the hub's own, from its model or its commands. It is marked
   * as the hub's and never counts as the user's: whatever it says, it runs no
   * command, answers no question and starts no build. It waits for a run in
   * progress, however long: this resolves once the message is in the saved
   * conversation, and rejects when the session ended or reloaded before that.
   */
  async fromHub(text: string): Promise<void> {
    const id = randomUUID();
    try {
      const { running } = this;
      this.sending.set(id, text);
      // What its standing says changes by that: a reply waits no more.
      this.tell({ session: this, type: "activity" });
      const taken = await running.prompt(hubPrompt(id, { said: text }));
      if (taken !== "handled")
        throw new Error("The session did not take the hub's message");
      if (this.undelivered.has(id))
        throw new Error(
          "The session ended or was reloaded before the hub's message was delivered",
        );
    } finally {
      this.undelivered.delete(id);
      this.sending.delete(id);
      // Its turn may be over already.
      this.tell({ session: this, type: "activity" });
    }
  }
  /** The hub's messages it has not read yet, oldest first. */
  get queued(): string[] {
    return [...this.sending.values()];
  }

  /** Asks the session itself; rejects with why it refused. */
  private async ask(
    asked: HubRequest,
    planning?: (because?: string) => void,
  ): Promise<unknown> {
    const id = randomUUID();
    try {
      if (planning) this.planning.set(id, planning);
      await this.hand(this.running.prompt(hubPrompt(id, { asked })));
      const answer = this.answered.get(id);
      if (!answer)
        throw new Error("The session ended or was reloaded before it answered");
      if (answer.refused !== undefined) throw new Error(answer.refused);
      return answer.result;
    } finally {
      this.answered.delete(id);
      this.planning.delete(id);
    }
  }

  /**
   * Has the session go on with its objective, which decides itself whether to
   * plan or to build, with every check of its own: nothing when the user
   * answered a plan of it since they `asked`. Resolves with the build once it runs,
   * which its worktree's setup may delay. It says at once when it plans
   * instead, and resolves with nothing once that plan waits for the user, or
   * with its build where their `words` approved it. Rejects with what went wrong. Only for a run of the hub the user is behind, which the
   * caller has checked: nothing here can.
   */
  async start(
    start: Extract<HubRequest, { start: unknown }>["start"],
    planning: (because?: string) => void,
  ): Promise<StartedBuild | undefined> {
    const over = Promise.withResolvers<void>();
    try {
      return (await this.ask({ start }, (because) => {
        void this.working("planning", over.promise);
        planning(because);
      })) as StartedBuild | undefined;
    } finally {
      over.resolve();
    }
  }

  /**
   * Stops build `token` once its current phase is done, or the one `how`
   * names, which it resolves with, if there is one; or `now`, which only the
   * user asks for. Rejects when that build is over, whatever runs then.
   */
  async stopBuild(
    token: string,
    how: { after?: string; now?: true; message?: string } = {},
  ): Promise<{ after?: string; failed?: string }> {
    return (await this.ask({ stop: token, ...how })) as {
      after?: string;
      failed?: string;
    };
  }

  /** Stops, for the user, what they named that is no running build. */
  async halt(halt: Halt): Promise<Halted> {
    return (await this.ask({ halt })) as Halted;
  }

  /** Has the user, and the hub's model, told that something was asked in vain. */
  lose(what: string, says: string): void {
    this.notes.news.push({
      what,
      says,
      level: "error",
      unseen: true,
      at: Date.now(),
    });
    this.tell({ session: this, type: "activity" });
  }

  /** The user's answer to a question; see `RpcChild.answer`. */
  answer(request: string, answer: string | boolean | undefined): boolean {
    return this.questions.length > 0 && this.running.answer(request, answer);
  }

  /** Ends the run in progress; resolves with the messages that were queued. */
  async abort(): ReturnType<RpcChild["abort"]> {
    return this.hand(this.running.abort());
  }

  /** The conversation as it is saved, or what came after the entry `since`. */
  async entries(since?: string): ReturnType<RpcChild["entries"]> {
    return this.running.entries(since);
  }

  /** Its model, its context use, and whether it is at work. */
  async facts(): ReturnType<RpcChild["facts"]> {
    return this.running.facts();
  }

  /**
   * Ends it in order, a build in it stopped and recorded; killed after
   * `deadline` ms with every process it started (`RpcChild.stop`).
   */
  async stop(deadline = STOP_MS): Promise<void> {
    this.stopping = true;
    this.owned.to ??= new Date().toISOString();
    this.preparing?.cancel();
    this.tell({ session: this, type: "activity" });
    await this.child?.stop(deadline);
    await this.ended;
  }
}

/** A build that a session started for the hub, and the plan this approved, if it did. */
export interface StartedBuild {
  phases: string[];
  build: string;
  approved?: number;
  /** It ran already, and stops after this phase now, or at the end of the plan. */
  moved?: { until?: string };
}

/** Every objective session of this process. */
export class ObjectiveHost {
  /** The last launch of each objective, by its records directory. */
  private readonly sessions = new Map<string, ObjectiveSession>();
  /**
   * What the user left in the input of each objective's session, by its
   * records directory, and the one they are in: a reload brings them back.
   */
  readonly inputs = new Map<string, RoomInput>();
  visiting: string | undefined;
  /**
   * The objectives created here. Every launch of one is told so, and starts
   * the first turn while there is none, however the launch before went, until
   * `renew` gives it another conversation.
   */
  private readonly beginning = new Set<string>();
  /** The last entry of the conversation the hub had, as it left it. */
  left: string | null = null;
  private readonly noted = new Map<string, Notes>();
  private launches = 0;
  private listener: ((event: HostEvent) => void) | undefined;
  /**
   * Which Orca made this host, as the load of the extension that did reads it
   * (`staleHost`). Its code is that one's until the process ends, whatever is
   * loaded since.
   */
  orca: Promise<string> | undefined;

  /**
   * Hands every event to `listener`, in place of the one before: it belongs to
   * the hub's current session, which takes it away as it ends.
   */
  listen(listener: ((event: HostEvent) => void) | undefined): void {
    this.listener = listener;
  }

  /** Objective `key` was just created: its session has the first turn to start. */
  created(repo: Repository, key: string): void {
    this.beginning.add(objectiveDir(repo, key));
  }

  /**
   * The session of an objective: the one that runs, or a new launch, which
   * goes on in its conversation, the latest of its sessions' files or a first
   * one, and starts nothing. Its `ready` says when, or why
   * not. Nothing is ever launched again on its own.
   */
  open(request: OpenObjective): ObjectiveSession {
    const at = objectiveDir(request.repo, request.key);
    const last = this.sessions.get(at);
    if (last && !last.over) return last;
    const session = new ObjectiveSession(
      { ...request, begin: this.beginning.has(at) },
      ++this.launches,
      this.notes(request.repo, request.key),
      (event) => {
        try {
          this.listener?.(event);
        } catch {
          // A session's output must not end with what the hub made of it.
        }
      },
      last?.ended,
    );
    this.sessions.set(at, session);
    return session;
  }

  /**
   * `/new` for an objective: ends its session in order and launches another
   * on a new conversation, made here for the objective's `worktree`. The one
   * before keeps its file. The lease passes as with any stop: the next is
   * launched only once nothing of the last runs. The new file is there first,
   * so it is the conversation whatever comes of this launch; and it is empty
   * for good reason, so nothing begins the objective in it again.
   */
  renew(request: OpenObjective, worktree: string): ObjectiveSession {
    const at = objectiveDir(request.repo, request.key);
    newConversation(request.logs, request.key, worktree);
    this.beginning.delete(at);
    this.sessions
      .get(at)
      ?.stop()
      .catch(() => {});
    return this.open(request);
  }

  /** What is noted of objective `key`, whether or not a session of it ran. */
  notes(repo: Repository, key: string): Notes {
    const at = objectiveDir(repo, key);
    const notes = this.noted.get(at) ?? {
      news: [],
      told: 0,
      unread: [],
      questions: new Set(),
      build: "",
      ended: 0,
    };
    this.noted.set(at, notes);
    return notes;
  }
  /** Another conversation is the hub's: it asked nothing of any objective yet. */
  forget(): void {
    for (const notes of this.noted.values()) notes.heard = undefined;
  }

  /** The last launch for objective `key`, running or not. */
  get(repo: Repository, key: string): ObjectiveSession | undefined {
    return this.sessions.get(objectiveDir(repo, key));
  }
  all(): ObjectiveSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Stops every session at once, for quitting, with `QUIT_SESSION_MS` as their
   * deadline then: whatever happens, it returns.
   */
  async stopAll(deadline = STOP_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(this.all().map((session) => session.stop(deadline))),
      new Promise((resolve) => {
        timer = setTimeout(resolve, deadline + REAP_MS);
      }),
    ]);
    clearTimeout(timer);
  }
}

const HOST_KEY = Symbol.for("orca.pi/objective-host");

/** A host that outlived an update: whose code it still is, and what it hosts. */
export interface StaleHost {
  /** The Orca that made it; undefined for one from before hosts said so. */
  orca: string | undefined;
  /** How many sessions of it run; undefined when it does not say. */
  sessions: number | undefined;
}

/**
 * Whether the host of this process is of another Orca than `running`, the one
 * this load of the extension is. A `/reload` loads every module anew, but the
 * host stays the object, and so the class, of the load that made it: after an
 * update its sessions are launched and followed by the old code until Pi is
 * restarted. Nothing here replaces it, since its sessions run. A host of this
 * load is marked as `running`'s, and one of the same Orca is none to tell of.
 */
export async function staleHost(
  running: Promise<string>,
): Promise<StaleHost | undefined> {
  const host = objectiveHost();
  if (host instanceof ObjectiveHost) {
    // Made before this load had read which Orca it is.
    host.orca ??= running;
    return undefined;
  }
  // One of another load, whatever its shape: read it as that.
  const old = host as { orca?: unknown; all?: () => unknown };
  const orca = await Promise.resolve(old.orca).then(
    (made) => (typeof made === "string" ? made : undefined),
    () => undefined,
  );
  if (orca === (await running)) return undefined;
  let sessions: number | undefined;
  try {
    const all = old.all?.();
    if (Array.isArray(all))
      sessions = all.filter(
        (s) => (s as { over?: unknown } | null)?.over !== true,
      ).length;
  } catch {
    // What it hosts is not said then: that it is old is.
  }
  return { orca, sessions };
}

/** The host of this process. */
export function objectiveHost(): ObjectiveHost {
  const holder = globalThis as Record<symbol, ObjectiveHost | undefined>;
  if (holder[HOST_KEY]) return holder[HOST_KEY];
  const host = new ObjectiveHost();
  // Whose code it is, said as it is made: every later load can tell.
  host.orca = knownVersion()?.then(versionLabel);
  holder[HOST_KEY] = host;
  return host;
}
