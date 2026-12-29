import * as fs from "node:fs";
import * as path from "node:path";
import {
  copyToClipboard,
  type ExtensionContext,
  getAgentDir,
  SettingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  CombinedAutocompleteProvider,
  type SlashCommand,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { words } from "../../core/command/api.ts";
import {
  Conversation,
  type ConversationView,
  createConversationView,
} from "../../core/conversation/api.ts";
import {
  currentRoom,
  dispatch,
  enterRoom,
  hubWaits,
  inRoom,
  leaveRoom,
  now,
  onRoomChange,
  openMode,
  pick,
  type Room,
  type RoomInput,
  reloadPi,
  renderRoom,
  type Sent,
  typedSince,
  viewerChanged,
  viewUsage,
} from "../../core/modal/api.ts";
import {
  errorMessage,
  type NoticeLevel,
  rowFit,
} from "../../core/notice/api.ts";
import {
  followNotifications,
  NOTIFICATIONS_STATUS,
  type Notification,
  notificationStatus,
  registerSource,
  type Urgency,
} from "../../core/notifications/api.ts";
import type { OpenQuestion } from "../../core/rpc/api.ts";
import { findOnPath } from "../../core/subagents/api.ts";
import { logRoot } from "../../session/agents/api.ts";
import { draftQuestion, GITHUB_NOTICE } from "../../session/github/api.ts";
import { type DocumentData, ORCA_DOCUMENT } from "./approval.ts";
import { isDoctorMark } from "./doctor-fix.ts";
import { OBJECTIVE } from "./notice.ts";
import type { JournalPayload, Objective } from "./objective.ts";
import { ARCHIVE_STATUS } from "./objective-child.ts";
import {
  askedOf,
  type HostEvent,
  type News,
  notedAt,
  type ObjectiveHost,
  type ObjectiveSession,
  type OpenObjective,
  type Reply,
  unreadOf,
} from "./objective-host.ts";
import { ownedElsewhere, runningBuild } from "./objective-owner.ts";
import {
  journalEvents,
  loadObjective,
  objectiveDir,
} from "./objective-store.ts";
import {
  endsWith,
  needsOf,
  needsWith,
  objectiveStanding,
  refreshObjectives,
  standingReply,
} from "./objective-view.ts";
import { objectivePresents } from "./presents.ts";
import { objectiveRenderers } from "./renderers.ts";
import { type Standing, standingOf } from "./status.ts";
import type { Repository } from "./store.ts";

/**
 * Going in and out of the objectives' sessions. Each one the user was in is a
 * `Visit`: its conversation as the host's events tell it, the view of it, which
 * keeps its place, and the room that `core/modal` lends the input to. They
 * belong to the hub's session: after a reload each is made anew from what its
 * session saved, with the draft and the history the host kept.
 */

/** Pi's own commands that a room runs, on the objective's session or the hub. */
const BUILTINS: SlashCommand[] = [
  { name: "compact", description: "Compact this conversation" },
  {
    name: "new",
    description: "Start a new session of this objective; this one is kept",
  },
  { name: "model", description: "Use another model here: <provider>/<id>" },
  { name: "reload", description: "Reload the hub; the sessions go on" },
];
/**
 * What is the repository's, not an objective's, and so the hub's to do: of
 * `/git`, by its second word. `/git commit` and `/git pr` run in the
 * objective.
 */
const REPOSITORY = "worktree";
/**
 * The commands that open a view when typed bare, each its mode's name: in a
 * room the view opens here, as its key opens it, and nothing is sent.
 */
const VIEWS = ["health", "obj", "git", "agents", "notifications"];

/** Why a host of an Orca from before an update launches nothing new. */
const STALE_HOST =
  "Restart Pi first: it still hosts the sessions with the Orca from before its update, which keeps an objective's conversation elsewhere. The sessions that run go on";

const ANSWER = "Answer";
const DISMISS = "Dismiss";
/**
 * A line asked for this soon after an answer, with no key pressed since, is
 * what that answer led to.
 */
const FOLLOWS_MS = 1000;

interface Visit {
  readonly at: string;
  readonly repo: Repository;
  objective: Objective;
  session?: ObjectiveSession;
  /** The session its conversation was attached to. */
  attached?: ObjectiveSession;
  /** Of the session it follows: `/new` brings another, and an empty one. */
  conversation: Conversation;
  view: ConversationView;
  readonly room: Room;
  /** The questions that are asked here, by Pi's request, and how to withdraw them. */
  readonly asked: Map<string, AbortController>;
  /** When the user last answered one here, and after which key. */
  answered: { at: number; key: ReturnType<typeof now> };
  /** Why there is no session yet, or none any more. */
  why?: string;
  /** What it does, as it was looked up last. */
  standing?: { at: number; is: Standing };
  /** The `!` command that runs. */
  shell?: string;
  /** Those of its session, and ours; ours alone until it told. */
  commands: SlashCommand[];
}

/** Which objective each room is of. */
const objectives = new WeakMap<Room, { repo: Repository; key: string }>();
/** The objective the user is in; undefined in the hub. */
export const visitedObjective = () => {
  const room = currentRoom();
  return room && objectives.get(room);
};

/**
 * The entry of the last question in `conversation` that its session still
 * asks (`asks`), and its id. The session may be ahead of the conversation,
 * and behind it: a question that was answered or dropped stays an entry, and
 * hides none that still waits above it.
 */
const lastQuestion = (
  { items }: Conversation,
  asks: (id: string) => boolean,
) => {
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at];
    if (item?.kind !== "own" || item.shown.type !== "entry") continue;
    const { customType, data } = item.shown.entry;
    const id =
      customType === ORCA_DOCUMENT
        ? (data as DocumentData | undefined)?.question
        : customType === GITHUB_NOTICE
          ? draftQuestion(data)
          : undefined;
    if (id !== undefined && asks(id)) return { item, id };
  }
  return undefined;
};

/** Whether a session can be talked to. */
const usable = (session: ObjectiveSession | undefined) => session?.up === true;

/** The dialogs of `session` that can be answered. */
const waiting = (session: ObjectiveSession): OpenQuestion[] =>
  usable(session) ? session.questions : [];

export interface VisitDeps {
  ctx: ExtensionContext;
  host: ObjectiveHost;
  /**
   * Runs `/obj` with these arguments in the hub, from where the user is, who
   * is told there when it fails.
   */
  obj(args: string): void;
  /**
   * Archives objective `key` of `repo`, and tells whom `obj` tells, unless
   * `signal` aborts before anything of it ended. Resolves with whether it did.
   */
  archive(repo: Repository, key: string, signal: AbortSignal): Promise<boolean>;
  /** Completes the arguments of `/obj`. */
  completeObj?(prefix: string): Promise<AutocompleteItem[]>;
  /** Runs `/orca` with these arguments in the hub, as `obj` does `/obj`. */
  orca(args: string): void;
  /** Completes the arguments of `/orca`. */
  completeOrca?(prefix: string): Promise<AutocompleteItem[]>;
  /** Runs `/health` with these arguments in the hub, as `obj` does `/obj`. */
  health(args: string): void;
  /** Completes the arguments of `/health`. */
  completeHealth?(prefix: string): Promise<AutocompleteItem[]>;
  /**
   * The repository the hub is in, once that is known. The host has the
   * sessions of every repository this process was in: only this one's
   * objectives wait here, and `/obj` would open no other's.
   */
  repo(): Repository | undefined;
  /** For tests, how sessions are launched. */
  launch?: Pick<OpenObjective, "entry" | "pi" | "startMs"> & { logs?: string };
}

