import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import { gatedCommand, ownGroup, signalGroup } from "../execution/api.ts";

/**
 * Why a worktree is being provisioned, passed to the script as
 * `ORCA_ARRIVAL` so it can be cheap on a warm tree. Verification always
 * runs with `created`.
 */
export type Arrival = "created" | "reused" | "integrate";

/** Wall-clock cap of one provisioning run, the Claude plugin's `SETUP_TIMEOUT`. */
export const SETUP_TIMEOUT_MS = 900_000;
/** How much of the captured output survives a run. */
export const TAIL_BYTES = 4096;
/** The grace between the TERM and the KILL of a timed-out process group. */
const KILL_GRACE_MS = 5_000;
/** The exit status a timeout reports, GNU timeout's convention. */
export const TIMEOUT_RC = 124;

/**
 * The well-known provisioning inputs, copied verbatim from the Claude
 * plugin's `SETUP_PROBES` so both tools compute the same fingerprint over
 * the same `.orca/setup`. Literal paths only: an absent entry must be
 * representable, which is what makes "a lockfile appeared" detectable.
 * Other paths reach the fingerprint through the header's `derived-from`.
 */
export const SETUP_PROBES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lockb",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "requirements.txt",
  "requirements-dev.txt",
  "Pipfile.lock",
  "Gemfile",
  "Gemfile.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gradle/libs.versions.toml",
  "mix.exs",
  "mix.lock",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "justfile",
  "Justfile",
  "Taskfile.yml",
  "Taskfile.yaml",
  ".tool-versions",
  "mise.toml",
  ".mise.toml",
  "flake.nix",
  "flake.lock",
  "shell.nix",
  "default.nix",
  ".nvmrc",
  ".python-version",
  ".ruby-version",
  ".devcontainer/devcontainer.json",
  ".github/workflows",
] as const;

/**
 * What every check with paths reads beside them (`checkInputs`): the setup
 * probes, and the root lockfiles and toolchain pins those lack. A list of its own, since `SETUP_PROBES` is the
 * plugin's too and may not grow here.
 */
export const CHECK_PROBES: readonly string[] = [
  ...SETUP_PROBES,
  "bun.lock",
  "deno.lock",
  "pdm.lock",
  "go.work",
  "go.work.sum",
  ".node-version",
  "rust-toolchain",
  "rust-toolchain.toml",
];

/** `<root>/.orca/setup`: the machine-local provisioning script. */
export function setupFile(root: string): string {
  return path.join(root, ".orca", "setup");
}

// ---- the envelope --------------------------------------------------------

/** One process run under the envelope. */
export interface EnvelopeResult {
  /** The exit status; `TIMEOUT_RC` on timeout, 128+n when a signal ended it. */
  rc: number;
  timedOut: boolean;
  /** Whole seconds of wall clock. */
  seconds: number;
  /** The last `TAIL_BYTES` of stdout and stderr, interleaved as they arrived. */
  tail: string;
}

export interface EnvelopeOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Called once the process group exists and before the script may run, so
   * an owner can register it for drain. A throw stops the script from ever
   * running and rejects the envelope. `exited` resolves once the group is
   * gone.
   */
  onSpawn?: (child: {
    pid: number;
    kill(): void;
    exited: Promise<void>;
  }) => void;
}

/** Keeps the last `TAIL_BYTES` of a stream of chunks, from the first whole word of them. */
function tailBuffer() {
  let chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk: Buffer) {
      chunks.push(chunk);
      size += chunk.length;
      while (chunks.length > 1 && size - chunks[0].length >= TAIL_BYTES) {
        size -= chunks[0].length;
        chunks.shift();
      }
    },
    text(): string {
      const all = Buffer.concat(chunks);
      chunks = [all];
      const tail = all
        .subarray(Math.max(0, all.length - TAIL_BYTES))
        .toString("utf8");
      // Cut somewhere in a word: what is left of that one says nothing
      // true, and may be the end of an address without its beginning,
      // which nothing would know for one any more.
      return all.length > TAIL_BYTES ? tail.replace(/^\S*/, "") : tail;
    },
  };
}

/**
 * Runs `bash <args>` in its own process group, behind the execution gate,
 * with stdin closed and both streams captured. The gate's lifeline makes the
 * group die with this process. At the cap the whole group gets TERM, then KILL five
 * seconds later, so a grandchild (a pnpm under a make under the script)
 * dies too; abort does the same. When the leader exits, whatever it left
 * running in its group is killed: the contract forbids servers and
 * watchers, and a leftover holding the pipes open would hang the caller.
 */
