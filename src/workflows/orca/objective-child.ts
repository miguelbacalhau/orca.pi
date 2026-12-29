import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../../core/notice/api.ts";
import type { AdHocPhase } from "./objective.ts";
import type { ChatQuestion } from "./objective-questions.ts";

/**
 * What a hub and the objective sessions it hosts say to each other beside
 * Pi's own protocol: how a session knows that it is one, how it tells its hub
 * where its start stands, and how a message of the hub's reaches it as such.
 * The hub's end is `objective-host.ts`; `index.ts` wires the session's.
 */

/**
 * The flag that makes a session an objective's: its value is the objective's
 * key. It is an argument of the process, so it holds for whatever Pi does in
 * it, and nothing the session starts inherits it, as it would a variable.
 */
export const OBJECTIVE_FLAG = "orca-objective";

/** The objective this session is hosted for; undefined in any other session. */
export function hostedObjective(
  pi: Pick<ExtensionAPI, "getFlag">,
): string | undefined {
  const key = pi.getFlag(OBJECTIVE_FLAG);
  return typeof key === "string" && key !== "" ? key : undefined;
}

/**
 * The flag of a session whose objective was just created: it starts the first
 * turn itself, the research. Nobody asked for a build, so the turn is no
 * message of the user's.
 */
export const BEGIN_FLAG = "orca-objective-begin";

/** Whether this session is to start its objective, and has not yet. */
export function beginsObjective(
  pi: Pick<ExtensionAPI, "getFlag">,
  ctx: ExtensionContext,
): boolean {
  return (
    hostedObjective(pi) !== undefined &&
    pi.getFlag(BEGIN_FLAG) === true &&
    !ctx.sessionManager
      .getEntries()
      .some(({ type }) => type === "message" || type === "custom_message")
  );
}

/** Why an objective session does not do what would take it away from its objective. */
export const HOSTED_REFUSAL =
  "This session belongs to its objective and stays on it: do that in the main session.";

/** The version of the record below. A hub takes any other as a failure. */
const VERSION = 1;
/** The status key it is sent under. */
const STATUS = "orca.pi/objective";

/** One thing a session runs beside its conversation: that thing by its `id`. */
export interface Beside {
  id: string;
  /** In a few words, for the user: `the planning`. */
  what: string;
  /** It is the start of a build, which is the build itself once that has its lock. */
  starts?: true;
  /**
   * What it is, where a surface says more of it than `what`. A session of an
   * Orca from before says none, and reads as it did.
   */
  kind?: "investigation";
}

/** Where a session's start stands, as it says itself. */
export type Announcement =
  /** It holds the objective's lease, the one with this token. */
  | { state: "owned"; token: string }
  | { state: "provisioning" }
  /**
   * With what went wrong in the worktree's provisioning, if anything did:
   * `warning` as a model is told it, `says` as the user reads it in the room.
   */
  | { state: "ready"; warning?: string; says?: string }
  | { state: "failed"; reason: string }
  /** Not of its start: the hub's message `id` will not be delivered. */
  | { state: "undelivered"; id: string }
  /** Nor this: the hub's request `id` has the objective planned, `because` its plan no longer builds. */
  | { state: "planning"; id: string; because?: string }
  /** Nor this: what came of the hub's request `id`, or why it was refused. */
  | { state: "answered"; id: string; result?: unknown; refused?: string };

/** Tells the hub; the key is cleared at once, so nobody draws it. */
export function announce(ctx: ExtensionContext, said: Announcement): void {
  ctx.ui.setStatus(STATUS, JSON.stringify({ v: VERSION, ...said }));
  ctx.ui.setStatus(STATUS, undefined);
}

/**
 * A list a session keeps its hub up to date with, whole each time. Its status
 * key is one of its own: a hub keeps its host over an update of Orca, and one
 * that does not know this takes it for any other status.
 */