/** How many rows what holds a session up may take under its conversation. */
const BELOW_ROWS = 4;
/** How many rows the conversation keeps, whatever is said under it. */
const CONVERSATION_ROWS = 4;

export class Visits {
  private readonly visits = new Map<string, Visit>();
  /** The sessions whose objective is being archived, as their chat asked. */
  private readonly archiving = new Map<ObjectiveSession, AbortController>();
  /** How many messages of the user's are on their way into a session. */
  private readonly sending = new Map<ObjectiveSession, number>();
  private readonly unlisten: () => void;
  private readonly unsource: () => void;
  private readonly unfollow: () => void;
  private readonly settings: { hideThinking: boolean; outputPad: number };
  private hideThinking: boolean;
  private expanded: boolean;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Whoever follows what the objectives' notifications are. */
  private readonly followers = new Set<() => void>();
  /** What was last found out about a lock that is being recovered. */
  private recovery: { until: number; text: string | undefined } | undefined;

  constructor(private readonly deps: VisitDeps) {
    const { ctx, host } = deps;
    const settings = SettingsManager.create(ctx.cwd);
    this.settings = {
      hideThinking: settings.getHideThinkingBlock(),
      outputPad: settings.getOutputPad(),
    };
    this.hideThinking = this.settings.hideThinking;
    this.expanded = ctx.ui.getToolsExpanded?.() ?? false;
    host.listen((event) => this.hear(event));
    this.unlisten = onRoomChange(() => {
      host.visiting = this.here?.at;
      this.read();
      this.looked();
      this.tellWaiting();
    });
    this.unsource = registerSource({
      name: "objective",
      color: OBJECTIVE.color,
      list: () => this.waiting(),
      follow: (listener) => {
        this.followers.add(listener);
        return () => {
          this.followers.delete(listener);
        };
      },
    });
    // In a room the footer reads the status from the room.
    this.unfollow = followNotifications(() => renderRoom());
  }

  /** The visit the user is in. */
  private get here(): Visit | undefined {
    const id = currentRoom()?.id;
    return id === undefined ? undefined : this.visits.get(id);
  }
  /** The key of the objective the user is in. */
  get current(): string | undefined {
    return this.here?.objective.key;
  }

  /** The user has seen what the session they are in replied. */
  private read(): void {
    const { here } = this;
    const session = here && this.deps.host.get(here.repo, here.objective.key);
    for (const reply of [session?.reply, session?.ending])
      if (reply) reply.read = true;
  }

  /** Back in the objective the user was in when the hub was reloaded. */
  resume(): void {
    const { host } = this.deps;
    const session = host
      .all()
      .find((s) => objectiveDir(s.repo, s.key) === host.visiting);
    if (session) {
      const visit = this.visit(session.repo, session.key);
      this.follow(visit, session);
      enterRoom(visit.room);
    }
    // What nobody heard while the hub was reloading.
    for (const session of host.all()) {
      this.note(session, true);
      this.archive(session);
    }
    this.tellWaiting();
  }

  /** Whether the user is in the room of the objective of `session`. */
  private inside(session: ObjectiveSession): boolean {
    return this.here?.at === objectiveDir(session.repo, session.key);
  }

  /**
   * The user is in an objective: what ended there is seen, and waits on as
   * that until it is over. What a tool of the hub asked of it in vain, or
   * its session told of, is said whole in its room, since nothing there
   * shows it, and waits no more.
   */
  private looked(): void {
    const { here } = this;
    if (!here) return;
    for (const session of this.deps.host.all())
      if (this.inside(session))
        seeUnread(session, (level, text) =>
          here.conversation.say(level, text, true),
        );
  }

  /**
   * The user dealt with objective `key` from where they are: they closed its
   * session or archived it. What ended there before is read by that, and
   * waits for nobody. What the hub's model hears of it stays.
   */
  retire(repo: Repository, key: string): string[] {
    const raised = retire(this.deps.host, repo, key);
    this.changed();
    return raised;
  }

  /** What the objectives have for the user may be another thing: the hub's repository is known or another, or the host's notes were changed. */
  changed(): void {
    if (!this.closed) this.tellWaiting();
  }

  /**
   * Goes into the session of objective `key`, launching it when none runs.
   * `prepare` comes first, when it has to: its worktree may have to be added
   * back.
   */
  enter(
    repo: Repository,
    key: string,
    options: { prepare?(): Promise<void> } = {},
  ): void {
    if (this.closed) return;
    const visit = this.visit(repo, key);
    visit.objective = loadObjective(repo, key);
    enterRoom(visit.room);
    void this.launch(visit, options);
  }

  /**
   * The session of objective `key`, launched when none runs, for who stays
   * where they are. Its worktree is there.
   */
  run(repo: Repository, key: string): ObjectiveSession {
    const { host } = this.deps;
    // A host from before an update, which a reload does not replace, would
    // launch it on a conversation that this Orca does not read. What it runs
    // goes on, and is followed.
    const running = host.get(repo, key);
    if ((!running || running.over) && typeof host.renew !== "function")
      throw new Error(STALE_HOST);
    const session = host.open(this.request(repo, key));
    const visit = this.visits.get(objectiveDir(repo, key));
    if (visit && visit.session !== session) this.follow(visit, session);
    return session;
  }

  /** What a session of objective `key` is launched with. */
  private request(repo: Repository, key: string): OpenObjective {
    const { ctx, launch } = this.deps;
    const logs = launch?.logs ?? logRoot();
    if (logs === undefined)
      throw new Error(
        "This Pi has no place for an objective's conversation: no log root outside every checkout",
      );
    return { repo, key, hub: ctx.cwd, ...launch, logs };
  }

  private async launch(
    visit: Visit,
    { prepare }: { prepare?(): Promise<void> },
  ): Promise<void> {
    const { host } = this.deps;
    const { repo, objective } = visit;
    const running = host.get(repo, objective.key);
    if (running && !running.over) {
      this.follow(visit, running);
      return;
    }
    visit.why = undefined;
    visit.standing = undefined;
    this.recovery = undefined;
    try {
      if (!fs.existsSync(objective.worktree)) await prepare?.();
      if (this.closed) return;
      this.run(repo, objective.key);
    } catch (error) {
      if (this.closed) return;
      visit.session = undefined;
      this.over(visit, `The session did not start: ${errorMessage(error)}`);
    }
  }

  /** Follows `session` as the one of `visit`. */
  private follow(visit: Visit, session: ObjectiveSession): void {
    visit.session = session;
    visit.why = undefined;
    visit.standing = undefined;
    this.settle(visit);
  }