export function runEnvelope(
  args: string[],
  options: EnvelopeOptions,
): Promise<EnvelopeResult> {
  const cap = options.timeoutMs ?? SETUP_TIMEOUT_MS;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason);
      return;
    }
    const child = spawn("/bin/sh", gatedCommand("bash", args), {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    const disown = ownGroup(child.pid);
    const output = tailBuffer();
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
    let timedOut = false;
    let settled = false;
    let refusal: { error: unknown } | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      if (child.pid === undefined || child.exitCode !== null) return;
      signalGroup(child.pid, "SIGTERM");
      grace ??= setTimeout(() => {
        if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, cap);
    const onAbort = () => terminate();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let markExited: () => void = () => {};
    const exited = new Promise<void>((done) => {
      markExited = done;
    });
    child.on("exit", () => {
      // The leader is gone; nothing it started may outlive it.
      if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      // Its id may be another group's from here on.
      disown();
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      options.signal?.removeEventListener("abort", onAbort);
      markExited();
      reject(error);
    });
    child.on("close", (code, signal) => {
      // The lifeline closes only once the group is gone.
      child.stdin.destroy();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      options.signal?.removeEventListener("abort", onAbort);
      markExited();
      if (refusal) {
        reject(refusal.error);
        return;
      }
      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      const status =
        code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1);
      resolve({
        rc: timedOut ? TIMEOUT_RC : status,
        timedOut,
        seconds: Math.round((Date.now() - started) / 1000),
        tail: output.text(),
      });
    });
    if (child.pid !== undefined) {
      try {
        options.onSpawn?.({ pid: child.pid, kill: terminate, exited });
      } catch (error) {
        // EOF before `go`: the gate exits without running the script.
        refusal = { error };
        child.stdin.end();
        return;
      }
    }
    child.stdin.write("go\n");
  });
}

// ---- the header ----------------------------------------------------------

/** The provenance lines `installSetup` writes, as parsed back. */
export interface SetupHeader {
  derivedFrom?: string;
  fingerprint?: string;
  inspected?: string;
  verified?: string;
}

/** A provenance line: its field and its value. */
const PROVENANCE = /^# (derived-from|fingerprint|inspected|verified): (.*)$/;
/** How far into a script its provenance is looked for. */
const HEADER_LINES = 40;

/** Reads the provenance fields from the first 40 lines of a setup script. */
export function parseHeader(text: string): SetupHeader {
  const header: SetupHeader = {};
  const fields: Record<string, keyof SetupHeader> = {
    "derived-from": "derivedFrom",
    fingerprint: "fingerprint",
    inspected: "inspected",
    verified: "verified",
  };
  for (const line of text.split("\n").slice(0, HEADER_LINES)) {
    const match = PROVENANCE.exec(line);
    if (match === null) continue;
    const key = fields[match[1]];
    if (header[key] === undefined) header[key] = match[2];
  }
  return header;
}

/**
 * Whether a header carries valid provenance: a hex fingerprint and an
 * `inspected` line. A hand-written script, or one whose header was edited
 * away, is unstamped and its drift check cannot work.
 */
export function isStamped(header: SetupHeader): boolean {
  return (
    header.fingerprint !== undefined &&
    /^[0-9a-f]{7,}$/.test(header.fingerprint) &&
    header.inspected !== undefined
  );
}

/**
 * A script in its two parts, to the byte. `head` is what it begins with up to
 * its last provenance line and the blank line after that; `body` is the rest,
 * a comment it begins with included. A script without provenance has no
 * head, and its body is all of it but the shebang, which every head brings.
 */
