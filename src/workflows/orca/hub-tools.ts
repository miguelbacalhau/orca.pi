import * as fs from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { wordsCapped } from "../../core/layout/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  userBehind,
  userMessage,
  userOrder,
} from "../../session/origin/api.ts";
import { worktreeTool } from "../../session/worktrees/api.ts";
import type { ObjActions } from "./commands.ts";
import { limitSays, movedSays, upTo } from "./documents.ts";
import { type LastWords, lastWords } from "./last-words.ts";
import { buildOf } from "./loop.ts";
import { objectiveLines } from "./notice.ts";
import {
  type AdHocPhase,
  adHocSchema,
  type Objective,
  phaseId,
  spikeId,
} from "./objective.ts";
import { namedArchive } from "./objective-archive.ts";
import { newObjective } from "./objective-checkout.ts";
import type { Halt, Halted } from "./objective-child.ts";
import { type ObjectiveSession, objectiveHost } from "./objective-host.ts";
import {
  type ObjectiveOwner,
  ownedElsewhere,
  runningBuild,
} from "./objective-owner.ts";
import { planFirst, planningRefusal } from "./objective-planning.ts";
import { findObjective } from "./objective-session.ts";
import {
  approvedAhead,
  loadRecords,
  type ObjectiveRecords,
  type Order,
  objectiveDir,
  orderVoided,
} from "./objective-store.ts";
import {
  decide,
  readSection,
  type Section,
  sections,
  writeObjective,
} from "./objective-tools.ts";
import {
  hostedSession,
  liveDigest,
  objectiveListing,
  objectiveStanding,
} from "./objective-view.ts";
import { newsOf } from "./objective-visits.ts";
import { advice, refusal, refusals } from "./refusals.ts";
import {
  HUB_TOOL_LABELS,
  type HubTool,
  hubPresentation,
  toolResult,
} from "./renderers.ts";
import { standingText } from "./status.ts";
import type { Repository } from "./store.ts";

/**
 * What the hub's model may do with the objectives: read them all, create one,
 * message a session, have it plan or build, and, when the user asks for it,
 * stop what runs there, close its session, and archive or restore one. What
 * the user does by answering in an objective's chat has no tool here: judging a
 * spike, a question. The records are read as every surface reads them, and
 * written only while an objective is created, archived or restored, or one
 * without a session has something stopped; the rest is asked of its session,
 * which decides.
 */
export interface HubDeps {
  /** The leases this session holds. */
  owner: Pick<ObjectiveOwner, "during">;
  /** Tells the host of a new objective, for whenever its session starts. */
  created(repo: Repository, key: string): void;
  /** The session of an objective, launched when none runs. The user stays where they are. */
  run(repo: Repository, key: string): ObjectiveSession;
  /** What `/obj archive`, its `--undo`, `/obj close` and `/obj open` do, with what they say in the chat. */
  actions: Pick<ObjActions, "archive" | "restore" | "close" | "addWorktree">;
  /** What the user's message that the model acts on orders an objective by: which one it is, and where that one's journal was as they sent it. */
  theirs(repo: Repository, key: string): Pick<Order, "message" | "at">;
  /** Stops for the user what of an objective without a session is no running build. */
  halt(repo: Repository, key: string, what: Halt): Promise<Halted>;
}

/**
 * How long a tool waits before it answers with what is known so far. A test
 * lengthens one where it asserts what comes in time, since a busy machine
 * takes several times as long over the same work.
 */
export const patience = {
  /** How long a message may take to be read before it counts as queued. */
  delivery: 1000,
  /** How long a start may take before the tool leaves it to the session. */
  start: 15_000,
};
/** The most of a digest. */
const DIGEST = 8000;
/** The most of one section. */
const SECTION = 30_000;

const text = Type.String({ minLength: 1 });
const objective = Type.String({
  minLength: 1,
  description: "Its key, or its slug",
});
const strict = { additionalProperties: false };