  private visit(repo: Repository, key: string): Visit {
    const at = objectiveDir(repo, key);
    const known = this.visits.get(at);
    if (known) return known;
    const { host } = this.deps;
    const objective = loadObjective(repo, key);
    const input: RoomInput = host.inputs.get(at) ?? { draft: "", history: [] };
    host.inputs.set(at, input);
    const { conversation, view } = this.chat(at, objective.worktree);
    // Asked for on every key, and made again as the commands become known.
    let completer: { of: SlashCommand[]; by: CombinedAutocompleteProvider };
    const complete = () => {
      if (completer?.of !== visit.commands)
        completer = {
          of: visit.commands,
          by: new CombinedAutocompleteProvider(
            visit.commands,
            objective.worktree,
            fd(),
          ),
        };
      return completer.by;
    };
    const visits = this;
    /** Whether the session of this room still asks the question `id`. */
    const asks = (id: string): boolean =>
      visit.session !== undefined &&
      askedOf(visit.session).some((one) => one.id === id);
    const visit: Visit = {
      at,
      repo,
      objective,
      conversation,
      view,
      asked: new Map(),
      answered: { at: 0, key: now() },
      commands: BUILTINS,
      room: {
        id: at,
        input,
        place: { cwd: objective.worktree, branch: objective.branch },
        // Its session's own, as last read: they stay once it ended.
        get runs() {
          return visit.conversation.facts;
        },
        autocomplete: {
          getSuggestions: (...args) => complete().getSuggestions(...args),
          applyCompletion: (...args) => complete().applyCompletion(...args),
          shouldTriggerFileCompletion: (...args) =>
            complete().shouldTriggerFileCompletion(...args),
        },
        send: (text, how, question) => this.send(visit, text, how, question),
        asking: () => lastQuestion(visit.conversation, asks)?.id,
        drew: () => {
          const asked = lastQuestion(visit.conversation, asks);
          return asked !== undefined && visit.view.drew(asked.item);
        },
        // A plan counts as asked once the session says so and the chat shows it.
        presents: objectivePresents(() => {
          const shown = lastQuestion(visit.conversation, asks)?.id;
          const { session } = visit;
          const asked =
            session &&
            usable(session) &&
            askedOf(session).some(({ id }) => id === shown)
              ? shown
              : undefined;
          return { repo, key, asked };
        }),
        act: (id) => this.act(visit, id),
        get statuses() {
          return visits.statuses(visit);
        },
        render: (width, height, theme) =>
          this.render(visit, width, height, theme),
        scroll(by) {
          if (by === "start") visit.view.toStart();
          else if (by === "end") visit.view.follow();
          else visit.view.scrollBy(by);
        },
        say: (level, text, hub) =>
          visit.conversation.say(level, hub ? `Hub: ${text}` : text, hub),
      },
    };
    objectives.set(visit.room, { repo, key });
    this.visits.set(at, visit);
    return visit;
  }

  /** An empty conversation of the room `at`, and its view. */
  private chat(
    at: string,
    cwd: string,
  ): { conversation: Conversation; view: ConversationView } {
    const redraw = () => {
      if (currentRoom()?.id === at) renderRoom();
    };
    const conversation = new Conversation({ cwd, onChange: redraw });
    const view = createConversationView(conversation, {
      requestRender: redraw,
      renderers: objectiveRenderers(),
      toolsExpanded: this.expanded,
      ...this.settings,
      hideThinking: this.hideThinking,
    });
    return { conversation, view };
  }

  // What the sessions do.

  private hear(event: HostEvent): void {
    const { session } = event;
    const visit = this.visits.get(objectiveDir(session.repo, session.key));
    const mine = visit?.session === session ? visit : undefined;
    // A host from before an update keeps no lines, and hands the record on.
    if (event.type === "record") {
      this.archive(session);
      mine?.conversation.read(event.record);
      if (event.record.type === "message_end") this.read();
      // The footer draws it.
      if (event.record.method === "setStatus" && mine === this.here)
        renderRoom();
      return;
    }
    if (event.type === "problem") {
      if (mine && this.inside(session)) {
        mine.conversation.say("warning", event.message, true);
        return;
      }
      // Nobody is there to read it: it waits as what else nothing shows,
      // and is said in its room. The hub's model is told none of it.
      unreadOf(session.notes).push({
        what: PROBLEM,
        says: event.message,
        level: "warning",
        unseen: true,
        // Never the time of another: the later of two is the newer.
        at: noted(),
      });
      this.tellWaiting();
      return;
    }
    this.read();
    if (mine) this.settle(mine);
    if (visit) visit.standing = undefined;
    this.note(session);
    // The objective the user is in is no part of what waits: a turn there
    // changes nothing of it.
    if (!this.inside(session)) this.tellWaiting();
    viewerChanged();
    renderRoom();
    refreshObjectives(session.repo);
  }

  /**
   * Archives the objective of `session` once, if its chat asks for that, and
   * stops when it takes that back in time. The status goes only once that is
   * over: where this hub ended before it, the next one finds it still asked.
   */
  private archive(session: ObjectiveSession): void {
    const { statuses, repo, key } = session;
    // They wrote before they could know of it.
    if (this.sending.get(session)) statuses.delete(ARCHIVE_STATUS);
    const running = this.archiving.get(session);
    if (!statuses.has(ARCHIVE_STATUS)) running?.abort();
    if (this.closed || running || !statuses.has(ARCHIVE_STATUS)) return;
    const controller = new AbortController();
    this.archiving.set(session, controller);
    const { here } = this;
    const archive = () => this.deps.archive(repo, key, controller.signal);
    // As `/obj archive` typed in its room: what it says is shown there.
    const done =
      here && here.at === objectiveDir(repo, key) ? inRoom(archive) : archive();
    void done.then((archived) => {
      this.archiving.delete(session);
      // Taken back, and maybe asked for again since.
      if (controller.signal.aborted) this.archive(session);
      else if (archived || !this.closed) statuses.delete(ARCHIVE_STATUS);
    });
  }

  /**
   * Takes in what is new of `session`, once, and no chat gets a line of
   * it. That it needs the user is a state, which is a notification for as
   * long as it lasts (`waiting`). That its build or the session itself
   * ended is kept as unread until that is over (`outdate`, `retire`, a
   * dismissal), seen once they were in its room, and is one too; so is
   * what a tool of the hub asked of it in vain, until they are told there.
   */
  private note(session: ObjectiveSession, missed = false): void {
    const { notes } = session;
    const news = newsOf(session, missed).slice(notes.told);
    notes.told += news.length;
    const unread = unreadOf(notes);
    for (const item of news) if (item.request === undefined) unread.push(item);
    outdate(session);
    if (this.inside(session)) this.looked();
  }

  /** Brings `visit` up to where its session is. */
  private settle(visit: Visit): void {
    const { session, conversation } = visit;
    if (!session) return;
    const { state } = session;
    if (usable(session) && visit.attached !== session) {
      visit.attached = session;
      void conversation.attach({
        entries: (since) => session.entries(since),
        facts: () => session.facts(),
      });
      void this.readCommands(visit, session);
    }
    // In the words for a person: `warning` is what its model is told.
    if (state.name === "ready" && state.says && !visit.why)
      visit.why = state.says;
    if ("reason" in state)
      this.over(
        visit,
        `${state.name === "failed" ? "The session did not start" : "The session ended"}: ${state.reason}`,
      );
    this.ask(visit);
  }

  private over(visit: Visit, why: string): void {
    if (visit.why === why) return;
    visit.why = why;
    visit.standing = undefined;
    visit.shell = undefined;
    visit.attached = undefined;
    visit.conversation.end();
    visit.conversation.say(
      visit.session?.stopped ? "info" : "error",
      why,
      true,
    );
    this.ask(visit);
    renderRoom();
  }

  /** What the footer says in the room: of its session, and who else waits. */
  private statuses({ session }: Visit): ReadonlyMap<string, string> {
    const waits = notificationStatus();
    return new Map([
      // Wherever it is in the list, the footer draws it last and shortens it.
      ...(waits === undefined ? [] : [[NOTIFICATIONS_STATUS, waits] as const]),
      ...(session && !session.over
        ? [...session.statuses].filter(([key]) => key !== ARCHIVE_STATUS)
        : []),
    ]);
  }

