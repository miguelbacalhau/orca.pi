import type { OutageKind } from "./types.ts";

/**
 * What of a failed run is an outage: the network or the provider failed, and
 * not the run, so the same request may pass later (`HarnessOutcome.outage`).
 * Whoever hears so may wait and ask again: for a night when it is certain, so
 * only what is known to pass is that, and a few times when nobody can tell an
 * outage from something that lasts. Any other failure, one nobody recognizes
 * included, is the run's own.
 */

/** A limit whose reset is no further away than this is waited for. */
const RESET_SOON_MS = 30 * 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** What a limit that lifts in `ms` is. */
const byReset = (ms: number): OutageKind | undefined =>
  ms <= RESET_SOON_MS ? "certain" : undefined;

/** Whether an HTTP status is the provider's own failure. */
const isServerFault = (status: number): boolean =>
  status === 408 || status >= 500;

/** The HTTP status in a provider error of pi's, where one is named as such. */
const PI_STATUS =
  /^(?:[\w .-]+ error \()?([45]\d\d)\b|\bstatus(?: code)?:? ([45]\d\d)\b|"(?:code|status)"\s*:\s*([45]\d\d)\b/i;

const anyOf = (patterns: string[]): RegExp =>
  new RegExp(patterns.join("|"), "i");

/** A limit of the account, or one of the request: waiting does not lift it. */
const PI_LASTING = anyOf([
  "insufficient_quota",
  // Google and OpenAI point to the "billing details" for any quota.
  "billing(?! details)",
  "out of budget",
  "\\bcredits?\\b",
  "\\bbalance\\b",
  "\\bfunds\\b",
  "allowance",
  "spending",
  // What the plan does not include; Google asks so for a short limit too, and
  // then says when to retry.
  "usage.?not.?included",
  "not available on the .*plan",
  "upgrade your tier(?![^]*please retry in)",
  "\\blimit:? 0(?!\\.?\\d)",
  // A usage limit that lifts after hours, or that only an admin lifts.
  "(?:Go|Free)UsageLimitError",
  "subscription_sharing_\\w*limit_exceeded",
  '"code"\\s*:\\s*"?1308(?!\\d)',
  "per.?(?:day|week|month)",
  "daily|weekly|monthly",
  "too large",
]);

/** A limit that lifts within a minute or so. */
const PI_SHORT = /per.?(?:second|minute|min\b)/i;

/**
 * What may be over in a moment, or last. pi says of a login that it could not
 * refresh no more than that, and a machine that wakes up refreshes it before
 * its network is back. A certificate may be refused by a network that wants a
 * login of its own first, or by a wrong setting, as a bad address is.
 */
const PI_DOUBTFUL = anyOf([
  "quota",
  "usage.?limit",
  "resource.?(?:has been )?exhausted",
  "OAuth refresh failed",
  "credentials may have expired or network is unavailable",
  "certificate|SSL routines|\\bEPROTO\\b",
  "bad port|invalid url|unknown scheme",
]);

/** What the transports pi uses, and the providers behind them, say of an outage. */
const PI_OUTAGE = anyOf([
  // The connection: refused, lost, never made, or silent for too long.
  "connection.?(?:error|refused|lost|closed|reset)",
  "network.?error",
  "fetch failed",
  "socket hang up",
  "socket connection was closed",
  "other side closed",
  "^terminated(?::|$)",
  "websocket.?(?:error|closed)",
  "websocket.?connection.?limit.?reached",
  "stream (?:ended|closed) before",
  "stream disconnected before completion",
  "reset before headers",
  "upstream.?connect",
  "getaddrinfo",
  "\\b(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETDOWN|ENETUNREACH|EHOSTDOWN|EHOSTUNREACH)\\b",
  "\\btimed out\\b",
  "\\btime-?out\\b",
  // The provider: too busy, or broken for now.
  "overloaded",
  "server.?busy",
  "servers are currently busy",
  "at capacity",
  "currently experiencing high demand",
  "rate.?limit",
  "too many requests",
  "service.?(?:is.?)?(?:temporarily.?)?unavailable",
  "server.?error",
  "subscription_sharing_(?:usage|user)_unavailable",
  "bad gateway",
  "you can retry your request",
]);

/**
 * What `error`, the message of a reply of pi's that failed, tells of an outage.
 * The message is all that pi hands on, and it is the provider's or the
 * transport's own: pi retried it a few times where it holds it for passing.
 */
export function piOutage(error: string): OutageKind | undefined {
  // A limit that says when it lifts is judged by that alone.
  const minutes = /try again in ~(\d+) min/i.exec(error)?.[1];
  const seconds = /requested (\d+)s retry delay/i.exec(error)?.[1];
  if (minutes !== undefined) return byReset(Number(minutes) * 60_000);
  if (seconds !== undefined) return byReset(Number(seconds) * 1000);
  if (PI_LASTING.test(error)) return undefined;
  const named = PI_STATUS.exec(error)?.slice(1).find(Boolean);
  const status = named === undefined ? undefined : Number(named);
  if (status !== undefined && status !== 429)
    return isServerFault(status) ? "certain" : undefined;
  if (PI_SHORT.test(error)) return "certain";
  if (PI_DOUBTFUL.test(error)) return "doubtful";
  if (PI_OUTAGE.test(error)) return "certain";
  return status === 429 ? "doubtful" : undefined;
}

/** Follows a Claude Code session's messages, for what a failed result was. */
export interface ClaudeOutage {
  /** A prompt was sent: what failed in the turn before is not this one's. */
  turn(): void;
  /** Feed one SDK message. */
  message(message: unknown): void;
  /** What outage the error `result` ends the turn on, if any. */
  of(result: Record<string, unknown>): OutageKind | undefined;
}

export function createClaudeOutage(): ClaudeOutage {
  /** How the last reply failed (`SDKAssistantMessageError`), if it did. */
  let failure: string | undefined;
  /**
   * The status of the last request that Claude Code repeated since a reply came
   * through; null when it got no response at all.
   */
  let retried: number | null | undefined;
  /**
   * When the account's usage limit that refuses requests lifts, "none" when it
   * refuses none; undefined when nobody said. It outlives a turn.
   */
  let limited: number | "none" | undefined;
  return {
    turn() {
      failure = undefined;
      retried = undefined;
    },
    message(message) {
      if (!isObject(message)) return;
      if (message.type === "assistant") {
        // A subagent's replies are not the turn's.
        if (message.parent_tool_use_id != null) return;
        failure =
          typeof message.error === "string" && message.error !== ""
            ? message.error
            : undefined;
        if (failure === undefined) retried = undefined;
      } else if (message.type === "system" && message.subtype === "api_retry")
        retried =
          typeof message.error_status === "number"
            ? message.error_status
            : null;
      else if (message.type === "rate_limit_event") {
        const info = isObject(message.rate_limit_info)
          ? message.rate_limit_info
          : {};
        limited =
          info.status !== "rejected"
            ? "none"
            : typeof info.resetsAt === "number"
              ? // In seconds, as the API's own header has it.
                info.resetsAt * 1000
              : undefined;
      }
    },
    of(result) {
      // Any other kind of error is a limit set on the run, or its answer.
      if (
        result.subtype !== "success" &&
        result.subtype !== "error_during_execution"
      )
        return undefined;
      const status =
        typeof result.api_error_status === "number"
          ? result.api_error_status
          : retried;
      switch (failure) {
        case "overloaded":
        case "server_error":
          return "certain";
        case "rate_limit":
          break;
        // A connection that failed has no name of its own.
        case "unknown":
        case undefined:
          if (status === undefined) return undefined;
          if (status === null || isServerFault(status)) return "certain";
          if (status !== 429) return undefined;
          break;
        default:
          return undefined;
      }
      if (limited === "none") return "certain";
      // Nobody said when it lifts, or it should have by now.
      if (limited === undefined || limited <= Date.now()) return "doubtful";
      return byReset(limited - Date.now());
    },
  };
}