export function splitSetup(text: string): { head: string; body: string } {
  const lines = text.split("\n");
  const seen = new Set<string>();
  let end = 0;
  for (const [i, line] of lines.slice(0, HEADER_LINES).entries()) {
    if (!line.startsWith("#") && line.trim() !== "") break;
    const field = PROVENANCE.exec(line)?.[1];
    // A field counts once, as for whoever reads the header.
    if (field === undefined || seen.has(field)) continue;
    seen.add(field);
    end = i + 1;
  }
  if (end === 0) return { head: "", body: text.replace(/^#![^\n]*\n?/, "") };
  if (lines[end] === "") end++;
  const body = lines.slice(end).join("\n");
  return { head: text.slice(0, text.length - body.length), body };
}

/**
 * Whether two scripts were put in place by the same install: their heads are
 * one, the words around the provenance too, which are other ones in what the
 * Claude orca plugin writes.
 */
export function stampedAlike(a: string, b: string): boolean {
  const { head } = splitSetup(a);
  return head !== "" && head === splitSetup(b).head;
}

/**
 * What installing `candidate` over the script `installed` changes, provenance
 * aside, as two texts, which are one when that is nothing: the bodies, each
 * under the rest of its head where that of `installed` has a line that goes.
 */
export function scriptChange(
  installed: string,
  candidate: string,
): { before: string; after: string } {
  // Any provenance will do, since it is not compared, but all of it: a line
  // like one of its fields is then the body's, as in what is installed.
  const head = freshHead(
    new Map(
      ["derived-from", "fingerprint", "inspected", "verified"].map((field) => [
        field,
        `# ${field}: -`,
      ]),
    ),
  );
  const [was, will] = [installed, `${head}${candidateBody(candidate)}`].map(
    (text) => {
      const { head, body } = splitSetup(text);
      const own = head || text.slice(0, text.length - body.length);
      const lines = own.split("\n").filter((line) => !PROVENANCE.test(line));
      return { head: lines, body };
    },
  );
  return was.head.every(
    (line) => line.trim() === "" || will.head.includes(line),
  )
    ? { before: was.body, after: will.body }
    : {
        before: was.head.join("\n") + was.body,
        after: will.head.join("\n") + will.body,
      };
}

/** The script with its leading shebang, comment header, and blank lines removed. */
export function scriptBody(text: string): string {
  const lines = text.split("\n");
  let start = 0;
  while (
    start < lines.length &&
    (lines[start].startsWith("#") || lines[start].trim() === "")
  )
    start++;
  return lines.slice(start).join("\n");
}

// ---- run -----------------------------------------------------------------

/** The outcome of one provisioning run. Advisory: nothing here is ever thrown. */
export interface SetupRun {
  outcome: "absent" | "ok" | "failed" | "timeout";
  /** Whether the script carries valid provenance; undefined when absent. */
  stamped: boolean | undefined;
  /** The script's exit status; undefined when it never ran. */
  rc: number | undefined;
  seconds: number | undefined;
  /** The captured tail, on failure and timeout only. */
  tail: string;
}

export interface RunSetupOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onSpawn?: EnvelopeOptions["onSpawn"];
}

/**
 * Runs `<root>/.orca/setup` as `bash .orca/setup` with cwd = `worktree`,
 * stdin closed, `ORCA_WORKTREE`, `ORCA_REPO_ROOT`, and `ORCA_ARRIVAL` set,
 * under the envelope. A missing script is `absent`, a clean no-op. Rejects
 * only when `signal` aborts.
 */
export async function runSetup(
  root: string,
  worktree: string,
  arrival: Arrival,
  options: RunSetupOptions = {},
): Promise<SetupRun> {
  const file = setupFile(root);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {
      outcome: "absent",
      stamped: undefined,
      rc: undefined,
      seconds: undefined,
      tail: "",
    };
  }
  const stamped = isStamped(parseHeader(text));
  const result = await runEnvelope([file], {
    cwd: worktree,
    env: {
      ORCA_WORKTREE: worktree,
      ORCA_REPO_ROOT: root,
      ORCA_ARRIVAL: arrival,
    },
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onSpawn: options.onSpawn,
  });
  if (result.timedOut)
    return {
      outcome: "timeout",
      stamped,
      rc: TIMEOUT_RC,
      seconds: result.seconds,
      tail: result.tail,
    };
  return {
    outcome: result.rc === 0 ? "ok" : "failed",
    stamped,
    rc: result.rc,
    seconds: result.seconds,
    tail: result.rc === 0 ? "" : result.tail,
  };
}

// ---- the fingerprint -----------------------------------------------------

