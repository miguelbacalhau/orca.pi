import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../../core/execution/api.ts";
import { assertPlain, evidenceRoot, type Signal } from "./health-store.ts";

/**
 * What a validator reads: a throwaway folder of copies, made for one signal
 * and removed after it. The originals change under a build that runs, and
 * the validator has no shell, so whatever it would have asked the machine
 * (the power log) Orca puts there too. Copies are bounded: a build's records
 * grow to hundreds of megabytes, and the newest say the most.
 */

/** A file larger than this is copied as its head and its tail. */
const FILE_CAP = 8 * 1024 * 1024;
const HEAD = 256 * 1024;
/** What one source may take of the folder in all, newest files first. */
const RECORDS_CAP = 192 * 1024 * 1024;
const RECORDINGS_CAP = 96 * 1024 * 1024;
const CONVERSATION_CAP = 16 * 1024 * 1024;
/** How far before the signal the power log begins, and how many of its lines at most. */
const POWER_HOURS = 24;
const POWER_LINES = 800;
const POWER_TIMEOUT_MS = 20_000;

export interface EvidenceSources {
  /** The health directory the folder is made under. */
  dir: string;
  signal: Signal;
  /** The records directory of the signal's objective. */
  records?: string;
  /** That objective's conversation: the latest session of its orchestrator. */
  conversation?: string;
  /** The recordings of that objective's agents, and of the session that signalled. */
  recordings: readonly string[];
  /** The project's provisioning script, `.orca/setup`. */
  setup?: string;
  /** The project's checks file. */
  checks?: string;
  /** The package directory of the Orca that runs. */
  orca: string;
  /** Runs `pmset`; without it, or off macOS, there is no power log. */
  exec?: Exec;
  platform?: NodeJS.Platform;
  now?: Date;
  /** Stops the copying where it stands. */
  abort?: AbortSignal;
}

export interface Evidence {
  /** The folder, which whoever asked removes (`removeEvidence`). */
  folder: string;
  /** What lies where, a line each, for the validator's task. */
  layout: string[];
}

interface Found {
  file: string;
  relative: string;
  size: number;
  mtimeMs: number;
}

/** Every regular file under `root`, links never followed. */
async function walk(
  root: string,
  aborted: () => boolean = () => false,
): Promise<Found[]> {
  const found: Found[] = [];
  const visit = async (folder: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (aborted()) return;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        try {
          const stat = await fs.promises.stat(file);
          found.push({
            file,
            relative: path.relative(root, file),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // Gone since it was listed: a build goes on beside this.
        }
      }
    }
  };
  await visit(root);
  return found;
}

/** Copies `file` to `target`, whole or as its head and tail; the bytes written. */
async function copyBounded(
  file: string,
  target: string,
  size: number,
  cap = FILE_CAP,
): Promise<{ bytes: number; cut: boolean }> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  if (size <= cap) {
    await fs.promises.copyFile(file, target);
    // A build goes on beside this: what grew past the cap since it was
    // listed is cut like any other, and what was written is what counts.
    const written = (await fs.promises.stat(target)).size;
    if (written > cap) return copyBounded(file, target, written, cap);
    return { bytes: written, cut: false };
  }
  const head = Math.min(HEAD, Math.floor(cap / 4));
  const tail = cap - head;
  const from = await fs.promises.open(file, "r");
  try {
    const first = Buffer.alloc(head);
    await from.read(first, 0, head, 0);
    const last = Buffer.alloc(tail);
    await from.read(last, 0, tail, size - tail);
    // Whole lines only: a record cut in two reads as a broken one.
    const headEnd = first.lastIndexOf(10) + 1 || head;
    const tailStart = last.indexOf(10) + 1;
    await fs.promises.writeFile(
      target,
      Buffer.concat([
        first.subarray(0, headEnd),
        Buffer.from(
          `[Orca left out ${size - headEnd - (tail - tailStart)} bytes here: the file has ${size}]\n`,
        ),
        last.subarray(tailStart),
      ]),
    );
  } finally {
    await from.close();
  }
  return { bytes: cap, cut: true };
}