  private async readCommands(
    visit: Visit,
    session: ObjectiveSession,
  ): Promise<void> {
    try {
      const { commands } = (await session.control("get_commands")) as {
        commands: SlashCommand[];
      };
      visit.commands = [
        ...BUILTINS,
        ...commands.map(({ name, description }) => ({
          name,
          description,
          ...(name === "obj" && this.deps.completeObj
            ? { getArgumentCompletions: this.deps.completeObj }
            : {}),
          ...(name === "orca" && this.deps.completeOrca
            ? { getArgumentCompletions: this.deps.completeOrca }
            : {}),
          ...(name === "health" && this.deps.completeHealth
            ? { getArgumentCompletions: this.deps.completeHealth }
            : {}),
        })),
      ];
    } catch {
      // It ended meanwhile: its end is told.
    }
  }

  // Questions.

  /** Asks here what the session asks, and withdraws what it no longer does. */
  private ask(visit: Visit): void {
    const { session, asked } = visit;
    const open = session ? waiting(session) : [];
    for (const [request, controller] of asked)
      if (!open.some((question) => question.request === request)) {
        asked.delete(request);
        controller.abort();
      }
    if (!session) return;
    for (const question of open) {
      if (asked.has(question.request)) continue;
      const controller = new AbortController();
      asked.set(question.request, controller);
      this.put(visit, question, controller.signal)
        .then((answer) => {
          // Withdrawn, or this hub's session ended: it is still asked there.
          if (
            answer === "withdrawn" ||
            asked.get(question.request) !== controller
          )
            return;
          asked.delete(question.request);
          visit.answered = { at: Date.now(), key: now() };
          session.answer(question.request, answer.value);
        })
        .catch((error) => visit.conversation.say("error", errorMessage(error)));
    }
  }

  /** Puts one question to the user; what they answer is what its method takes. */
  private async put(
    visit: Visit,
    { method, question, record }: OpenQuestion,
    signal: AbortSignal,
  ): Promise<{ value: string | boolean | undefined } | "withdrawn"> {
    const { ctx } = this.deps;
    const text = (value: unknown) =>
      typeof value === "string" && value !== "" ? value : undefined;
    const title = question?.title ?? text(record.title) ?? "A question";
    let withdrawn = false;
    const choose = (
      choices: { label: string; description?: string }[],
      first?: string,
    ) =>
      pick(ctx, {
        room: visit.at,
        title,
        // A document is in the conversation, right above.
        message: question
          ? question.document
            ? undefined
            : question.message
          : text(record.message),
        choices,
        initial: Math.max(
          0,
          choices.findIndex(({ label }) => label === first),
        ),
        signal,
        onWithdraw: () => {
          withdrawn = true;
        },
      });
    if (method === "select" || method === "confirm") {
      const labels =
        method === "confirm" ? ["Yes", "No"] : (record.options as string[]);
      const answer = await choose(
        question?.choices ?? labels.map((label) => ({ label })),
        question?.default,
      );
      if (withdrawn) return "withdrawn";
      return {
        value:
          method === "confirm" && answer !== undefined
            ? answer === "Yes"
            : answer,
      };
    }
    // Pi's own dialog has the keys at once, so it comes only when asked for:
    // here, or by the answer just given, as "Other…" does.
    let wanted =
      visit === this.here &&
      Date.now() - visit.answered.at < FOLLOWS_MS &&
      !typedSince(visit.answered.key);
    for (;;) {
      if (!wanted) {
        const choice = await choose([
          { label: ANSWER, description: "opens a line to type it in" },
          { label: DISMISS, description: "leaves it without an answer" },
        ]);
        if (withdrawn) return "withdrawn";
        if (choice !== ANSWER) return { value: undefined };
      }
      wanted = false;
      // The next key may have gone out already: then it is asked again when
      // the user is back. Pi's editor takes no signal, but nothing that takes
      // the user out runs while a dialog has the keys (`movable`).
      if (visit !== this.here) continue;
      const out = new AbortController();
      const unlisten = onRoomChange(() => out.abort());
      const value = await inRoom(() =>
        method === "input"
          ? ctx.ui.input(
              title,
              question?.placeholder ?? text(record.placeholder),
              { signal: AbortSignal.any([signal, out.signal]) },
            )
          : ctx.ui.editor(title, text(record.prefill)),
      ).finally(unlisten);
      if (signal.aborted) return "withdrawn";
      if (value !== undefined) return { value };
    }
  }

  /**
   * What the objectives have for the user now, any but the one they are in:
   * one notification each, since an objective is one thing to open. Made
   * anew from what the host keeps, so a reload of the hub says the same.
   */
  private waiting(): Notification[] {
    const here = this.deps.repo()?.storage;
    return this.deps.host
      .all()
      .filter(
        (session) =>
          // What ended in another repository waits there, in the host.
          session.repo.storage === here && !this.inside(session),
      )
      .flatMap((session): Notification[] => {
        const { title, slug, archive } = named(session);
        const unread = unreadOf(session.notes);
        const { key } = session;
        // One that is archived cannot be opened: whoever archived it,
        // nothing of it waits but a problem that nobody was told, which
        // opening its row says whole.
        if (archive !== undefined) {
          const problems = unread.filter(({ what }) => what === PROBLEM);
          unread.splice(0, unread.length, ...problems);
          const last = problems.at(-1);
          if (!last) return [];
          /** Takes `said` off, and nothing that came since the row was made. */
          const told = (said: readonly News[]) => {
            const rest = unread.filter((item) => !said.includes(item));
            unread.splice(0, unread.length, ...rest);
            this.tellWaiting();
          };
          return [
            {
              id: objectiveDir(session.repo, key),
              title,
              name: slug,
              reason: [last.what, last.says].filter(Boolean).join(" · "),
              urgency: URGENCIES[last.level],
              since: notedAt(last),
              revision: problems.map((item) => identity(item)).join("\n"),
              open: (mode) => {
                // Out of the list first: what is said is under it.
                mode.switchTo("normal");
                for (const { what, says } of problems)
                  mode.ctx.ui.notify(
                    `${title} (archived): ${what}${says ? `: ${says}` : ""}`,
                    "warning",
                  );
                told(problems);
                return undefined;
              },
              // Only what the row said: an older one under it shows next.
              dismiss: () => told([last]),
            },
          ];
        }
        // What another Pi did since is heard of from nobody: a build of it
        // that began there is read here, as the list is asked for.
        outdate(session);
        const waits = waitsOf(session);
        if (!waits) return [];
        // All that a dismissal of this row takes away: what it says, and
        // whatever of the objective they have seen already. A reply they
        // read is that also while no row may say it, as something runs,
        // and so is one whose turn is not over yet.
        const replies: (Reply | undefined)[] = [session.reply, session.ending];
        const hides = replies.filter(
          (reply): reply is Reply =>
            reply !== undefined &&
            !reply.hidden &&
            (reply === waits.of || reply.read),
        );
        const covered = unread.filter(
          (item) => item === waits.of || item.seen === true,
        );
        return [
          {
            id: objectiveDir(session.repo, key),
            title,
            name: slug,
            reason: waits.reason,
            urgency: waits.urgency,
            ...(waits.at ? { since: waits.at } : {}),
            ...(waits.seen ? { seen: true } : {}),
            revision:
              waits.asks ??
              [
                ...(waits.of ? [`says ${identity(waits.of)}`] : []),
                ...hides.map((one) => `reply ${identity(one)} ${one.read}`),
                ...covered.map(
                  (item) => `end ${identity(item)} ${item.seen === true}`,
                ),
              ].join("\n"),
            open: (mode) => {
              // The line goes to where the key was pressed, as `o` gives it.
              const { target } = mode;
              mode.switchTo("normal");
              dispatch("obj", `/obj open ${key}`, target);
              return undefined;
            },
            ...(waits.stays === undefined
              ? {
                  dismiss: () => {
                    // What came since the row was made is not what they
                    // saw, nor what is unseen under what it said.
                    const since = unread.filter(
                      (item) => !covered.includes(item),
                    );
                    unread.splice(0, unread.length, ...since);
                    for (const hidden of hides) hidden.hidden = true;
                    this.tellWaiting();
                  },
                }
              : { stays: waits.stays }),
          },
        ];
      });
  }