async function git(exec: Exec, cwd: string, args: string[]): Promise<string> {
  const result = await exec.exec("git", args, { cwd });
  if (result.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

/**
 * The rev the fingerprint and the verification worktree are taken at:
 * `trunk` when given, else the branch the bare repository's HEAD names,
 * else HEAD itself. Undefined when the repository has no commit.
 */
export async function resolveTrunk(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<string | undefined> {
  const verify = async (rev: string) =>
    (
      await exec.exec(
        "git",
        ["rev-parse", "-q", "--verify", `${rev}^{commit}`],
        { cwd: root },
      )
    ).code === 0;
  if (trunk !== undefined) {
    if (!(await verify(trunk)))
      throw new Error(`${trunk} does not name a commit in this repository`);
    return trunk;
  }
  const head = await exec.exec("git", ["symbolic-ref", "--short", "HEAD"], {
    cwd: root,
  });
  const branch = head.stdout.trim();
  if (
    head.code === 0 &&
    branch !== "" &&
    (await verify(`refs/heads/${branch}`))
  )
    return branch;
  return (await verify("HEAD")) ? "HEAD" : undefined;
}

/**
 * The sorted `path<TAB>object-id` lines for every probe (plus `extra`) the
 * tree at `rev` holds; nothing for the ones it does not. A directory probe
 * renders as its tree object, so any change under it moves the result.
 */
export async function probeManifest(
  exec: Exec,
  root: string,
  rev: string | undefined,
  extra: readonly string[] = [],
): Promise<string[]> {
  if (rev === undefined) return [];
  const probes = [...new Set([...SETUP_PROBES, ...extra])].sort();
  const output = await git(exec, root, [
    "ls-tree",
    "-z",
    "--full-tree",
    rev,
    "--",
    ...probes,
  ]);
  return output
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const oid = entry.slice(0, tab).split(" ")[2];
      return `${entry.slice(tab + 1)}\t${oid}`;
    })
    .sort();
}

/**
 * What a check that reads only `paths` depends on at `rev`, as one digest:
 * the mode, type and object id that commit's tree holds at each of `paths`
 * and at each of `CHECK_PROBES`. A directory counts as its tree object, so a
 * change of content, mode or type anywhere under it moves the digest, and so
 * does a probe that appears or goes away.
 *
 * Two commits with the same digest hold the same inputs, and the caller may
 * then leave the check out. So it throws wherever it cannot be sure: git
 * failed or was cut off, no path was given, or the tree lacks one of `paths`.
 * A thrown error can never compare as equal.
 */
export async function checkInputs(
  exec: Exec,
  root: string,
  rev: string,
  paths: readonly string[],
): Promise<string> {
  if (paths.length === 0) throw new Error("a check's inputs need a path");
  const held = new Map<string, string>();
  // Given a path and one inside it (`art` and `art/tests`), ls-tree prints
  // what the outer one holds in place of its own entry. So each round asks
  // only for paths none of which lies inside another of the round.
  let rest = [...new Set([...CHECK_PROBES, ...paths])];
  while (rest.length > 0) {
    const round = rest.filter(
      (file) => !rest.some((other) => file.startsWith(`${other}/`)),
    );
    // A path may be no pathspec at all: `:x` is magic unless taken literally.
    const result = await exec.exec(
      "git",
      [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        "--full-tree",
        rev,
        "--",
        ...round,
      ],
      { cwd: root },
    );
    if (result.code !== 0 || result.killed || result.truncated)
      throw new Error(
        `git ls-tree ${rev} failed (exit ${result.code}): ${result.stderr.trim()}`,
      );
    // A listing that does not end where an entry ends was cut off, and an
    // entry that is not of a path asked for is not understood: a path with a
    // trailing slash lists what it holds, which is no entry of its own.
    if (result.stdout !== "" && !result.stdout.endsWith("\0"))
      throw new Error(`git ls-tree ${rev} was cut off`);
    for (const entry of result.stdout.split("\0").slice(0, -1)) {
      const match =
        /^(\d{6} (?:blob|tree|commit) [0-9a-f]{40,64})\t([\s\S]+)$/.exec(entry);
      if (match === null || !round.includes(match[2]))
        throw new Error(`git ls-tree ${rev} gave an entry not asked for`);
      held.set(match[2], match[1]);
    }
    rest = rest.filter((file) => !round.includes(file));
  }
  const absent = paths.filter((file) => !held.has(file));
  if (absent.length > 0)
    throw new Error(`${rev} does not hold ${absent.join(", ")}`);
  return createHash("sha256")
    .update(JSON.stringify([...held].sort(([a], [b]) => (a < b ? -1 : 1))))
    .digest("hex");
}

/**
 * `git hash-object --stdin` over the manifest, computed here because exec
 * has no stdin: the blob id in the repository's object format, over the
 * same bytes the plugin's `awk | sort | git hash-object` pipeline hashes.
 */
export async function fingerprint(
  exec: Exec,
  root: string,
  manifest: readonly string[],
): Promise<string> {
  const format = (
    await exec.exec("git", ["rev-parse", "--show-object-format"], {
      cwd: root,
    })
  ).stdout.trim();
  const body = Buffer.from(
    manifest.map((line) => `${line}\n`).join(""),
    "utf8",
  );
  return createHash(format === "sha256" ? "sha256" : "sha1")
    .update(`blob ${body.length}\0`)
    .update(body)
    .digest("hex");
}

/**
 * Whether `file` is Markdown, by its name. What a file was made from never
 * goes out of date by one: the setup agent reads the README, and its next
 * typo says nothing about how a worktree is set up.
 */
export const isMarkdown = (file: string): boolean => /\.md$/i.test(file);

/**
 * The directories among `paths` at `rev`, each with a digest of everything in
 * it but Markdown, null when that is nothing. Whether there is any Markdown
 * makes no difference to the digest.
 */
export async function directoryDigests(
  exec: Exec,
  root: string,
  rev: string | undefined,
  paths: readonly string[],
): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  if (rev === undefined || paths.length === 0) return found;
  const entries = (
    await git(exec, root, [
      "--literal-pathspecs",
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      rev,
      "--",
      ...paths,
    ])
  )
    .split("\0")
    .filter((entry) => entry !== "");
  const nameOf = (entry: string) => entry.slice(entry.indexOf("\t") + 1);
  for (const directory of paths) {
    // As it was named, which may be with a slash at its end.
    const prefix = `${directory.replace(/\/+$/, "")}/`;
    const inside = entries.filter((entry) => nameOf(entry).startsWith(prefix));
    if (inside.length === 0) continue;
    const rest = inside.filter((entry) => !isMarkdown(nameOf(entry)));
    found.set(
      directory,
      rest.length === 0
        ? null
        : createHash("sha256").update(rest.join("\0")).digest("hex"),
    );
  }
  return found;
}