/** Copies `files` under `target`, newest first, until `cap` bytes; what was cut or left out. */
async function copyNewest(
  files: Found[],
  target: string,
  cap: number,
  aborted: () => boolean,
): Promise<{ copied: number; cut: string[]; left: string[] }> {
  let room = cap;
  const cut: string[] = [];
  const left: string[] = [];
  let copied = 0;
  for (const found of [...files].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (aborted()) break;
    if (Math.min(found.size, FILE_CAP) > room) {
      left.push(found.relative);
      continue;
    }
    try {
      const done = await copyBounded(
        found.file,
        path.join(target, found.relative),
        found.size,
      );
      room -= done.bytes;
      copied++;
      if (done.cut) cut.push(found.relative);
    } catch {
      left.push(found.relative);
    }
  }
  return { copied, cut, left };
}

const noted = (cut: string[], left: string[]): string =>
  [
    cut.length ? `cut to head and tail: ${cut.join(", ")}` : "",
    left.length ? `left out for size: ${left.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");

/**
 * The lines of `log`, the output of `pmset -g log`, that say when the
 * machine slept and woke since `since`, the newest `POWER_LINES` of them.
 */
export function powerLines(log: string, since: Date): string[] {
  const lines = log.split("\n").filter((line) => {
    const match =
      /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})\s+(Sleep|Wake|DarkWake)\s/.exec(
        line,
      );
    if (!match) return false;
    const at = Date.parse(`${match[1]}T${match[2]}${match[3]}:${match[4]}`);
    return Number.isFinite(at) && at >= since.getTime();
  });
  return lines.slice(-POWER_LINES);
}

async function powerLog(
  exec: Exec,
  from: Date,
  signal?: AbortSignal,
): Promise<string> {
  const since = new Date(from.getTime() - POWER_HOURS * 3600_000);
  try {
    const result = await exec.exec("pmset", ["-g", "log"], {
      timeout: POWER_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    if (result.code !== 0) return `pmset failed with code ${result.code}\n`;
    const lines = powerLines(result.stdout, since);
    return lines.length
      ? `${lines.join("\n")}\n`
      : `No sleep or wake since ${since.toISOString()}\n`;
  } catch (error) {
    return `pmset could not be run: ${String(error)}\n`;
  }
}

/** Removes folders an earlier validator left when it died. Only its lock's holder calls this. */
export function sweepEvidence(dir: string): void {
  assertPlain(dir);
  fs.rmSync(evidenceRoot(dir), { recursive: true, force: true });
}

export function removeEvidence(folder: string): void {
  fs.rmSync(folder, { recursive: true, force: true });
}

/** Builds the folder for one signal. What cannot be copied is named in the layout, never fatal. */
export async function buildEvidence(
  sources: EvidenceSources,
): Promise<Evidence> {
  const { signal, now = new Date() } = sources;
  const aborted = () => sources.abort?.aborted === true;
  const folder = path.join(
    evidenceRoot(sources.dir),
    `${signal.id}-${randomUUID().slice(0, 8)}`,
  );
  assertPlain(sources.dir);
  await fs.promises.mkdir(evidenceRoot(sources.dir), { recursive: true });
  // The copies are of chats and recordings: nobody else on the machine reads them.
  await fs.promises.mkdir(folder, { mode: 0o700 });
  try {
    return await fill(sources, folder, now, aborted);
  } catch (error) {
    // Half a folder is of no use, and nobody else knows of it.
    removeEvidence(folder);
    throw error;
  }
}

async function fill(
  sources: EvidenceSources,
  folder: string,
  now: Date,
  aborted: () => boolean,
): Promise<Evidence> {
  const { signal } = sources;
  const stopped = () => {
    if (aborted()) throw new DOMException("Validation stopped", "AbortError");
  };
  const layout: string[] = [];
  const {
    told: _told,
    taken: _taken,
    failed: _failed,
    retry: _retry,
    result: _result,
    ...note
  } = signal;
  await fs.promises.writeFile(
    path.join(folder, "signal.json"),
    `${JSON.stringify(note, null, 2)}\n`,
  );
  layout.push("signal.json: the signal as it was filed");

  if (sources.records && signal.objective) {
    const target = path.join("objective", signal.objective);
    const done = await copyNewest(
      await walk(sources.records, aborted),
      path.join(folder, target),
      RECORDS_CAP,
      aborted,
    );
    const rest = noted(done.cut, done.left);
    layout.push(
      `${target}/: Orca's records of the objective: journal.jsonl, objective.json, plan.json, decisions.json, loop/<phase>/<attempt>/ (events.jsonl, manifest.json, workflow/, reviews/, verification/), loop/final/${rest ? ` (${rest})` : ""}`,
    );
  }

  stopped();
  const recordings: Found[] = [];
  for (const file of sources.recordings) {
    if (aborted()) break;
    try {
      const stat = await fs.promises.stat(file);
      if (stat.isFile())
        recordings.push({
          file,
          relative: path.basename(file),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
    } catch {
      // A journal may name a session whose recording was never written.
    }
  }
  if (recordings.length) {
    const done = await copyNewest(
      recordings,
      path.join(folder, "recordings"),
      RECORDINGS_CAP,
      aborted,
    );
    const rest = noted(done.cut, done.left);
    layout.push(
      `recordings/*.jsonl: what each agent did, named by its start (UTC) and its stage${rest ? ` (${rest})` : ""}`,
    );
  }

  stopped();
  const noticer = signal.from.conversation;
  // The objective's own session may be who signalled: its chat is one file.
  for (const [file, name, what] of [
    [
      sources.conversation === noticer ? undefined : sources.conversation,
      "objective-conversation.jsonl",
      "the objective's chat, the latest session of its orchestrator",
    ],
    [
      noticer,
      "noticer-conversation.jsonl",
      "the chat of the session that signalled",
    ],
  ] as const) {
    if (file === undefined) continue;
    try {
      const stat = await fs.promises.stat(file);
      const done = await copyBounded(
        file,
        path.join(folder, name),
        stat.size,
        CONVERSATION_CAP,
      );
      layout.push(
        `${name}: ${what}${done.cut ? " (cut to head and tail)" : ""}`,
      );
    } catch {
      // The session never saved, or its file is gone.
    }
  }

  if (sources.setup)
    try {
      const stat = await fs.promises.stat(sources.setup);
      if (!stat.isFile()) throw new Error("no regular file");
      const done = await copyBounded(
        sources.setup,
        path.join(folder, "setup"),
        stat.size,
      );
      layout.push(
        `setup: the project's provisioning script (.orca/setup), run in every new worktree${done.cut ? " (cut to head and tail)" : ""}`,
      );
    } catch (error) {
      // None is the common case; one that cannot be copied costs no validation.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        layout.push("setup: .orca/setup is there and could not be copied");
    }

  if (sources.checks && fs.existsSync(sources.checks)) {
    await fs.promises.copyFile(
      sources.checks,
      path.join(folder, "checks.json"),
    );
    layout.push("checks.json: the project's checks");
  }

  const orca = path.join(folder, "orca");
  for (const name of ["src", "README.md", "AGENTS.md", "package.json"]) {
    if (aborted()) break;
    try {
      await fs.promises.cp(
        path.join(sources.orca, name),
        path.join(orca, name),
        { recursive: true },
      );
    } catch {
      // A package without it: the rest still says how Orca works.
    }
  }
  layout.push(
    "orca/: the source of the Orca that runs (src/, README.md, AGENTS.md)",
  );

  stopped();
  if (sources.exec && (sources.platform ?? process.platform) === "darwin") {
    await fs.promises.writeFile(
      path.join(folder, "power.log"),
      // From before the signal: one that waited for a validator is about then.
      await powerLog(
        sources.exec,
        new Date(Math.min(now.getTime(), Date.parse(signal.at) || Infinity)),
        sources.abort,
      ),
    );
    layout.push(
      `power.log: when this Mac slept and woke, from ${POWER_HOURS} hours before the signal until now, by \`pmset -g log\``,
    );
  }
  return { folder, layout };
}