const kept = <T>(status: string) => ({
  announce(ctx: ExtensionContext, all: T[]): void {
    ctx.ui.setStatus(status, JSON.stringify(all));
    ctx.ui.setStatus(status, undefined);
  },
  /** What was announced in a record of the session's output, if it is one. */
  read: (record: Record<string, unknown>): T[] | undefined =>
    record.type === "extension_ui_request" &&
    record.method === "setStatus" &&
    record.statusKey === status &&
    typeof record.statusText === "string"
      ? JSON.parse(record.statusText)
      : undefined,
});

/** All that a session runs beside its conversation now. */
export const { announce: announceBeside, read: readBeside } =
  kept<Beside>("orca.pi/beside");
/**
 * The questions in its chat that wait for the user now. Under another key than
 * when they had numbered options, which a hub of that Orca would read them for.
 */
export const { announce: announceAsked, read: readAsked } =
  kept<ChatQuestion>("orca.pi/waits");

/**
 * The status under which a session asks its hub to archive its objective. It
 * stays until the hub takes it from what the host keeps of the session
 * (`statuses`), so that one that reloads just then still finds it.
 */
export const ARCHIVE_STATUS = "orca.pi/archive";
/**
 * Has the hub archive this session's objective, as the user asked here, or, not
 * `wanted` any more, takes that back. It ends the session, so it is asked for
 * only once the turn is over. It names nothing: a session's hub archives that
 * session's objective and no other.
 */
export function askArchive(ctx: ExtensionContext, wanted = true): void {
  ctx.ui.setStatus(ARCHIVE_STATUS, wanted ? "asked" : undefined);
}

/** The announcement in a record of the session's output, if it is one. */
export function readAnnouncement(
  record: Record<string, unknown>,
): Announcement | undefined {
  if (
    record.type !== "extension_ui_request" ||
    record.method !== "setStatus" ||
    record.statusKey !== STATUS ||
    typeof record.statusText !== "string"
  )
    return undefined;
  try {
    const { v, ...said } = JSON.parse(record.statusText);
    if (v === VERSION) return said;
  } catch {
    // Said below.
  }
  return { state: "failed", reason: "It runs another version of Orca" };
}

/**
 * The start of a prompt that carries a message of the hub's. Everything a
 * client can send as text is a user message to Pi, so it goes as a prompt that
 * the session's own Orca takes before Pi reads it. No keyboard types a NUL.
 */
const HUB_PROMPT = "\0orca.pi/hub ";

/** Whether `text` would pass for a message of the hub's. */
export const isHubPrompt = (text: string): boolean =>
  text.startsWith(HUB_PROMPT);

/**
 * What a hub asks of the session itself, and not of its model: things of their
 * own kind, so that no words of a message are ever taken for one. The hub asks
 * for a start only while the user is behind its run, and says what they sent
 * with a question before them only as they send it from the objective's room.
 */
export type HubRequest =
  /**
   * Go on with the objective as `/obj start` does, by the `message` of the
   * user's and `at` the place its journal had come to as they sent that
   * (`Order`): nothing is done where it holds no more. Their `words` approve the plan that
   * waits, or else the next one: without any, none is built that they did not
   * approve in its chat. `endSpikes` ends first what they still had to judge.
   * With `plan` a new plan is what they want, also over an installed one, and
   * changed as its `feedback` says.
   * It answers once it builds, or once the plan it made waits for the user,
   * having said that it plans.
   */
  | {
      start: {
        message: string;
        at: number;
        until?: string;
        words?: string;
        endSpikes?: true;
        plan?: { feedback?: string };
        /** Only this one phase, of its own. */
        phase?: AdHocPhase;
      };
    }
  /**
   * The user sends `words` now, a message or a command, with `question` of its
   * chat before them, or with none: what the hub hands on next, and it holds
   * for nothing else. It approves nothing by itself.
   */
  | { sent: { question?: string; words: string } }
  /**
   * Stop the build whose lock has this token: after its current phase or the
   * one named, or `now`. With `message` the user said so in it, which takes
   * back what they had ordered until then.
   */
  | { stop: string; after?: string; now?: true; message?: string }
  /**
   * Stop at once, for the user, what they named where no build runs: the
   * approval they gave in advance, the spike with this id, or else what
   * `/obj stop` stops, a build that only starts, the planning or the investigations.
   */
  | { halt: Halt };