/**
 * Whether what is at `file` moved from the object `was` to `is` by Markdown
 * alone: it is Markdown itself, or a directory in which nothing else changed.
 * An object that git no longer has, or no directory, is no yes.
 */
async function movedByMarkdown(
  exec: Exec,
  root: string,
  file: string,
  was: string | undefined,
  is: string | undefined,
): Promise<boolean> {
  if (isMarkdown(file)) return true;
  const trees = [was, is].filter((oid) => oid !== undefined);
  const moved = await exec.exec(
    "git",
    trees.length === 2
      ? ["diff-tree", "-r", "-z", "--name-only", "--no-renames", ...trees]
      : ["ls-tree", "-r", "-z", "--name-only", "--full-tree", ...trees],
    { cwd: root },
  );
  return (
    moved.code === 0 &&
    moved.stdout.split("\0").every((one) => one === "" || isMarkdown(one))
  );
}

/** The paths the header's `derived-from` names; `-` names none. */
export function sourcePaths(derivedFrom: string | undefined): string[] {
  if (derivedFrom === undefined || derivedFrom === "-") return [];
  return derivedFrom.split(/\s+/).filter((entry) => entry !== "");
}

/** What is known of an installed script beside its state. */
interface Edited {
  /**
   * Whether its body is another than the one that was tested as the header
   * says. Absent when nobody knows: that is never "no".
   */
  edited?: boolean;
}

/** Whether the installed script matches the repo's provisioning inputs at the trunk tip. */
export type SetupStatus =
  | { state: "absent" }
  | { state: "unstamped"; lines: number }
  | ({
      state: "current";
      fingerprint: string;
      header: SetupHeader;
      lines: number;
    } & Edited)
  | ({
      state: "drifted";
      /** The fingerprint the header recorded. */
      fingerprint: string;
      /** What the trunk tip has now, Markdown aside: another once anything else moves. */
      current: string;
      /** Probed paths whose object id or existence moved, but for those that Markdown alone moved. */
      changed: string[];
      header: SetupHeader;
      lines: number;
    } & Edited);

function bodyLines(text: string): number {
  return scriptBody(text)
    .split("\n")
    .filter((line) => line.trim() !== "").length;
}