  /** Says that the objectives' notifications may be others. */
  private tellWaiting(): void {
    for (const follower of [...this.followers]) follower();
  }

  // What the user types.

  private send(
    visit: Visit,
    text: string,
    how: "prompt" | "followUp",
    question: string | undefined,
  ): Sent | Promise<Sent> {
    const { name, args } = readCommand(text);
    const { slug } = visit.objective;
    if (name !== undefined && VIEWS.includes(name)) {
      const verbs = name === "health" || name === "obj" || name === "git";
      if (words(args).length === 0)
        return openMode(name)
          ? undefined
          : {
              refused: `The ${name} view cannot open over what is on screen now`,
            };
      if (!verbs) {
        // Its help is its one line, and no refusal: the line is not put back.
        if (args.trim() !== "help") return { refused: viewUsage(name) };
        visit.view.follow();
        visit.conversation.say("info", viewUsage(name), false);
        return undefined;
      }
    }
    if (name === "obj") {
      const [verb, ...rest] = words(args);
      // Those choose or make an objective, or end this session: the hub does
      // them, called with what was read here.
      if (["open", "new", "close", "archive"].includes(verb ?? "")) {
        // Without a name both mean this room's objective, and so does a
        // close that has only its flag.
        const here =
          (verb === "archive" && rest.length === 0) ||
          (verb === "close" && rest.every((word) => word.startsWith("--")));
        this.deps.obj(here ? [verb, slug, ...rest].join(" ") : args);
        return undefined;
      }
    }
    if (name === "reload") {
      if (!this.deps.ctx.isIdle())
        return {
          refused: "The hub is at work, and reloads only once it is done",
        };
      const refused = reloadPi();
      return refused === undefined ? undefined : { refused };
    }
    if (name === "orca") {
      // The settings are the repository's, and nobody has to go out for
      // them: they say nothing in the hub's chat.
      if (words(args)[0] !== "config")
        return {
          refused:
            "Only /orca config works here: esc goes to the hub, which runs the rest",
        };
      this.deps.orca(args);
      return undefined;
    }
    if (name === "health") {
      // What the user decides about an item says nothing in the hub's chat.
      // The status and a fix do, and what a fix asks is answered there.
      if (!isDoctorMark(words(args)[0]))
        return {
          refused:
            "Only /health done, dismiss and reopen work here: esc goes to the hub, which runs the rest",
        };
      this.deps.health(args);
      return undefined;
    }
    if (name === "git" && words(args)[0] === REPOSITORY)
      return {
        refused: `/git ${REPOSITORY} is about the repository, not this objective: esc goes to the hub, which runs it`,
      };
    const { session } = visit;
    if (!session || session.over)
      return {
        refused: `The session is not running: /obj open ${slug} opens it again`,
      };
    if (!usable(session))
      return {
        refused: "The session is still starting: send it once it is up",
      };
    // What comes of it is at the end, a refusal too.
    visit.view.follow();
    if (name === "new") return this.renew(visit, session, args);
    if (text.startsWith("!")) return this.runShell(visit, session, text);
    // With the question the user had before them, if the session still asks it.
    const asked = askedOf(session).find(({ id }) => id === question);
    const send = (how?: "followUp" | "steer") =>
      session.fromUser(text, how, asked?.id);
    if (name !== undefined)
      return this.command(visit, session, send, name, args);
    // It takes an archive back, which the session itself says only once the
    // message reached its model: a mention or an image may take a while.
    session.statuses.delete(ARCHIVE_STATUS);
    this.archive(session);
    this.sending.set(session, (this.sending.get(session) ?? 0) + 1);
    return send(how === "followUp" ? "followUp" : "steer")
      .finally(() =>
        this.sending.set(session, (this.sending.get(session) ?? 1) - 1),
      )
      .then(() => undefined);
  }

  /**
   * `/new`: another session of the objective, on a new conversation, in place
   * of `session`, whose file stays. The user stays in the room, whose chat is
   * empty until the new session tells its own: nothing of the old one is
   * drawn as its. It takes no words. Refused in one line while anything runs
   * that the session's end would cut off, the setup of its worktree included, by what the hub heard and by the session's own word,
   * since what it just began is heard of a moment later. The objective is in
   * its records, from which the new session loads it.
   */
  private async renew(
    visit: Visit,
    session: ObjectiveSession,
    args: string,
  ): Promise<Sent> {
    const { host } = this.deps;
    const { repo, objective } = visit;
    const { key } = objective;
    // Refused, so the words go back into the input: a new chat takes none.
    if (args !== "")
      return {
        refused:
          "/new takes no words: it starts a new session of this objective, and what you want to say goes into its chat afterwards",
      };
    // A host from before an update, which a reload does not replace.
    if (typeof host.renew !== "function") return { refused: STALE_HOST };
    /** What its end would cut off, by what was heard of it. */
    const heard = () => [
      ...(visit.shell === undefined ? [] : [`!${visit.shell}`]),
      ...endsWith(repo, key, session).values(),
      ...(session.queued.length > 0
        ? ["a message of the hub's that it has not read yet"]
        : []),
      ...(session.handing ? ["what was just sent to it"] : []),
    ];
    const refusal = (running: string[]): Sent => ({
      refused: `/new would cut off ${[...new Set(running)].join(" and ")}: wait until it is over, or stop it first`,
    });
    if (heard().length > 0) return refusal(heard());
    let running: string[];
    try {
      const said = await session.facts();
      running = [
        ...heard(),
        ...(said.running || said.pending > 0 ? ["the turn it is in"] : []),
        ...(said.compacting ? ["its compaction"] : []),
      ];
    } catch (error) {
      return { refused: errorMessage(error) };
    }
    if (running.length > 0) return refusal(running);
    if (this.closed || visit.session !== session || !usable(session))
      return { refused: "That session has ended meanwhile: once more, please" };
    let next: ObjectiveSession;
    try {
      next = host.renew(this.request(repo, key), objective.worktree);
    } catch (error) {
      return { refused: errorMessage(error) };
    }
    visit.view.dispose();
    Object.assign(visit, this.chat(visit.at, objective.worktree));
    visit.attached = undefined;
    visit.commands = BUILTINS;
    this.follow(visit, next);
    viewerChanged();
    renderRoom();
    return undefined;
  }

