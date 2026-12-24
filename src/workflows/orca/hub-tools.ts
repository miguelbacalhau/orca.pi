import * as fs from "node:fs";
import {
  type ExtensionAPI,
  type ExtensionContext,
  parseSessionEntries,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { errorMessage } from "../../core/notice/api.ts";
import { userAsked, userBehind } from "../../session/origin/api.ts";
import { buildOf } from "./loop.ts";
import { type Objective, phaseId } from "./objective.ts";
import { newObjective } from "./objective-checkout.ts";
import { HUB_MESSAGE } from "./objective-child.ts";
import { type ObjectiveSession, objectiveHost } from "./objective-host.ts";
import {
  type ObjectiveOwner,
  ownedElsewhere,
  runningBuild,
} from "./objective-owner.ts";
import { planFirst, planningRefusal } from "./objective-planning.ts";
import { findObjective } from "./objective-session.ts";
import {
  conversationFile,
  loadRecords,
  type ObjectiveRecords,
  objectiveDir,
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
import {
  HUB_TOOL_LABELS,
  type HubTool,
  toolPresentation,
  toolResult,
} from "./renderers.ts";
import { standingText } from "./status.ts";
import type { Repository } from "./store.ts";

/**
 * What the hub's model may do with the objectives: read them all, create one,
 * message a session, have it plan or build, and ask a build to stop after its
 * phase. Whatever is the user's alone has no tool here: approving,
 * answering, cancelling, publishing, archiving. The records are read as every
 * surface reads them, and written only while an objective is created; the rest
 * is asked of its session, which decides.
 */
export interface HubDeps {
  /** The leases this session holds. */
  owner: Pick<ObjectiveOwner, "during">;
  /** Tells the host of a new objective, for whenever its session starts. */
  created(repo: Repository, key: string): void;
  /** The session of an objective, launched when none runs. The user stays where they are. */
  run(repo: Repository, key: string): ObjectiveSession;
}

/** How long a message may take to be read before it counts as queued. */
const DELIVERY_MS = 1000;
/** How long a start may take before the tool leaves it to the session. */
const START_MS = 15_000;
/** The most of a session's last answer that is shown: its end, where it asks. */
const ANSWER = 3000;
/** The most of a digest. */
const DIGEST = 8000;
/** The most of one section. */
const SECTION = 30_000;

const NOT_ASKED =
  "Not done: only the user has this done, and this turn did not come from them. Do not try again now: say in a line what you would do, and wait. Once they tell you to, do it without asking again.";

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
  if (!found)
    throw new Error(`No objective ${ref}. hub_look without one lists them`);
  return found;
}

/**
 * What the session of objective `key` said last, from its saved conversation,
 * whether or not it runs, and the hub's last message when that came after.
 */
function lastWords(
  repo: Repository,
  key: string,
): { lastAnswer?: { at: string; text: string }; unanswered?: string } {
  let saved: ReturnType<typeof parseSessionEntries>;
  try {
    saved = parseSessionEntries(
      fs.readFileSync(conversationFile(repo, key), "utf8"),
    );
  } catch {
    // It has said nothing yet.
    return {};
  }
  let unanswered: string | undefined;
  for (const entry of saved.reverse()) {
    if (
      entry.type === "custom_message" &&
      entry.customType === HUB_MESSAGE &&
      unanswered === undefined
    )
      unanswered = line(
        (entry.details as { summary?: string } | undefined)?.summary ?? "",
        200,
      );
    if (entry.type !== "message" || entry.message.role !== "assistant")
      continue;
    const { content, errorMessage: failed } = entry.message;
    const said =
      content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim() || (failed ? `It failed: ${failed}` : "");
    if (said === "") continue;
    return {
      lastAnswer: {
        at: entry.timestamp,
        text: said.length > ANSWER ? `…${said.slice(-ANSWER)}` : said,
      },
      ...(unanswered === undefined ? {} : { unanswered }),
    };
  }
  return unanswered === undefined ? {} : { unanswered };
}

/**
 * Throws what is missing for a start, before a session is launched in vain:
 * whether it then plans or builds is the session's to decide.
 */
function assertStarts(
  records: ObjectiveRecords,
  until: string | undefined,
): void {
  // `reach` says it of an archived one.
  if (records.objective.archive) return;
  if (until !== undefined && !records.plan)
    throw new Error(
      "Not started: `until` names a phase of an approved plan, and there is none. Without it, its session plans the objective first",
    );
  const missing =
    until === undefined && planFirst(records)
      ? planningRefusal(records)
      : undefined;
  if (missing !== undefined)
    throw new Error(
      `Not started: it has no approved plan, and cannot be planned yet. ${missing}. That is discussed in its session: ${goIn(records.objective)}`,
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
   */
  const reach = async (
    { key, slug, worktree, archive }: Objective,
    signal: AbortSignal | undefined,
  ): Promise<ObjectiveSession> => {
    if (archive)
      throw new Error(
        `${key} is archived. Only the user restores it: /obj archive --undo ${slug}`,
      );
    let session = hostedSession(repo, key);
    if (!session) {
      const owned = ownedElsewhere(repo, key);
      if (owned !== undefined) throw new Error(owned);
      if (!fs.existsSync(worktree))
        throw new Error(
          `The worktree of ${key} is missing. The user adds it back with ${goIn({ slug })}`,
        );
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
  const standing = (key: string) =>
    line(standingText(objectiveStanding(repo, key)), 300);
  const build = (key: string) => {
    const token = buildOf(repo, key) && runningBuild(repo, key);
    return token ? { build: buildId(token) } : {};
  };

  /** A tool of the hub's: its rows wear the OBJECTIVE chip. */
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
    ...toolPresentation(HUB_TOOL_LABELS[rest.name]),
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
          `${line(title, 60)} · ${read}`,
        );
      }
      const session = hostedSession(repo, key);
      const does = standing(key);
      return toolResult(
        {
          objective: key,
          session: does,
          ...build(key),
          digest: cut(await liveDigest(pi, repo, key), DIGEST),
          ...lastWords(repo, key),
          ...(session?.queued.length
            ? { queued: session.queued.map((said) => line(said, 200)) }
            : {}),
          next: found.archive
            ? "Archived: read-only"
            : `The user goes in with ${goIn(found)}`,
        },
        `${line(title, 60)} · ${does}`,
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
      if (!userBehind()) throw new Error(NOT_ASKED);
      const made = await newObjective(
        { pi, created: deps.created },
        ctx,
        repo,
        idea,
        base,
      );
      const { key, title, branch } = made;
      let unwritten: string | undefined;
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
      }
      follow(key);
      // It is made, whatever comes now: only its session may not run yet.
      let unstarted = signal?.aborted ? "the call was cancelled" : undefined;
      try {
        if (unstarted === undefined) deps.run(repo, key);
      } catch (error) {
        unstarted = why(error);
      }
      return toolResult(
        {
          objective: key,
          branch,
          session:
            unstarted === undefined
              ? "starting, with the research"
              : `not started: ${unstarted}`,
          ...(unwritten === undefined ? {} : { unwritten }),
          next: `Tell the user to go in with ${goIn(made)} for its discussion`,
        },
        `${line(spec.title ?? title, 60)} · ${goIn(made)} goes in`,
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
    execute: async ({ objective: ref, message }, _ctx, signal) => {
      const found = find(repo, ref);
      const { key, title } = found;
      const session = await reach(found, signal);
      const sent = session.fromHub(message);
      const read = await within(sent, DELIVERY_MS, signal);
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
        `${read ? "Delivered to" : "Queued for"} ${line(title, 60)}`,
      );
    },
  });

  const start = tool({
    name: "hub_start",
    description:
      "Start or build an objective as soon as the user asks for that, without confirming: its session starts or resumes the build of the approved plan or, without one that still builds, plans the objective first and posts the plan in its chat, or posts one that waits there again: only the user's own answer there approves it. Never for a request that is only to plan, or to change a plan: pass that on with hub_send. Refused in a turn that did not come from the user. Optional `until` stops the build after that phase.",
    parameters: Type.Object(
      { objective, until: Type.Optional(phaseId) },
      strict,
    ),
    execute: async ({ objective: ref, until }, _ctx, signal) => {
      if (!userBehind()) throw new Error(NOT_ASKED);
      const when = userAsked();
      const found = find(repo, ref);
      const { key, title } = found;
      assertStarts(loadRecords(repo, key), until);
      const session = await reach(found, signal);
      // The launch took its time, and a call may outlive the run that made it.
      if (!userBehind()) throw new Error(NOT_ASKED);
      const plans = Promise.withResolvers<{ because?: string }>();
      const asked = session
        .start(when, until, (because) => plans.resolve({ because }))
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
        START_MS,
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
          `Start of ${line(title, 60)} asked for`,
        );
      }
      if (!begun.value || !("build" in begun.value)) {
        // What it refuses, it refuses at once.
        if (!(await within(asked, DELIVERY_MS, signal))) leave();
        const because = begun.value?.because;
        return toolResult(
          {
            objective: key,
            status: "planning, nothing is built yet",
            ...(because === undefined ? {} : { because: line(because, 300) }),
            session: standing(key),
            next: `The plan is posted in its session's chat and waits there for the user's answer, which you cannot give: they go in with ${goIn(found)}. Do not ask for it again`,
          },
          `Planning ${line(title, 60)} · to answer its plan: ${goIn(found)}`,
        );
      }
      const { phases, build } = begun.value;
      return toolResult(
        {
          objective: key,
          status: "started",
          phases: phases.length ? phases : "final acceptance",
          build: buildId(build),
          next: `The user is told when it ends or needs them. hub_stop with this build ends it after its current phase`,
        },
        `Build started · ${line(title, 60)} · ${phases.join(", ") || "final acceptance"}`,
      );
    },
  });

  const stop = tool({
    name: "hub_stop",
    description:
      "Ask a running build to stop once its current phase is done. `build` is the one that is meant, as hub_start or hub_look returned it: no later one is stopped. Cancelling at once is the user's.",
    parameters: Type.Object({ objective, build: text }, strict),
    execute: async ({ objective: ref, build: meant }) => {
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
          `Nothing stopped · that build of ${line(title, 60)} is over`,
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
      try {
        ({ after } = await session.stopBuild(token));
      } catch (error) {
        if (runningBuild(repo, key) !== token) return over();
        throw error;
      }
      return toolResult(
        {
          objective: key,
          status: "stopping",
          after: after ?? "what it does now",
          next: `To cancel it at once the user goes in with ${goIn(found)} and runs /obj stop`,
        },
        `${line(title, 60)} stops after ${after ?? "what it does now"}`,
      );
    },
  });

  return [look, create, send, start, stop];
}