/**
 * Read-only and fast: whether `.orca/setup` exists, carries provenance,
 * and still matches the repository's provisioning inputs at `trunk` (the
 * bare repository's default branch when omitted). Drift names each probed
 * path whose object id or existence moved. A change of Markdown is none: a
 * header from before `derived-from` left it out may still name it.
 *
 * `stamped` is the whole script as Orca last wrote it, by which an edit since
 * is known. Without it, or when it is of another install, nothing is said.
 */
export async function setupStatus(
  exec: Exec,
  root: string,
  trunk?: string,
  stamped?: string,
): Promise<SetupStatus> {
  let text: string;
  try {
    text = fs.readFileSync(setupFile(root), "utf8");
  } catch {
    return { state: "absent" };
  }
  const header = parseHeader(text);
  const lines = bodyLines(text);
  if (!isStamped(header) || header.fingerprint === undefined)
    return { state: "unstamped", lines };
  const known = {
    header,
    lines,
    ...(stamped !== undefined && stampedAlike(text, stamped)
      ? { edited: splitSetup(text).body !== splitSetup(stamped).body }
      : {}),
  };
  const rev = await resolveTrunk(exec, root, trunk);
  const manifest = await probeManifest(
    exec,
    root,
    rev,
    sourcePaths(header.derivedFrom),
  );
  const current = await fingerprint(exec, root, manifest);
  if (current === header.fingerprint)
    return { state: "current", fingerprint: current, ...known };
  // The recorded values are 12-character prefixes; compare like for like. An
  // entry ends with its value, since a name may have spaces.
  const recorded = new Map(
    [
      ...(header.inspected ?? "").matchAll(/(\S.*?)=([0-9a-f]{12})(?=\s|$)/g),
    ].map(([, file, oid]) => [file, oid] as const),
  );
  const now = new Map(
    manifest.map((line) => {
      const [file, oid] = line.split("\t");
      return [file, oid.slice(0, 12)] as const;
    }),
  );
  const moved = [...new Set([...recorded.keys(), ...now.keys()])]
    .filter((file) => recorded.get(file) !== now.get(file))
    .sort();
  const changed: string[] = [];
  for (const file of moved)
    if (
      !(await movedByMarkdown(
        exec,
        root,
        file,
        recorded.get(file),
        now.get(file),
      ))
    )
      changed.push(file);
  if (moved.length > 0 && changed.length === 0)
    return { state: "current", fingerprint: header.fingerprint, ...known };
  // A digest of its own, since the plugin's fingerprint counts Markdown.
  const directories = await directoryDigests(
    exec,
    root,
    rev,
    manifest.map((line) => line.split("\t")[0]),
  );
  const settled = manifest.flatMap((line) => {
    const [file] = line.split("\t");
    const rest = directories.get(file);
    if (isMarkdown(file) || rest === null) return [];
    return [rest === undefined ? line : `${file}\t${rest}`];
  });
  return {
    state: "drifted",
    fingerprint: header.fingerprint,
    current: await fingerprint(exec, root, settled),
    changed,
    ...known,
  };
}

// ---- install -------------------------------------------------------------

export interface InstallOptions {
  /** Repository paths the candidate was derived from; they join the fingerprint, Markdown aside. */
  sources: readonly string[];
  /** One line recording the verification, e.g. `rc=0 check_rc=0 seconds=94 check="bun run ci"`. */
  verified?: string;
  trunk?: string;
  /** The date written into `verified:`; today when omitted. */
  date?: Date;
  /**
   * Called with the whole file right before it is put in its place, with
   * nothing awaited between the two: it throws to keep what is there.
   */
  before?: (text: string) => void;
}