  /** Runs `!command`, or `!!command`, which the model is not told of. */
  private runShell(
    visit: Visit,
    session: ObjectiveSession,
    text: string,
  ): Sent {
    if (visit.shell !== undefined)
      return { refused: `Still running ${visit.shell}: /abort stops it` };
    const excludeFromContext = text.startsWith("!!");
    const command = text.slice(excludeFromContext ? 2 : 1).trim();
    if (command === "") return undefined;
    visit.shell = command;
    session
      .control("bash", { command, excludeFromContext })
      .catch((error) => visit.conversation.say("error", errorMessage(error)))
      .finally(() => {
        visit.shell = undefined;
        // Pi tells of no entry of its.
        void visit.conversation.refresh();
        renderRoom();
      });
    renderRoom();
    return undefined;
  }

  private command(
    visit: Visit,
    session: ObjectiveSession,
    /** Hands the line on as it was typed. */
    send: () => Promise<unknown>,
    name: string,
    args: string,
  ): Sent {
    const { conversation } = visit;
    /** It ends whenever it does: only its failure is news. */
    const run = (work: Promise<unknown>) => {
      work.then(
        () => conversation.refresh(),
        (error) => conversation.say("error", errorMessage(error)),
      );
      return undefined;
    };
    if (name === "compact")
      return run(
        session.control(
          "compact",
          args === "" ? {} : { customInstructions: args },
        ),
      );
    if (name === "model") {
      const [, provider, modelId] = /^([^/\s]+)\/(\S+)$/.exec(args) ?? [];
      if (!modelId)
        return { refused: "Name it in full: /model <provider>/<id>" };
      return run(session.control("set_model", { provider, modelId }));
    }
    if (visit.commands === BUILTINS)
      return {
        refused: "The session has not told its commands yet: once more, please",
      };
    if (visit.commands.some((command) => command.name === name))
      return run(send());
    return {
      refused: `/${name} is no command here. Of Pi's own only ${BUILTINS.map((b) => `/${b.name}`).join(", ")} and /quit are; the others work in the hub: esc goes there`,
    };
  }

  private act(
    visit: Visit,
    id: string,
  ): Promise<string | undefined> | undefined {
    const { session, conversation } = visit;
    if (id === "app.tools.expand") {
      this.expanded = !this.expanded;
      for (const { view } of this.visits.values())
        view.setToolsExpanded(this.expanded);
      return Promise.resolve(undefined);
    }
    if (id === "app.thinking.toggle") {
      this.hideThinking = !this.hideThinking;
      for (const each of this.visits.values())
        each.view.setHideThinking(this.hideThinking);
      return Promise.resolve(undefined);
    }
    const known = [
      "app.interrupt",
      "app.message.dequeue",
      "app.message.copy",
      "app.model.cycleForward",
      "app.thinking.cycle",
    ];
    if (!known.includes(id)) return undefined;
    // There is nothing to interrupt, to take back or to change.
    if (!session || !usable(session)) return Promise.resolve(undefined);
    const again = ({ steering, followUp }: Record<string, string[]>) =>
      [...(steering ?? []), ...(followUp ?? [])].join("\n\n") || undefined;
    const say = (text: string) => {
      conversation.say("info", text);
      return undefined;
    };
    return (async () => {
      switch (id) {
        case "app.interrupt": {
          if (visit.shell !== undefined) await session.control("abort_bash");
          if (!conversation.activity && !conversation.queue?.steering.length)
            return undefined;
          return again(await session.abort());
        }
        case "app.message.dequeue":
          return (
            again(
              (await session.control("clear_queue")) as Record<
                string,
                string[]
              >,
            ) ?? say("No queued messages to restore")
          );
        case "app.message.copy": {
          const { text } = (await session.control(
            "get_last_assistant_text",
          )) as { text?: string | null };
          if (!text) return say("No agent messages to copy yet.");
          await copyToClipboard(text);
          return say("Copied last agent message to clipboard");
        }
        default: {
          const changed = await session.control(
            id === "app.thinking.cycle"
              ? "cycle_thinking_level"
              : "cycle_model",
          );
          void conversation.refresh();
          return changed ? undefined : say("There is no other to choose from");
        }
      }
    })();
  }

  // What the screen says.

  private render(
    visit: Visit,
    width: number,
    height: number,
    theme: Theme,
  ): string[] {
    // A blank row keeps the title off the terminal's edge.
    const head = ["", this.title(visit, width, theme), ""];
    const all = this.below(visit, theme).flatMap((line) =>
      wrapTextWithAnsi(line, Math.max(1, width - 2)).map((row) => ` ${row}`),
    );
    // A few rows at most, and never the conversation's last ones: what it
    // asks has to be seen to be answered. The session's chat has the whole.
    const most = Math.max(
      1,
      Math.min(BELOW_ROWS, height - head.length - CONVERSATION_ROWS),
    );
    const below =
      all.length <= most
        ? all
        : [
            ...all.slice(0, Math.max(1, most - 1)),
            ...(most > 1
              ? [
                  ` ${theme.fg("dim", visit.session?.state.name === "ready" ? "… the whole warning is in the conversation above" : "…")}`,
                ]
              : []),
          ];
    const room = Math.max(0, height - head.length - below.length);
    return [...head, ...visit.view.render(width, room, theme), ...below];
  }

  /** Which objective it is, how it stands, and whether the hub waits. */
  private title(visit: Visit, width: number, theme: Theme): string {
    const { objective } = visit;
    const dim = (text: string) => theme.fg("dim", text);
    const { rank, symbol, word, color } = this.standing(visit);
    const state = theme.fg(color, rank === 0 ? `${symbol} ${word}` : word);
    const hub = hubWaits() ? theme.fg("warning", "! the hub needs you") : "";
    // As the rows under it begin.
    const fit = rowFit(theme, OBJECTIVE, undefined, 1, width);
    const lead = fit.margin + fit.lead;
    const tail = `${dim(" · ")}${state}`;
    const room =
      width - visibleWidth(lead) - visibleWidth(tail) - visibleWidth(hub) - 3;
    // Who waits stays, however narrow it is.
    if (room < 8)
      return truncateToWidth(hub ? ` ${hub}${tail}` : ` ${state}`, width);
    const name = truncateToWidth(objective.title, room);
    const left = `${lead}${theme.bold(name)}${tail}`;
    const gap = width - visibleWidth(left) - visibleWidth(hub) - 1;
    return `${left}${" ".repeat(gap)}${hub}`;
  }

  /**
   * What the objective does, looked up again when its session tells something
   * and once a second: this is asked for every frame.
   */
  private standing(visit: Visit): Standing {
    const { repo, objective, session, why } = visit;
    const known = visit.standing;
    if (known && Date.now() - known.at < 1000) return known.is;
    const is = session
      ? objectiveStanding(repo, objective.key, session)
      : // It is about to be launched, or could not be.
        standingOf({
          session: {
            ...{ over: false, up: false, busy: false },
            state:
              why === undefined
                ? { name: "launching" }
                : { name: "failed", reason: why },
          },
        });
    visit.standing = { at: Date.now(), is };
    return is;
  }

  /** Between the conversation and the input: what holds the session up. */
  private below(visit: Visit, theme: Theme): string[] {
    const { session, objective, why } = visit;
    if (visit.shell !== undefined)
      return [
        `${theme.fg("accent", "Running")} ${visit.shell.replace(/\s+/g, " ")} ${theme.fg("dim", "· /abort stops it")}`,
      ];
    if (session && !session.over) {
      if (session.state.name === "ready")
        return why === undefined
          ? []
          : why.split("\n").map((line) => theme.fg("warning", line));
      return [
        theme.fg(
          "muted",
          session.state.name === "provisioning"
            ? "The worktree is still being set up. You can talk already."
            : "Starting the session…",
        ),
      ];
    }
    if (why === undefined) return [theme.fg("muted", "Starting the session…")];
    const recovering = this.recovering(visit);
    return [
      ...(recovering === undefined ? [] : [theme.fg("warning", recovering)]),
      `${theme.fg("accent", `/obj open ${objective.slug}`)} ${theme.fg("dim", "opens it again; the conversation is saved")}`,
    ];
  }