/** `said` in one line of at most `length`, for the model as for a row. */
export const line = (said: string, length: number) => {
  const flat = said.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
};
/** A title as a row has it. */
const titled = (title: string, length = 60) =>
  wordsCapped(title.replace(/\s+/g, " ").trim(), length);
const cut = (said: string, length: number) =>
  said.length > length ? `${said.slice(0, length)}…` : said;
/** Why something failed, in a session's words or git's, which may be long. */
const why = (error: unknown) => line(errorMessage(error), 500);
/** A build by the start of its lock's token, which no other has. */
const buildId = (token: string) => token.slice(0, 8);
const goIn = ({ slug }: Pick<Objective, "slug">) => `/obj open ${slug}`;

/**
 * What `work` came to within `ms`; undefined when it goes on, as it also does
 * once the call is cancelled. It rejects as `work` does.
 */
async function within<T>(
  work: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<{ value: T } | undefined> {
  const cut = Promise.withResolvers<undefined>();
  const stop = () => cut.resolve(undefined);
  const timer = setTimeout(stop, ms);
  signal?.addEventListener("abort", stop);
  try {
    return await Promise.race([work.then((value) => ({ value })), cut.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** Rejects as soon as `signal` aborts, however long `work` takes. */
async function unless<T>(
  signal: AbortSignal | undefined,
  work: Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return work;
  const cut = Promise.withResolvers<never>();
  const abort = () => cut.reject(signal.reason);
  signal.addEventListener("abort", abort);
  try {
    return await Promise.race([work, cut.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function find(repo: Repository, ref: string): Objective {
  const found = findObjective(repo, ref);
  if (!found) throw new Error(`No objective ${ref}${advice.whichObjectives}`);
  return found;
}

/** What its session said last, and in a line what of the hub's came after. */
function saidLast(key: string): LastWords {
  const { unanswered, ...words } = lastWords(key);
  return {
    ...words,
    ...(unanswered === undefined ? {} : { unanswered: line(unanswered, 200) }),
  };
}

/**
 * Throws what is missing for a start, before a session is launched in vain:
 * whether it then plans or builds is the session's to decide.
 */
function assertStarts(
  records: ObjectiveRecords,
  {
    until,
    build = false,
    endSpikes = false,
    plan = false,
    feedback,
    phase,
  }: {
    until?: string;
    build?: boolean;
    endSpikes?: boolean;
    plan?: boolean;
    feedback?: string;
    phase?: AdHocPhase;
  },
): void {
  // `reach` says it of an archived one.
  if (records.objective.archive) return;
  if (phase && (plan || build || endSpikes))
    throw new Error(
      "Not started: `phase` builds that one phase and approves no plan. Pass it without `build`, `plan`, `feedback` and `endSpikes`",
    );
  if (plan && until !== undefined && !build)
    throw new Error(
      "Not planned: `until` says where a build stops, and `plan` alone builds nothing. Pass it with `build` as well, when the user said to build the new plan",
    );
  // Its session says what keeps one phase, and records what they want changed
  // in a plan before anything can refuse it.
  if (phase || feedback !== undefined) return;
  if (until !== undefined && !build && !records.plan)
    throw new Error(
      "Not started: `until` names a phase of an approved plan, and there is none. Without it, its session plans the objective first. When the user said to build that plan once it is ready, call this again with `build` as well",
    );
  // One that waits is approved as it is.
  const plans =
    plan || (planFirst(records) && !(build && records.proposal !== undefined));
  const missing =
    plans && (build || until === undefined)
      ? planningRefusal(endSpikes ? { ...records, spikes: [] } : records)
      : undefined;
  if (missing !== undefined)
    throw new Error(
      `Not started: ${plan ? "" : "it has no approved plan, and "}${plan ? "it cannot" : "cannot"} be planned yet. ${missing}. That is discussed in its session: ${goIn(records.objective)}`,
    );
}

export function hubTools(
  pi: ExtensionAPI,
  repo: Repository,
  deps: HubDeps,
  // biome-ignore lint/suspicious/noExplicitAny: as Pi's own list of tools of any parameters.
): ToolDefinition<any>[] {
  /** The hub's model hears from now on what comes of objective `key`. */
  const follow = (key: string) => {
    const host = objectiveHost();
    const notes = host.notes(repo, key);
    const session = host.get(repo, key);
    // What was before is no news.
    if (session) newsOf(session);
    notes.heard ??= notes.news.length;
  };
  /**
   * Its session, up; launched when none runs. A refusal names the objective by
   * its key: a title is a session's words, which reach the model as data only.
   * A worktree that is missing is added back on the user's word.
   */
  const reach = async (
    ctx: ExtensionContext,
    found: Objective,
    signal: AbortSignal | undefined,
  ): Promise<ObjectiveSession> => {
    const { key, worktree, archive } = found;
    if (archive)
      throw new Error(`${key} is archived${advice.restore} with \`undo\``);
    let session = hostedSession(repo, key);
    if (!session) {
      const owned = ownedElsewhere(repo, key);
      if (owned !== undefined) throw new Error(owned);
      if (!fs.existsSync(worktree)) {
        if (!userBehind())
          throw new Error(
            `The worktree of ${key} is missing. It is added back once the user asks for something there: say so, and wait`,
          );
        await deps.actions.addWorktree(ctx, repo, found);
      }
      follow(key);
      session = deps.run(repo, key);
    }
    follow(key);
    try {
      await unless(signal, session.reached);
    } catch (error) {
      signal?.throwIfAborted();
      // This says it: it is no news to the model.
      for (const news of newsOf(session))
        if (news.launch === session.generation) news.heard = true;
      throw new Error(
        `Nothing was sent: the session of ${key} did not start: ${why(error)}`,
      );
    }
    return session;
  };
  /** `session`, which is to carry an order of the user's: one that would drop a part of it is refused. */
  const ordered = (session: ObjectiveSession): ObjectiveSession => {
    if (!session.takesOrders) throw refusal(refusals.olderHost);
    return session;
  };
  const standing = (key: string) =>
    line(standingText(objectiveStanding(repo, key)), 300);
  const build = (key: string) => {
    const token = buildOf(repo, key) && runningBuild(repo, key);
    return token ? { build: buildId(token) } : {};
  };

  /** A tool of the hub's: its rows are the objective's. */
  const tool = <P extends TSchema>({
    execute,
    ...rest
  }: Omit<
    ToolDefinition<P>,
    "name" | "label" | "renderCall" | "renderResult" | "execute"
  > & {
    name: HubTool;
    execute(
      params: Parameters<ToolDefinition<P>["execute"]>[1],
      ctx: ExtensionContext,
      signal: AbortSignal | undefined,
    ): Promise<ReturnType<typeof toolResult>>;
  }): ToolDefinition<P> => ({
    ...rest,
    label: HUB_TOOL_LABELS[rest.name],
    ...hubPresentation(rest.name),
    // One reply may create, message and build: in that order.
    executionMode: "sequential",
    execute: async (_id, params, signal, _update, ctx) => {
      signal?.throwIfAborted();
      return execute(params, ctx, signal);
    },
  });

  const look = tool({
    name: "hub_look",
    description:
      "Read the objectives of this repository; starts nothing. Without `objective`: all of them, each with its key, state and what its session does. With one: its digest, what its session answered last and what it waits for, or the section `read` names.",
    parameters: Type.Object(
      {
        objective: Type.Optional(objective),
        read: Type.Optional(
          Type.Union(sections.map((section) => Type.Literal(section))),
        ),
      },
      strict,
    ),
    execute: async ({ objective: ref, read: named }) => {
      const read = named as Section | undefined;
      if (ref === undefined) {
        const { objectives, archived, unreadable } = await objectiveListing(
          pi,
          repo,
        );
        return toolResult(
          {
            objectives: objectives.map((o) => ({
              objective: o.key,
              title: line(o.title, 120),
              state: o.state,
              ...(o.progress === undefined ? {} : { phases: o.progress }),
              session: line(standingText(o.standing), 300),
              ...build(o.key),
            })),
            archived,
            ...(unreadable ? { unreadable } : {}),
          },
          `${objectives.length} objective${objectives.length === 1 ? "" : "s"}`,
        );
      }
      const found = find(repo, ref);
      const { key, title } = found;
      if (read !== undefined && read !== "digest") {
        const whole = JSON.stringify(readSection(repo, key, read)) ?? "null";
        return toolResult(
          {
            objective: key,
            ...(whole.length > SECTION
              ? {
                  [read]: whole.slice(0, SECTION),
                  cut: `The rest is in ${objectiveDir(repo, key)}`,
                }
              : { [read]: JSON.parse(whole) }),
          },
          `${titled(title)} · ${read}`,
        );
      }
      const session = hostedSession(repo, key);
      const does = standing(key);
      const ahead = approvedAhead(repo, key);
      return toolResult(
        {
          objective: key,
          session: does,
          ...build(key),
          ...(ahead
            ? {
                approvedAhead: {
                  words: line(ahead.words, 300),
                  ...(ahead.limits.length
                    ? { until: limitSays(ahead.limits) }
                    : {}),
                  next: "They gave this approval before there is a plan: the next one is built without another word of theirs. Tell them so",
                },
              }
            : {}),
          digest: cut(await liveDigest(pi, repo, key, false, true), DIGEST),
          ...saidLast(key),
          ...(session?.queued.length
            ? { queued: session.queued.map((said) => line(said, 200)) }
            : {}),
          next: found.archive
            ? "Archived: read-only"
            : `The user goes in with ${goIn(found)}`,
        },
        `${titled(title)} · ${does}`,
      );
    },
  });

  const create = tool({
    name: "hub_new",
    description:
      "Create an objective when the user asks for one: its branch, worktree and records, and its session, which starts with the research. Give everything the discussion settled, so that nothing has to be said again there. The user stays here.",
    parameters: Type.Object(
      {
        idea: Type.String({
          minLength: 1,
          description:
            "What the user asked for, as they put it. Its first words name the branch",
        }),
        base: Type.Optional(
          Type.String({
            minLength: 1,
            description: "The ref to start from, only when the user named one",
          }),
        ),
        title: Type.Optional(text),
        outcome: Type.Optional(text),
        requirements: Type.Optional(Type.Array(text)),
        nonGoals: Type.Optional(Type.Array(text)),
        constraints: Type.Optional(Type.Array(text)),
        design: Type.Optional(
          Type.Array(Type.Object({ title: text, text }, strict)),
        ),
        decisions: Type.Optional(
          Type.Array(
            Type.Object(
              {
                question: text,
                decision: Type.Optional(text),
                why: Type.Optional(text),
              },
              strict,
            ),
            { description: "Without `decision` the question is still open" },
          ),
        ),
      },
      strict,
    ),
    execute: async ({ idea, base, decisions = [], ...spec }, ctx, signal) => {
      if (!userBehind()) throw refusal(refusals.hubNotAsked);
      const made = await newObjective(
        { pi, created: deps.created },
        ctx,
        repo,
        idea,
        base,
      );
      const { key, title, branch } = made;
      let unwritten: string | undefined;
      /** What is still in its way, for the user. */
      const open: string[] = [];
      try {
        // Before its session owns it: from then on that one writes.
        await deps.owner.during(repo, key, "hub_new", async () => {
          const { requirements, constraints, ...rest } = spec;
          const entries = (list: string[]) => list.map((text) => ({ text }));
          const write = {
            ...rest,
            ...(requirements ? { requirements: entries(requirements) } : {}),
            ...(constraints ? { constraints: entries(constraints) } : {}),
          };
          if (Object.keys(write).length) writeObjective(repo, key, write);
          for (const { decision, ...asked } of decisions)
            decide(repo, key, {
              ...asked,
              source: "hub discussion",
              state: decision === undefined ? "open" : "decided",
              ...(decision === undefined ? {} : { decision }),
            });
        });
      } catch (error) {
        unwritten = `Not all of what was settled was written (${why(error)}): see hub_look, and send the rest with hub_send`;
        open.push(
          `not all of what was settled is in its spec: ${why(error)}. Say the rest in its session: ${goIn(made)}`,
        );
      }
      follow(key);
      // It is made, whatever comes now: only its session may not run yet.
      let unstarted = signal?.aborted ? "the call was cancelled" : undefined;
      try {
        if (unstarted === undefined) deps.run(repo, key);
      } catch (error) {
        unstarted = why(error);
      }
      if (unstarted !== undefined)
        open.push(
          `its session did not start: ${unstarted}. To start it: ${goIn(made)}`,
        );
      return toolResult(
        {
          objective: key,
          branch,
          session:
            unstarted === undefined
              ? "starting, with the research"
              : `not started: ${unstarted}`,
          ...(unwritten === undefined ? {} : { unwritten }),
          next: "The chat says that it was created, and the user knows how to open it: say neither again. What is not started or not written they have to hear of",
        },
        objectiveLines.created(
          {
            ...made,
            title: titled(findObjective(repo, key)?.title ?? title, 200),
          },
          open,
        ),
        { look: open.length > 0 },
      );
    },
  });

  const send = tool({
    name: "hub_send",
    description:
      "Send a message to the session of an objective, which starts when it does not run. It arrives as yours, never as the user's: it approves nothing, answers no question and starts no build. Returns once it was read, or queued behind what the session does; the answer comes there.",
    parameters: Type.Object(
      { objective, message: Type.String({ minLength: 1, maxLength: 20_000 }) },
      strict,
    ),
    execute: async ({ objective: ref, message }, ctx, signal) => {
      const found = find(repo, ref);
      const { key, title } = found;
      const session = await reach(ctx, found, signal);
      const sent = session.fromHub(message);
      const read = await within(sent, patience.delivery, signal);
      if (!read)
        sent.catch((error) =>
          session.lose(
            `the hub's message "${line(message, 80)}" was not delivered`,
            errorMessage(error),
          ),
        );
      return toolResult(
        {
          objective: key,
          status: read ? "delivered" : "queued",
          session: standing(key),
          next: read
            ? "Do not wait for the answer: hub_look shows it later"
            : `It reads the message once it is done with what it does. When it waits for the user, they go in with ${goIn(found)}`,
        },
        `${read ? "Delivered to" : "Queued for"} ${titled(title)}`,
      );
    },
  });

  const start = tool({
    name: "hub_start",
    description:
      'Start or build an objective as soon as the user asks for that, without confirming: its session starts or resumes the build of the approved plan or, without one that still builds, plans the objective first and posts the plan in its chat, or posts one that waits there again, for the user to approve there. `build: true` is their approval: of the plan that waits, or in advance of the one that is made now, which is then built as soon as it is ready. Pass it only when their message clearly orders that build ("plan it and build it", "build the plan of X"), never for a yes to something else, a question or a yes with a condition. `plan: true` is for a request that is only to plan, or to plan again: it builds nothing that is installed, and the new plan waits there for their approval, unless they said to build that one too (`build`). `feedback`, in their words, is what they want changed in the plan there is, also in one that is being made: a new one is planned with it. An approval in advance they gave before still stands for the new plan, as hub_look shows: when they say not to build, take it back first (hub_stop with `approval: true`). `phase` is for a small change of its own that they ask for beside the plan, as `/obj start <instructions>` is: write it from their words (title, goal, 1 to 3 acceptance commands, and in `design` the design points it realizes, [] for none); it builds that one phase and approves no plan. Refused in a turn that did not come from the user. Optional `until` stops the build after that phase. While its build runs, it moves where that one stops, nearer or further, to the phase they name now; without `until` that build goes on to the end of the plan. `endSpikes: true`, only when they said to go ahead without judging them, ends the spikes that are theirs to judge first, and keeps their code and findings for the planner.',
    parameters: Type.Object(
      {
        objective,
        until: Type.Optional(phaseId),
        build: Type.Optional(Type.Literal(true)),
        plan: Type.Optional(Type.Literal(true)),
        feedback: Type.Optional(
          Type.String({ minLength: 1, maxLength: 20_000 }),
        ),
        endSpikes: Type.Optional(Type.Literal(true)),
        phase: Type.Optional(adHocSchema),
      },
      strict,
    ),
    execute: async (
      { objective: ref, until, build, plan, feedback, endSpikes, phase },
      ctx,
      signal,
    ) => {
      if (!userBehind()) throw refusal(refusals.hubNotAsked);
      const words = build && userOrder();
      if (build && !words) throw refusal(refusals.discussed);
      const found = find(repo, ref);
      const { key, title } = found;
      const order = deps.theirs(repo, key);
      const only = plan || feedback !== undefined;
      assertStarts(loadRecords(repo, key), {
        until,
        build,
        endSpikes,
        plan: only,
        feedback,
        phase,
      });
      const session = ordered(await reach(ctx, found, signal));
      // The launch took its time, and a call may outlive the run that made it.
      if (!userBehind()) throw refusal(refusals.hubNotAsked);
      const plans = Promise.withResolvers<{ because?: string }>();
      const asked = session
        .start(
          {
            ...order,
            ...(until === undefined ? {} : { until }),
            ...(words ? { words } : {}),
            ...(endSpikes ? { endSpikes } : {}),
            ...(only
              ? { plan: feedback === undefined ? {} : { feedback } }
              : {}),
            ...(phase ? { phase } : {}),
          },
          (because) => plans.resolve({ because }),
        )
        .catch((error) => {
          throw new Error(why(error));
        });
      /** What fails after this has returned is told as news, as the end of its session is. */
      const leave = () =>
        void asked.catch((error) => {
          if (!session.over)
            session.lose("it was not started", errorMessage(error));
        });
      const begun = await within(
        Promise.race([plans.promise, asked]),
        patience.start,
        signal,
      );
      if (!begun) {
        leave();
        return toolResult(
          {
            objective: key,
            status: "asked for, not running yet",
            session: standing(key),
            next: "Its session starts it once the worktree is set up, or says why not. Do not ask for it again",
          },
          `Start of ${titled(title)} asked for`,
        );
      }
      let came = begun.value;
      if (!came || !("build" in came)) {
        // What it refuses, it refuses at once.
        const soon = await within(asked, patience.delivery, signal);
        if (!soon) leave();
        else if (soon.value) came = soon.value;
      }
      if (!came || !("build" in came)) {
        const because = came?.because;
        // What this one approved is recorded by now. Also one they gave before
        // it: a new plan leaves that standing.
        const ahead = approvedAhead(repo, key);
        // Its plan is made and approved by it, and the answer is on its way.
        if (!ahead && words && orderVoided(repo, key, order) === "answered")
          return toolResult(
            {
              objective: key,
              status: "approved, the build is about to start",
              session: standing(key),
              next: "Their approval of the plan was used just now: its session starts the build, or says why not. hub_look shows it. Do not ask for it again",
            },
            `Plan approved · the build of ${titled(title)} is about to start`,
          );
        return toolResult(
          {
            objective: key,
            status: "planning, nothing is built yet",
            ...(because === undefined ? {} : { because: line(because, 300) }),
            session: standing(key),
            next: ahead
              ? `The plan is posted in its session's chat once it is ready, and installed and built at once${upTo(ahead.limits)}, on the approval they gave in advance: ${JSON.stringify(line(ahead.words, 200))}. Say so in a line; hub_stop with \`approval: true\` takes it back when they do not want that. Do not ask for it again`
              : `The plan is posted in its session's chat and waits there for the user's approval: they go in with ${goIn(found)} and say so there, or tell you to build it, and you call this with \`build\`. Do not ask for it again`,
          },
          // Its plan calls for the user by itself, as a notification.
          ahead
            ? `Planning ${titled(title)}\nIts plan is built as soon as it is ready`
            : `Planning ${titled(title)}\nTo approve its plan: ${goIn(found)}`,
        );
      }
      const { phases, build: token, approved, moved } = came;
      if (moved)
        return toolResult(
          {
            objective: key,
            status: "runs already, and goes on up to there now",
            until: moved.until ?? "the end of the plan",
            phases,
            build: buildId(token),
          },
          `${titled(title)} · ${movedSays(moved.until)}`,
        );
      return toolResult(
        {
          objective: key,
          status: "started",
          phases: phases.length ? phases : "final acceptance",
          build: buildId(token),
          ...(approved === undefined ? {} : { approved: `plan ${approved}` }),
          next: `${approved === undefined ? "" : `Plan ${approved} was not on their screen here: say in a line that it is the one that is built. `}The user is told when it ends or needs them. hub_stop with this build ends it`,
        },
        `${approved === undefined ? "" : `Plan ${approved} approved · `}Build started · ${titled(title)} · ${phases.join(", ") || "final acceptance"}`,
      );
    },
  });

  const stop = tool({
    name: "hub_stop",
    description:
      "Stop something of an objective. With `build`, the running build that is meant, as hub_start or hub_look returned it (no later one is stopped): once its current phase is done, once phase `after` is, or with `mode: now` at its next checkpoint, which only the user may ask for. The rest is without `build`, at once, and only when the user asks for it: alone, a build that is only starting, else the planning (an approval in advance goes with it), else the investigations; with `approval: true` it takes back their approval in advance and stops nothing, as when they want to see the plan first after all; with `spike` it ends that spike without a judgement.",
    parameters: Type.Object(
      {
        objective,
        build: Type.Optional(text),
        approval: Type.Optional(Type.Literal(true)),
        spike: Type.Optional(spikeId),
        after: Type.Optional(phaseId),
        mode: Type.Optional(
          Type.Union([Type.Literal("now"), Type.Literal("after")]),
        ),
      },
      strict,
    ),
    execute: async (
      { objective: ref, build: meant, approval, spike, after: named, mode },
      _ctx,
      signal,
    ) => {
      if (
        [meant, approval, spike].filter((one) => one !== undefined).length > 1
      )
        throw new Error(
          "Nothing stopped: pass one of `build`, `approval` and `spike`",
        );
      if (meant === undefined) {
        if (!userBehind()) throw refusal(refusals.hubNotAsked);
        const found = find(repo, ref);
        const { key, title } = found;
        const running = build(key).build;
        if (
          running !== undefined &&
          approval === undefined &&
          spike === undefined
        )
          throw new Error(
            `Nothing stopped: build ${running} runs. Pass it as \`build\`, with \`after\` or \`mode: now\` as the user said`,
          );
        if (mode !== undefined || named !== undefined)
          throw new Error(
            "Nothing stopped: `mode` and `after` are for a build that runs",
          );
        const what = {
          message: userMessage(),
          ...(approval ? { approval } : {}),
          ...(spike === undefined ? {} : { spike }),
        };
        const session = hostedSession(repo, key);
        const { stopped, ...halted } = await unless(
          signal,
          (session && ordered(session).halt(what)) ??
            deps.owner.during(repo, key, "hub_stop", () =>
              deps.halt(repo, key, what),
            ),
        );
        return toolResult(
          {
            objective: key,
            status: stopped ? "stopped" : "nothing stopped",
            what: halted.what,
          },
          `${titled(title)} · ${halted.row}`,
        );
      }
      const now = mode === "now";
      if (now && named !== undefined)
        throw new Error(
          "`after` names the phase it stops after: pass it without `mode: now`",
        );
      if (now && !userBehind()) throw refusal(refusals.stopNowNotAsked);
      const found = find(repo, ref);
      const { key, title } = found;
      const over = () => {
        const other = build(key).build;
        return toolResult(
          {
            objective: key,
            status: "nothing stopped",
            reason: `Build ${meant} is over${other === undefined ? "" : `; build ${other} runs now, which this did not mean`}`,
          },
          `Nothing stopped · that build of ${titled(title)} is over`,
        );
      };
      const token = runningBuild(repo, key);
      if (token === undefined || buildId(token) !== meant) return over();
      const session = hostedSession(repo, key);
      if (!session)
        throw new Error(
          ownedElsewhere(repo, key) ?? "No session of this Pi runs that build",
        );
      follow(key);
      let after: string | undefined;
      let failed: string | undefined;
      try {
        // A session that does not answer holds no turn that was cut off.
        ({ after, failed } = await unless(
          signal,
          ordered(session).stopBuild(token, {
            ...(now ? { now } : {}),
            ...(userBehind() ? { message: userMessage() } : {}),
            ...(named === undefined ? {} : { after: named }),
          }),
        ));
      } catch (error) {
        if (runningBuild(repo, key) !== token) return over();
        throw error;
      }
      return toolResult(
        {
          objective: key,
          status: "stopping",
          ...(failed ? { failed } : {}),
          ...(now
            ? { mode }
            : {
                after: after ?? "what it does now",
                next: "To end it at once, when the user says so, call this with `mode: now`",
              }),
        },
        now
          ? `${titled(title)} stops at its next checkpoint`
          : `${titled(title)} stops after ${after ?? "what it does now"}`,
      );
    },
  });

  const archive = tool({
    name: "hub_archive",
    description:
      "Archive an objective when the user asks for that, without confirming, as `/obj archive` does: it ends the objective's session and removes its worktree and branch. One that has not landed is set aside, its commits kept and its uncommitted changes committed first. Refused in a turn that did not come from the user, and while it is built or planned or a spike of it waits for their judgement: stop or end any of that first only when the user says so. With `undo` it restores an archived one instead, its branch as it was; its worktree is added back by the next hub_send or hub_start the user asks for, or as they go in.",
    parameters: Type.Object(
      { objective, undo: Type.Optional(Type.Boolean()) },
      strict,
    ),
    execute: async ({ objective: ref, undo = false }, ctx, signal) => {
      if (!userBehind()) throw refusal(refusals.hubNotAsked);
      let found: Objective | undefined;
      let says: string;
      if (undo) {
        found = namedArchive(repo, ref);
        if (!found) throw new Error(`No archived objective ${ref}`);
        says = await deps.actions.restore(repo, found);
      } else {
        found = find(repo, ref);
        says = await deps.actions.archive(ctx, repo, found.key, signal);
      }
      const status = undo ? "restored" : "archived";
      const result = toolResult(
        {
          objective: found.key,
          status,
          says,
          next: "The user has read this in the chat: do not repeat it",
        },
        `${titled(found.title)} ${status}`,
      );
      // The notice says it.
      return { ...result, details: { ...result.details, told: true } };
    },
  });

  const close = tool({
    name: "hub_close",
    description:
      "Close the background session of an objective when the user asks for that, without confirming, as `/obj close` does: its conversation and records stay, and the next message starts it again. While something runs there nothing is closed, and it says what does: `stop: true` ends that too, only when the user said so. Refused in a turn that did not come from the user.",
    parameters: Type.Object(
      { objective, stop: Type.Optional(Type.Boolean()) },
      strict,
    ),
    execute: async ({ objective: ref, stop = false }, ctx) => {
      if (!userBehind()) throw refusal(refusals.hubNotAsked);
      const found = find(repo, ref);
      const { closed, says, runs } = await deps.actions.close(
        ctx,
        repo,
        found,
        stop,
      );
      return toolResult(
        {
          objective: found.key,
          status: closed ? "closed" : "not closed",
          ...(runs
            ? {
                runs: line(runs, 500),
                next: "Say what runs there. Once the user says to stop that too, call this again with `stop: true`",
              }
            : closed
              ? {}
              : { reason: line(says, 500) }),
        },
        says,
        { look: runs !== undefined && !closed },
      );
    },
  });

  // A worktree is the repository's, so its tool is the hub's alone.
  return [look, create, send, start, stop, close, archive, worktreeTool(pi)];
}