/** The provenance of a script that is put in place now, as its header's lines by their fields. */
async function provenance(
  exec: Exec,
  root: string,
  options: InstallOptions,
): Promise<{ print: string; lines: Map<string, string> }> {
  // Left out here, and not by the fingerprint, which the plugin computes too.
  const sources = options.sources.filter((source) => !isMarkdown(source));
  for (const source of sources) {
    if (/\s/.test(source))
      throw new Error(`source paths may not contain whitespace: "${source}"`);
  }
  const verified = options.verified ?? "-";
  if (verified.includes("\n"))
    throw new Error("the verification record must be a single line");
  const rev = await resolveTrunk(exec, root, options.trunk);
  const manifest = await probeManifest(exec, root, rev, sources);
  const print = await fingerprint(exec, root, manifest);
  const inspected = manifest
    .map((line) => {
      const [file, oid] = line.split("\t");
      return `${file}=${oid.slice(0, 12)}`;
    })
    .join(" ");
  const date = (options.date ?? new Date()).toISOString().slice(0, 10);
  return {
    print,
    lines: new Map(
      Object.entries({
        "derived-from": sources.join(" ") || "-",
        fingerprint: print,
        inspected: inspected || "-",
        verified: `${date} ${verified}`,
      }).map(([field, value]) => [field, `# ${field}: ${value}`]),
    ),
  };
}

/** The head of a script that Orca installs. */
const freshHead = (
  lines: ReadonlyMap<string, string>,
  shebang = "#!/usr/bin/env bash",
): string =>
  [
    shebang,
    "# orca setup — provisions a fresh worktree; run by Orca on every arrival.",
    "# Machine-local, never committed. The body is yours to edit. The provenance",
    "# lines below are Orca's: by them it tells when the script goes out of date and",
    "# what you changed. /health setup tests the script again and writes them anew.",
    ...lines.values(),
    "",
    "",
  ].join("\n");

/** A candidate as it is installed: without a shebang of its own, and ending with its last line. */
export function candidateBody(candidate: string): string {
  // A candidate carrying its own shebang would leave a stray
  // interpreter line in the middle of the file.
  const body = candidate.replace(/^#![^\n]*\n?/, "");
  return body.endsWith("\n") ? body : `${body}\n`;
}

/**
 * Writes `candidate` to `<root>/.orca/setup` behind a fresh provenance
 * header: with `restampSetup` the only writer of that header. Refuses an
 * empty candidate or one `bash -n` rejects. The file is composed beside the
 * target and renamed over it, so a concurrent run never sees half a script.
 * Returns the fingerprint written.
 */
export async function installSetup(
  exec: Exec,
  root: string,
  candidate: string,
  options: InstallOptions,
): Promise<string> {
  if (candidate.trim() === "") throw new Error("the candidate is empty");
  const directory = path.join(root, ".orca");
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.setup.${randomUUID()}`);
  try {
    const body = candidateBody(candidate);
    fs.writeFileSync(temporary, body);
    const syntax = await exec.exec("bash", ["-n", temporary], {
      cwd: directory,
    });
    if (syntax.code !== 0)
      throw new Error(
        `the candidate is not valid bash: ${syntax.stderr.trim()}`,
      );
    const { print, lines } = await provenance(exec, root, options);
    const text = `${freshHead(lines)}${body}`;
    fs.writeFileSync(temporary, text);
    options.before?.(text);
    fs.renameSync(temporary, setupFile(root));
    return print;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Writes the installed script `installed` again with new provenance and
 * nothing else changed: its body to the byte, and whatever else is in its
 * head. A script without a head gets a fresh one under its own shebang.
 * `options.before` has to look whether the file is still `installed`, to the
 * byte: nothing here does. A link is refused, since where it leads is
 * somebody's file.
 */
export async function restampSetup(
  exec: Exec,
  root: string,
  installed: string,
  options: InstallOptions,
): Promise<void> {
  const { lines } = await provenance(exec, root, options);
  const { head, body } = splitSetup(installed);
  let stamped = freshHead(lines, /^#![^\n]*/.exec(installed)?.[0]);
  if (head !== "") {
    const left = new Map(lines);
    const written: string[] = [];
    let end = 0;
    for (const line of head.split("\n")) {
      const field = PROVENANCE.exec(line)?.[1] ?? "";
      const fresh = left.get(field);
      written.push(fresh ?? line);
      if (fresh === undefined) continue;
      left.delete(field);
      end = written.length;
    }
    // A field that somebody took out goes with the others.
    written.splice(end, 0, ...left.values());
    stamped = written.join("\n");
  }
  const target = setupFile(root);
  const there = fs.lstatSync(target);
  if (!there.isFile())
    throw new Error(`${target} is a link, which is not written`);
  const temporary = path.join(path.dirname(target), `.setup.${randomUUID()}`);
  const text = `${stamped}${body}`;
  try {
    fs.writeFileSync(temporary, text);
    fs.chmodSync(temporary, there.mode & 0o777);
    options.before?.(text);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