  /** What still holds the objective of a session that is gone, looked up once a second. */
  private recovering(visit: Visit): string | undefined {
    const now = Date.now();
    if (!this.recovery || this.recovery.until <= now) {
      this.recovery = {
        until: now + 1000,
        text: ownedElsewhere(visit.repo, visit.objective.key),
      };
      if (this.recovery.text !== undefined) {
        clearTimeout(this.timer);
        this.timer = setTimeout(renderRoom, 1000);
        this.timer.unref();
      }
    }
    return this.recovery.text;
  }

  /** Forgets what it draws. The sessions, the drafts and where the user is stay. */
  close(): void {
    const { host } = this.deps;
    this.closed = true;
    // The next hub begins them anew, unless they are taken back meanwhile.
    for (const archiving of this.archiving.values()) archiving.abort();
    this.unlisten();
    this.unsource();
    this.unfollow();
    clearTimeout(this.timer);
    host.listen(undefined);
    for (const visit of this.visits.values()) {
      visit.asked.clear();
      visit.view.dispose();
    }
    leaveRoom();
  }
}

/**
 * The command that `text` is, read as Pi does: whatever starts with a slash is
 * one, and its name ends at the first space, no other blank. None in a prompt.
 */
function readCommand(text: string): { name?: string; args: string } {
  if (!text.startsWith("/")) return { args: "" };
  const space = text.indexOf(" ");
  return space === -1
    ? { name: text.slice(1), args: "" }
    : { name: text.slice(1, space), args: text.slice(space + 1).trim() };
}

/** What each thing noted is told apart by, as long as it is kept. */
const identities = new WeakMap<object, number>();
let identified = 0;
/**
 * Which one `noted` is, among all that a row may say: two things of one
 * moment that say the same are two, and so are those of a host from before
 * an update, which have no time. It lasts as long as this load of the code,
 * which is as long as a frame that drew it.
 */
const identity = (noted: object): number => {
  const known = identities.get(noted);
  if (known !== undefined) return known;
  identities.set(noted, ++identified);
  return identified;
};

/** The last time that was given to something noted. */
let last = 0;
/**
 * Now, for what is noted: as the clock has it, but never twice the same, so
 * that of two things noted in the same millisecond the later is the newer.
 */
const noted = () => {
  last = Math.max(Date.now(), last + 0.001);
  return last;
};
/**
 * Since when something waits that is noted now. What is noted as it happens
 * waits since then, in the order of that. What was `missed`, since it
 * happened while nobody listened, over a reload of the hub, is all noted at
 * once and in no order: that waits since it `happened`, where the host says
 * when that was.
 */
const since = (happened: number | undefined, missed: boolean): number =>
  missed && happened !== undefined ? happened : noted();
/** `at` as a time, when it is one. */
const timeOf = (at: string | undefined): number | undefined => {
  const time = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isNaN(time) ? undefined : time;
};

/**
 * The news of the objective of `session` so far, with what is new by now: that
 * it needs the user, how a build it ran ended, and that it did. `missed`: it
 * is noted late, by a hub that was not listening when it happened (`since`).
 */
export function newsOf(session: ObjectiveSession, missed = false): News[] {
  const { state, notes, generation } = session;
  const { news } = notes;
  // A host from before an update says of no reply when it was said.
  const reply: { id: string; at?: number } | undefined = session.reply;
  for (const { id, says } of needsOf(session)) {
    if (notes.questions.has(id)) continue;
    notes.questions.add(id);
    news.push({
      what: "needs you",
      says,
      level: "warning",
      request: id,
      at: since(reply?.id === id ? reply.at : undefined, missed),
    });
  }
  const ended = buildEnd(session, missed);
  if (ended) {
    notes.build = ended.at;
    if (ended.news) news.push(ended.news);
  }
  if ("reason" in state && generation > notes.ended) {
    notes.ended = generation;
    if (!session.stopped)
      news.push({
        what:
          state.name === "failed"
            ? "its session did not start"
            : "its session ended",
        says: state.reason,
        level: "error",
        launch: generation,
        at: since(timeOf(session.owned.to), missed),
      });
  }
  return news;
}

/**
 * The user dealt with objective `key` from where they are: they closed its
 * session or archived it. What ended there before is read by that, and so
 * is the news nobody took in yet, as what was asked of it in vain while no
 * hub listened; what the hub's model heard of is left as it is. It is the
 * host's, so that a command a reload overtook still does it. Returns the
 * problems its session told of and nobody read, which are not settled by
 * that and stay unread: whoever ends it says them, and only then takes them
 * off (`saidProblems`), so that a command whose session is gone leaves them
 * to the hub that is there.
 */
export function retire(
  host: Pick<ObjectiveHost, "get">,
  repo: Repository,
  key: string,
): string[] {
  const session = host.get(repo, key);
  if (!session) return [];
  const { notes } = session;
  notes.told = newsOf(session).length;
  const unread = unreadOf(notes);
  const problems = unread.filter(({ what }) => what === PROBLEM);
  unread.splice(0, unread.length, ...problems);
  return problems.flatMap(({ says }) => (says ? [says] : []));
}

/**
 * The user opened the objective of `session` in the conversation that has
 * taken its session's place: what was unread of it is read, and over. What
 * nothing there shows (`unseen`) is said whole through `say` first, and all
 * of it is unread no more only once that was said. The model's news stays.
 */
export function readUnread(
  session: Pick<ObjectiveSession, "notes">,
  say: (level: "info" | "warning" | "error", text: string) => void,
): void {
  const unread = unreadOf(session.notes);
  const read = [...unread];
  tell(read, say);
  unread.splice(
    0,
    unread.length,
    ...unread.filter((one) => !read.includes(one)),
  );
}

/**
 * The user is in the room of the objective of `session`. What nothing there
 * shows (`unseen`) is said whole through `say`, and waits no more once that
 * was said: being told it is its end. What ended there is seen, and stays
 * until it is over. The model's news stays.
 */
export function seeUnread(
  session: Pick<ObjectiveSession, "notes">,
  say: (level: "info" | "warning" | "error", text: string) => void,
): void {
  const unread = unreadOf(session.notes);
  const read = [...unread];
  tell(read, say);
  for (const item of read) if (!item.unseen) item.seen = true;
  unread.splice(
    0,
    unread.length,
    ...unread.filter((one) => !(one.unseen && read.includes(one))),
  );
}

/** Says through `say` what of `news` no standing shows. */
function tell(
  news: readonly News[],
  say: (level: "info" | "warning" | "error", text: string) => void,
): void {
  for (const { unseen, what, says, level } of news)
    if (unseen)
      say(
        level === "error" || level === "warning" ? level : "info",
        `${what}${says ? `: ${says}` : ""}`,
      );
}

