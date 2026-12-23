import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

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
 * its own, in order, once the session is idle. Pi's own queue would drop them
 * when the user takes back what they queued, and would add them to a run that
 * the user may be behind.
 */
export class HeldResults {
  private readonly held: Result[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delivering = false;

  constructor(private readonly send: (message: Message) => void) {}

  add(result: Result): void {
    this.held.push(result);
    void this.deliver();
  }

  /** Lets go of them as the session ends: the objective's records have them. */
  clear(): void {
    this.held.length = 0;
    clearTimeout(this.timer);
  }

  private async deliver(): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    clearTimeout(this.timer);
    try {
      for (const next of [...this.held]) {
        if (!next.ctx.isIdle()) break;
        try {
          const message = await next.message();
          if (this.held[0] !== next) break;
          // A run began meanwhile: it is told after that one, as it is then.
          if (message && !next.ctx.isIdle()) break;
          this.held.shift();
          if (message) this.send(message);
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
