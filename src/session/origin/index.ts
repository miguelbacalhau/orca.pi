import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFromUser, origin } from "./store.ts";

/**
 * Session module of the orca.pi extension: whether the user is behind the
 * current run, for what a model may not start on its own.
 *
 * They are from the moment a message of theirs reaches the model until it has
 * answered: the first reply that succeeds and calls no tool, or only tools
 * that end the run. Every user message is theirs, whoever sent it, and so is
 * a custom one marked with `fromUser`. Any other message changes nothing: it
 * neither puts the user behind a run nor takes away a request still unanswered.
 */
export default function originExtension(pi: ExtensionAPI): void {
  /** The current reply's calls that did not end the run themselves. */
  const calls = new Set<string>();
  const nobody = () => {
    origin.run = { user: false };
  };

  pi.on("session_start", nobody);
  pi.on("message_start", ({ message }) => {
    if (
      message.role === "user" ||
      (message.role === "custom" && isFromUser(message.details))
    )
      origin.run.user = true;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    calls.clear();
    // Cut or failed, it is no answer: pi asks again, or the run ends.
    if (["error", "aborted", "length"].includes(message.stopReason)) return;
    for (const part of message.content)
      if (part.type === "toolCall") calls.add(part.id);
    if (calls.size === 0) origin.run.user = false;
  });
  pi.on("tool_execution_end", ({ toolCallId, result }) => {
    if (result?.terminate !== true || !calls.delete(toolCallId)) return;
    if (calls.size === 0) origin.run.user = false;
  });
  // Also after an abort, so what starts the next run decides about it.
  pi.on("agent_settled", nobody);
}