/** The user was told the problems that `retire` handed back: they wait no more. */
export function saidProblems(
  host: Pick<ObjectiveHost, "get">,
  repo: Repository,
  key: string,
): void {
  const session = host.get(repo, key);
  if (!session) return;
  const unread = unreadOf(session.notes);
  const rest = unread.filter(({ what }) => what !== PROBLEM);
  unread.splice(0, unread.length, ...rest);
}

/** What a problem its session tells of is called, where the user is not in it. */
export const PROBLEM = "its session has a problem";

/** The one thing of an objective that waits for the user. */
interface Waits {
  reason: string;
  urgency: Urgency;
  /** When it began to wait; 0 where the host does not say. */
  at: number;
  /** Why it cannot be dismissed, when it cannot. */
  stays?: string;
  /** The question it is, when it is one. */
  asks?: string;
  /** The reply or the end it is, when it is one: what a dismissal takes away. */
  of?: Reply | News;
  /** The user has seen it, and it is not over. */
  seen?: boolean;
}

/** How much an end asks of the user, by the level it was noted with. */
const URGENCIES: Record<NoticeLevel, Urgency> = {
  error: "failed",
  warning: "warning",
  success: "finished",
  info: "info",
  quiet: "info",
};

/**
 * The one thing of the objective of `session` that waits for the user: an
 * objective is one notification. What it asked comes first, a plan above
 * all, before a reply they have not read, which may be an older one that
 * was held back while the plan was made. With no need of them, it is the
 * last that ended there, or was asked of it in vain, and that they have
 * not seen. Only then comes what they have seen and is not over: the reply,
 * which is their turn, before the last end. A reply they dismissed is none.
 */
function waitsOf(session: ObjectiveSession): Waits | undefined {
  const { notes } = session;
  const standing = standingOnce(session);
  const reply = standing?.hidden ? undefined : standing;
  /** When `id` began to need them; a reply that was read at once was never noted. */
  const waitsSince = (id: string): number => {
    const news = notes.news.findLast(({ request }) => request === id);
    return news ? notedAt(news) : reply?.id === id ? notedAt(reply) : 0;
  };
  // The needs and the reply are of one look: what runs may end between two.
  const need = needsWith(session, standing).find(
    ({ id }) => id !== standing?.id || reply !== undefined,
  );
  if (need)
    return {
      // A reply may be without words: a row says something of it all the same.
      reason: need.says || "replied",
      urgency: "needs",
      at: waitsSince(need.id),
      ...(reply?.id === need.id
        ? { of: reply }
        : {
            asks: `asks ${need.id}`,
            stays: "It waits for your answer: enter opens it",
          }),
    };
  const unread = unreadOf(notes);
  const ended = unread.findLast((item) => !item.seen);
  if (ended) return { ...endOf(ended), of: ended };
  if (reply)
    return {
      reason: reply.says ? `your turn: ${reply.says}` : "your turn",
      urgency: "needs",
      at: waitsSince(reply.id),
      of: reply,
      seen: true,
    };
  const seen = unread.at(-1);
  return seen && { ...endOf(seen), of: seen, seen: true };
}

/**
 * The reply of `session` that a row may say, from one look. For one that
 * was read, a lock that cannot be looked at means no row of it, and takes
 * nothing else down: not what the objective asks, not another's row, not
 * the hub as it starts. For an unread one that is as it ever was.
 */
function standingOnce(session: ObjectiveSession): Reply | undefined {
  if (session.reply?.read !== true) return standingReply(session);
  try {
    return standingReply(session);
  } catch {
    return undefined;
  }
}

/** What a row says of `ended`, something that ended in an objective. */
const endOf = (ended: News): Waits => ({
  reason: [ended.what, ended.says].filter(Boolean).join(" · "),
  urgency: URGENCIES[ended.level],
  at: notedAt(ended),
});

/**
 * Takes from what is unread of the objective of `session` what is true to
 * say no more: that its build ended once a later build of it began or
 * ended, and that its session ended once a later launch is up or ended. A
 * later build is one whose start the journal has after that very end,
 * whether it still runs or is over, as one that came and went while no hub
 * listened: by where the two are in the journal, never by their times,
 * which a clock that was set back puts out of order, and never by the
 * lock, which a build that ended holds for a moment longer. An end that
 * the journal has not is kept. The journal is read only while a build's
 * end is kept, when something is noted and when the list is asked for,
 * never for a frame.
 */
function outdate(session: ObjectiveSession): void {
  const unread = unreadOf(session.notes);
  if (unread.length === 0) return;
  const building = () => runningBuild(session.repo, session.key) !== undefined;
  let journaled: { type: string; at: string }[] | undefined;
  /** Whether a build began that is not the one whose end `item` is. */
  const builtAgain = (item: News): boolean => {
    // An end the journal does not name: only a build that runs says so.
    if (item.build === undefined) return building();
    try {
      journaled ??= journalEvents(session.repo, session.key);
    } catch {
      // Its records do not read: nothing says that it began again.
      journaled = [];
    }
    const end = journaled.findLastIndex(
      ({ type, at }) => type === "executor-stopped" && at === item.build,
    );
    return (
      end >= 0 &&
      journaled.slice(end + 1).some(({ type }) => type === "executor-started")
    );
  };
  const kept = unread.filter((item, at) => {
    // What was asked in vain is true for as long as nobody read it.
    if (item.unseen) return true;
    const ofSession = item.launch !== undefined;
    const later = unread
      .slice(at + 1)
      .some(
        (other) => !other.unseen && (other.launch !== undefined) === ofSession,
      );
    return (
      !later &&
      (item.launch === undefined
        ? !builtAgain(item)
        : !(session.up && session.generation > item.launch))
    );
  });
  unread.splice(0, unread.length, ...kept);
}

/** The causes of an end that leaves nothing to explain. */
const FINISHED: JournalPayload<"executor-stopped">["cause"][] = [
  "completed",
  "until",
  "unverified",
];
/** How the last build that `session` ran ended, unless that was looked at. */
function buildEnd(
  { repo, key, owned: { from, to }, notes }: ObjectiveSession,
  missed: boolean,
): { at: string; news?: News } | undefined {
  if (from === undefined) return undefined;
  try {
    const end = journalEvents(repo, key).findLast(
      ({ type, at }) =>
        type === "executor-stopped" &&
        at >= from &&
        at > notes.build &&
        (to === undefined || at <= to),
    );
    if (!end) return undefined;
    const { reason, cause, ended } =
      end.data as JournalPayload<"executor-stopped">;
    // Who cancelled it knows.
    if (cause === "cancelled") return { at: end.at };
    return {
      at: end.at,
      news: {
        what: "its build ended",
        says: [
          ended?.says,
          ended?.decided && `decided for you: ${ended.decided}`,
          // What finished needs no reason.
          ended && FINISHED.includes(cause) ? undefined : reason,
        ]
          .filter(Boolean)
          .join(" · "),
        level: ended?.level ?? "warning",
        at: since(timeOf(end.at), missed),
        build: end.at,
      },
    };
  } catch {
    // Its records do not read: the list says so.
    return undefined;
  }
}

export function named(session: ObjectiveSession): {
  title: string;
  slug: string;
  /** Set once it is archived. */
  archive?: object;
} {
  try {
    return loadObjective(session.repo, session.key);
  } catch {
    return { title: session.key, slug: session.key };
  }
}

/** `fd`, which Pi completes file names with: on the path, or where Pi puts it. */
function fd(): string | null {
  const own = path.join(getAgentDir(), "bin", "fd");
  return findOnPath("fd", process.env) ?? (fs.existsSync(own) ? own : null);
}
