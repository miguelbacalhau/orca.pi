import {
  createFauxCore,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The scripted model `record.ts` drives a real `pi --mode json` run with:
 * pi's own agent loop, tools, and JSON writer, with pi-ai's faux provider in
 * place of a network model. `FAUX_SCENARIO` picks the script.
 */
const scenarios: Record<string, () => FauxResponseStep[]> = {
  tools: () => [
    fauxAssistantMessage([
      fauxThinking("Let me look at the file first."),
      fauxText("I'll read the file, then run a command."),
      fauxToolCall("read", { path: "notes.txt" }, { id: "call_read" }),
      fauxToolCall(
        "bash",
        { command: "printf 'one\\ntwo\\n'" },
        { id: "call_bash" },
      ),
    ]),
    fauxAssistantMessage([
      fauxToolCall(
        "edit",
        {
          path: "notes.txt",
          edits: [{ oldText: "hello", newText: "hello — ✓" }],
        },
        { id: "call_edit" },
      ),
    ]),
    fauxAssistantMessage("Done: **edited** the file.\n\n- one\n- two"),
  ],
  error: () => [
    fauxAssistantMessage([fauxText("Starting")], {
      stopReason: "error",
      errorMessage: "invalid request: the model rejected the prompt",
    }),
  ],
  aborted: () => [
    fauxAssistantMessage([fauxText("Halfway through")], {
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    }),
  ],
  retry: () => [
    fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "529 overloaded_error: Overloaded",
    }),
    fauxAssistantMessage("Recovered after a retry."),
  ],
  killed: () => [
    fauxAssistantMessage([
      fauxText("Running a long command."),
      fauxToolCall(
        "bash",
        { command: "echo started; sleep 30" },
        { id: "call_sleep" },
      ),
    ]),
    fauxAssistantMessage("never reached"),
  ],
};

export default function fauxProvider(pi: ExtensionAPI): void {
  const scenario = scenarios[process.env.FAUX_SCENARIO ?? "tools"];
  if (scenario === undefined) throw new Error("unknown FAUX_SCENARIO");
  const core = createFauxCore({
    provider: "faux",
    api: "faux",
    models: [{ id: "scripted", name: "Scripted", reasoning: true }],
    tokenSize: { min: 3, max: 6 },
  });
  core.setResponses(scenario());
  pi.registerProvider("faux", {
    baseUrl: "http://faux.invalid",
    apiKey: "faux",
    api: "faux",
    streamSimple: core.streamSimple,
    models: [
      {
        id: "scripted",
        name: "Scripted",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 8000,
      },
    ],
  });
}
