import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { ManualRecovery } from "../../core/execution/api.ts";
import {
  type BriefContent,
  type InvestigationRecord,
  identifier,
  VERSION,
  validate,
} from "./contracts.ts";
import type { Runtime } from "./runtime.ts";
import {
  atomicText,
  digest,
  event,
  events,
  type Manifest,
  readJson,
  view,
  writeJson,
} from "./store.ts";

export class ResolutionPending extends Error {
  constructor(readonly file: string) {
    super(`Waiting for your resolution: ${file}`);
    this.name = "ResolutionPending";
  }
}

export const responseSchema = Type.Object(
  {
    requestDigest: Type.String(),
    resolution: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export const requestSchema = Type.Object(
  {
    version: Type.Literal(VERSION),
    id: identifier,
    phase: Type.Union([
      Type.Literal("Specification"),
      Type.Literal("Planning"),
    ]),
    reason: Type.String(),
    context: Type.Unknown(),
  },
  { additionalProperties: false },
);
export type ResolutionRequest = Omit<Static<typeof requestSchema>, "version">;
export interface ResolutionAnswer {
  requestId: string;
  requestDigest: string;
  resolution: string;
}

export function pendingResolutions(manifest: Manifest) {
  return view(manifest).resolutions.map(({ id }) => {
    validate(identifier, id, "resolution ID");
    const request = readJson(
      path.join(manifest.directory, "resolutions", `${id}.json`),
      requestSchema,
    );
    if (request.id !== id)
      throw new ManualRecovery("Resolution identity changed");
    const requestDigest = digest(request);
    const investigations = events(manifest.directory)
      .filter((e) => e.type === "resolution-investigated")
      .map((e) => e.data as InvestigationRecord)
      .filter((e) => e.requestDigest === requestDigest);
    return { ...request, requestDigest, investigations };
  });
}

/** Called only while holding the run owner lock. Duplicate answers never overwrite evidence. */
export function saveResolution(
  manifest: Manifest,
  answer: ResolutionAnswer,
): void {
  const request = pendingResolutions(manifest).find(
    (r) => r.id === answer.requestId,
  );
  if (!request || request.requestDigest !== answer.requestDigest)
    throw new Error(
      "Resolution is stale or no longer pending; refresh Orca context.",
    );
  if (!answer.resolution.trim()) throw new Error("A correction is required");
  const file = path.join(
    manifest.directory,
    "resolutions",
    `${request.id}.response.json`,
  );
  const response = {
    requestDigest: answer.requestDigest,
    resolution: answer.resolution.trim(),
  };
  if (fs.existsSync(file)) {
    if (digest(readJson(file, responseSchema)) !== digest(response))
      throw new Error("This request already has a different correction");
  } else writeJson(file, response);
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
    "Discuss this blocker in the conversation. Explain its cause, affected requirements and possible corrections; investigate missing evidence before recommending a solution.",
    `An explicit instruction to apply a correction authorizes one revision while preserving the approved brief${request.phase === "Planning" ? " and specification" : ""}. Checks and independent review still apply.`,
  ].join("\n\n");
}

/** A human response authorizes one new revision; it never bypasses validation. */
export async function resolveBlocker(
  runtime: Runtime,
  request: ResolutionRequest,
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
      wf.signal.throwIfAborted();
      throw new ResolutionPending(markdown);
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
