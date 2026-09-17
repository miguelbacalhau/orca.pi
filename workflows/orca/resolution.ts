import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import { ManualRecovery } from "../../core/execution/api.ts";
import { approveDocument } from "./approval.ts";
import { type BriefContent, VERSION } from "./contracts.ts";
import { requestCorrection } from "./resolution-ui.ts";
import type { Runtime } from "./runtime.ts";
import {
  atomicText,
  digest,
  event,
  events,
  readJson,
  writeJson,
} from "./store.ts";

export class ResolutionPending extends Error {
  constructor(readonly file: string) {
    super(`Waiting for your resolution: ${file}`);
    this.name = "ResolutionPending";
  }
}

const responseSchema = Type.Object(
  {
    requestDigest: Type.String(),
    resolution: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export interface ResolutionRequest {
  id: string;
  phase: "Specification" | "Planning";
  reason: string;
  context: unknown;
}

/** Saved evidence remains in JSON; the decision surface shows the problem and relevant scope. */
export function resolutionProblem(
  request: ResolutionRequest,
  brief: BriefContent,
): string {
  const affected = brief.requirements.filter((requirement) =>
    request.reason.includes(`${requirement.id}:`),
  );
  return [
    request.reason.trim(),
    ...(affected.length
      ? ["Affected requirements", ...affected.map((r) => `${r.id}: ${r.text}`)]
      : []),
    "What correction or clarification should the next revision use?",
    `Submitting retries this revision while preserving the approved brief${request.phase === "Planning" ? " and specification" : ""}. Checks and independent review still apply.`,
  ].join("\n\n");
}

/** A human response authorizes one new revision; it never bypasses validation. */
export async function resolveBlocker(
  runtime: Runtime,
  request: ResolutionRequest,
  options: { direct?: boolean } = {},
): Promise<string> {
  const { wf, manifest } = runtime;
  const directory = path.join(manifest.directory, "resolutions");
  const file = path.join(directory, `${request.id}.json`);
  const markdown = path.join(directory, `${request.id}.md`);
  const responseFile = path.join(directory, `${request.id}.response.json`);
  const record = { version: VERSION, ...request };
  const fingerprint = digest(record);
  if (fs.existsSync(file)) {
    if (digest(readJson(file, Type.Unknown())) !== fingerprint)
      throw new ManualRecovery("Resolution request changed");
  } else writeJson(file, record);
  const problem = resolutionProblem(request, manifest.brief.content);
  const document = `# ${request.phase} needs your correction\n\n${problem}`;
  atomicText(markdown, `${document}\n`);
  if (
    !events(manifest.directory).some(
      (e) =>
        e.type === "resolution-required" &&
        (e.data as { id: string }).id === request.id,
    )
  )
    event(manifest.directory, "resolution-required", {
      id: request.id,
      phase: request.phase,
      reason: request.reason,
      file: markdown,
    });

  const readResponse = () => {
    const saved = readJson(responseFile, responseSchema);
    if (saved.requestDigest !== fingerprint || !saved.resolution.trim())
      throw new ManualRecovery(
        "Resolution response does not match its request",
      );
    return saved.resolution;
  };
  const resolution = await wf.step(
    {
      id: `resolution/${request.id}`,
      version: VERSION,
      input: Type.String(),
      output: Type.String({ minLength: 1 }),
      // Waiting/reopening is not a model attempt. Model budgets remain per revision.
      maxAttempts: Number.MAX_SAFE_INTEGER,
      recovery: {
        kind: "reconcile",
        reconcile: async (_step, _input, previous) => {
          if (fs.existsSync(responseFile)) {
            const value = readResponse();
            if (previous.status === "completed" && previous.output !== value)
              throw new ManualRecovery(
                "Recorded resolution differs from its checkpoint",
              );
            return { action: "completed", value };
          }
          if (previous.status === "completed")
            throw new ManualRecovery("Recorded resolution is missing");
          return { action: "restart" };
        },
      },
    },
    fingerprint,
    async () => {
      if (fs.existsSync(responseFile)) return readResponse();
      if (!wf.ctx.hasUI) throw new ResolutionPending(markdown);
      let input: string | undefined;
      if (options.direct) {
        input = await requestCorrection(
          wf.ctx,
          `${request.phase}: ${manifest.brief.content.title}`,
          problem,
          wf.signal,
        );
      } else {
        const resolve = await approveDocument(
          wf.ctx,
          `${request.phase} needs your resolution`,
          document,
          {
            signal: wf.signal,
            labels: { accept: "Resolve", decline: "Pause" },
          },
        );
        wf.signal.throwIfAborted();
        if (!resolve) throw new ResolutionPending(markdown);
        input = await wf.ctx.ui.input(
          `${request.phase} problem:\n${problem}\n\nYour resolution (Enter authorizes a new revision; empty pauses)`,
          "Describe the correction or clarify the requirement",
          { signal: wf.signal },
        );
      }
      wf.signal.throwIfAborted();
      if (!input?.trim()) throw new ResolutionPending(markdown);
      writeJson(responseFile, {
        requestDigest: fingerprint,
        resolution: input.trim(),
      });
      return input.trim();
    },
  );
  if (
    !events(manifest.directory).some(
      (e) =>
        e.type === "resolution-provided" &&
        (e.data as { id: string }).id === request.id,
    )
  )
    event(manifest.directory, "resolution-provided", {
      id: request.id,
      response: responseFile,
      digest: digest(resolution),
    });
  return resolution;
}