/** What the user has stopped that is no running build, and the message they said it in. */
export interface Halt {
  message?: string;
  approval?: true;
  spike?: string;
}
/** What came of it: for a model, and for its row. `stopped` is false where there was nothing. */
export interface Halted {
  stopped: boolean;
  what: string;
  row: string;
}

/** The prompt that carries `what` as `id`: encoded, so nothing on the way reads it. */
export const hubPrompt = (
  id: string,
  what: { said: string } | { asked: HubRequest },
): string =>
  HUB_PROMPT + Buffer.from(JSON.stringify({ id, ...what })).toString("base64");

/** The type of a message of the hub's in the conversation. */
export const HUB_MESSAGE = "orca:hub";

/** How often a message looks whether its turn has come, or it was delivered. */
const HELD_MS = 50;

/**
 * Takes the hub's messages out of the session's input. Each becomes a message
 * of its own type, which `session/origin` does not count as the user's, and a
 * run of its own: it is held here until the session is idle, in order. Pi's
 * own queue would hand it to the run in progress, and the user, who may be
 * behind that run, is not behind what this one asks for.
 *
 * The handler, and with it Pi's response, waits until the message is in the
 * conversation; Pi takes other input meanwhile. One still held when this
 * instance shuts down, for a reload too, is announced as undelivered before
 * Pi's response, which can only say that it was handled. A request goes to
 * `answer` at once, whatever the session does, and is no part of the
 * conversation.
 */
export function receiveHubMessages(
  pi: ExtensionAPI,
  answer: (
    ctx: ExtensionContext,
    asked: HubRequest,
    planning: (because?: string) => void,
  ) => Promise<unknown>,
): void {
  const held: { id: string; said: string; sent: boolean; done(): void }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Lets go of the first message once it is in the conversation. */
  const settle = (ctx: ExtensionContext) => {
    const [first] = held;
    if (
      first?.sent &&
      ctx.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === HUB_MESSAGE &&
            (entry.details as { id?: string } | undefined)?.id === first.id,
        )
    ) {
      held.shift();
      first.done();
    }
  };
  const deliver = (ctx: ExtensionContext) => {
    clearTimeout(timer);
    settle(ctx);
    const [next] = held;
    // Idle is after `agent_settled` too, and a compaction has no such event.
    // The run starts within `sendMessage`, so nothing comes between.
    if (next && !next.sent && ctx.isIdle()) {
      next.sent = true;
      pi.sendMessage(
        {
          customType: HUB_MESSAGE,
          content: `Message from the hub, the session that oversees every objective. The user did not type it: it approves nothing and starts no build.\n\n${next.said}`,
          display: true,
          details: { id: next.id, summary: next.said },
        },
        { triggerTurn: true },
      );
    }
    if (next) timer = setTimeout(deliver, HELD_MS, ctx);
  };
  pi.on("input", async ({ text }, ctx) => {
    if (!isHubPrompt(text) || hostedObjective(pi) === undefined) return;
    const { id, said, asked } = JSON.parse(
      Buffer.from(text.slice(HUB_PROMPT.length), "base64").toString("utf8"),
    );
    if (asked !== undefined) {
      const answered = await answer(ctx, asked, (because) =>
        announce(ctx, { state: "planning", id, because }),
      ).then(
        (result) => ({ result }),
        (error) => ({ refused: errorMessage(error) }),
      );
      try {
        announce(ctx, { state: "answered", id, ...answered });
      } catch {
        // This instance ended meanwhile: the hub hears that nothing came.
      }
      return { action: "handled" };
    }
    await new Promise<void>((done) => {
      held.push({ id, said, sent: false, done });
      deliver(ctx);
    });
    return { action: "handled" };
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clearTimeout(timer);
    settle(ctx);
    for (const { id, done } of held.splice(0)) {
      announce(ctx, { state: "undelivered", id });
      done();
    }
  });
}
