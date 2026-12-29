import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { onItsWay } from "../../core/answers/api.ts";

/** Whether a turn may begin now, without coming between the user's message and its own. */
const free = (ctx: ExtensionContext) => ctx.isIdle() && !onItsWay();

type Message = Parameters<ExtensionAPI["sendMessage"]>[0];

/** What came of something that ran beside the conversation, and begins a turn. */
export interface Result {
  ctx: ExtensionContext;
  /** What the conversation is told, as things stand by then; nothing when it is moot. */
  message(): Promise<Message | undefined>;
  failed(error: unknown): void;
}

/** How often a result looks whether its turn has come. */
const HELD_MS = 50;

/**
 * Tells the conversation the results of what ran beside it, each in a turn of
 * its own, in order, once the session is idle and nothing the user sent is on
 * its way to it (`onItsWay`). Pi's own queue would drop them
 * when the user takes back what they queued, and would add them to a run that
 * the user may be behind.
 */
export class HeldResults<R extends Result = Result> {
  private readonly held: R[] = [];
  /** The last one told, whose turn may be about to begin. */
  private told: R | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delivering = false;

  constructor(private readonly send: (message: Message) => void) {}

  add(result: R): void {
    this.held.push(result);
    void this.deliver();
  }

  /** Those whose turn is still to come: nobody else hears of it before that. */
  get pending(): R[] {
    const begins = this.told && !this.told.ctx.isIdle() ? [this.told] : [];
    return [...begins, ...this.held];
  }
  /** A turn began. */
  begun(): void {
    this.told = undefined;
  }

  /** Lets go of them as the session ends: whoever added them has them on record. */
  clear(): void {
    this.held.length = 0;
    this.told = undefined;
    clearTimeout(this.timer);
  }

  private async deliver(): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    clearTimeout(this.timer);
    try {
      for (const next of [...this.held]) {
        if (!free(next.ctx)) break;
        try {
          const message = await next.message();
          if (this.held[0] !== next) break;
          // A run began meanwhile: it is told after that one, as it is then.
          if (message && !free(next.ctx)) break;
          this.held.shift();
          if (message) {
            this.told = next;
            this.send(message);
          }
        } catch (error) {
          if (this.held[0] === next) this.held.shift();
          next.failed(error);
        }
      }
    } finally {
      this.delivering = false;
    }
    if (this.held.length)
      this.timer = setTimeout(() => void this.deliver(), HELD_MS);
  }
}
