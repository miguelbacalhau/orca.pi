import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import type {
  Capability,
  CheckRollup,
  CheckRun,
  PullRequest,
  PullRequestDetail,
  RepoRef,
  ReviewSummary,
  ReviewThread,
  ThreadComment,
} from "./types.ts";

/**
 * Every `gh` call is capped: a hung round trip must never wedge a keystroke,
 * and every surface here can render without the answer.
 */
const TIMEOUT_MS = 8000;

/** Pushing is the one call that legitimately takes longer than a fetch. */
const PUSH_TIMEOUT_MS = 60000;

/**
 * How many open pull requests one index holds. A repository with more than
 * this has pull requests the index cannot see, which callers must not read
 * as "no pull request" — see `pullRequestsOn`.
 */
export const INDEX_LIMIT = 100;

/** Fields `gh pr list` must return for one index row. */
const PR_FIELDS = [
  "number",
  "title",
  "url",
  "headRefName",
  "headRefOid",
  "baseRefName",
  "isDraft",
  "isCrossRepository",
  "reviewDecision",
  "statusCheckRollup",
  "author",
  "updatedAt",
].join(",");

/**
 * One GraphQL call for a pull request's whole conversation, because
 * `gh pr view --json comments,reviews` cannot see review-thread resolution
 * state — which is the one thing the pane exists to show.
 */
const DETAIL_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    headRefOid
    reviewThreads(first:100){ pageInfo{ hasNextPage } nodes{ id path line isResolved isOutdated
      comments(first:50){ pageInfo{ hasNextPage } nodes{ author{login __typename} body createdAt url diffHunk } } } }
    reviews(first:50){ pageInfo{ hasNextPage } nodes{ author{login __typename} state body url } }
    comments(first:50){ pageInfo{ hasNextPage } nodes{ author{login __typename} body createdAt url } }
  } } }`;

/** Check states that make the whole rollup fail, whoever else passed. */
const FAILING_STATES = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);

/**
 * Check states that count as a pass. `SKIPPED` and `NEUTRAL` are here
 * deliberately: a job the workflow chose not to run is not a problem with
 * the branch, and treating it as one would make every conditional matrix
 * read as broken.
 *
 * There is no matching set of pending states, and that is the point: the
 * in-flight ones (`PENDING`, `QUEUED`, `IN_PROGRESS`, `EXPECTED`,
 * `WAITING`, `REQUESTED`) are the *default*, along with a missing verdict
 * and any state a newer GitHub invents. Only these two sets are ever
 * concluded from.
 */
const PASSING_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/**
 * `text` without the user and password of any URL in it: what git or gh
 * printed, or a command line, before it is shown, stored or given to a model.
 */
export function withoutCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1");
}

/**
 * A subprocess that failed in a way no caller expected, named with its
 * arguments and whatever it wrote to stderr. `pushBranch` throws it too:
 * it is this module's one `git` call, and a push failure reads the same way.
 */
class GhError extends Error {
  constructor(
    command: string,
    args: string[],
    result: { stderr: string; code: number },
  ) {
    const detail = result.stderr.trim();
    // Whatever a remote's address carried never leaves here with it.
    super(
      withoutCredentials(
        `${command} ${args.join(" ")} failed (exit ${result.code})${detail === "" ? "" : `: ${detail}`}`,
      ),
    );
    this.name = "GhError";
  }
}

/** Runs `gh` and returns trimmed stdout; throws on a non-zero exit. */
async function gh(
  exec: Exec,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const result = await exec.exec("gh", args, { timeout: TIMEOUT_MS, signal });
  if (result.code !== 0) {
    throw new GhError("gh", args, result);
  }
  return result.stdout.trim();
}

/** Runs `gh` and parses its stdout as JSON. */
async function ghJson(
  exec: Exec,
  args: string[],
  signal?: AbortSignal,
): Promise<unknown> {
  return JSON.parse(await gh(exec, args, signal));
}

// `gh --json` output is data from a server, so every field is read
// defensively: a missing or mistyped one degrades the row rather than
// throwing halfway through a render.
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function int(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A `statusCheckRollup` entry: a `CheckRun` node, or a `StatusContext` one. */
export interface RollupNode {
  /** `CheckRun`: `COMPLETED`, `IN_PROGRESS`, `QUEUED`, … */
  status?: string;
  /** `CheckRun`: the verdict, meaningful once `status` is `COMPLETED`. */
  conclusion?: string;
  /** `StatusContext`: the whole state in one field. */
  state?: string;
}

/** The one state a rollup node reports, whichever node type it is. */
function stateOf(node: RollupNode): string {
  if (node.state !== undefined) return node.state;
  if (node.status !== undefined && node.status !== "COMPLETED") {
    return node.status;
  }
  // A `COMPLETED` run whose conclusion is null or absent has reported no
  // verdict, which is emphatically not a passing one.
  return node.conclusion ?? "";
}

/** One node's verdict; anything unrecognized is unfinished, never a pass. */
function verdictOf(node: RollupNode): CheckRollup {
  const state = stateOf(node);
  if (FAILING_STATES.has(state)) return "failing";
  if (PASSING_STATES.has(state)) return "passing";
  return "pending";
}

/**
 * Folds a heterogeneous `statusCheckRollup` array to one verdict: any
 * failure fails the lot, then anything unfinished holds it at pending, an
 * empty array is `none`, and only an array of known passes passes.
 *
 * The asymmetry is the point. A missing conclusion, a state this code has
 * never heard of, or a run GitHub has not yet decided about all fold to
 * `pending`, because the glyph beside a branch is read as permission to
 * merge: "no verdict" must never render as a green tick. `SKIPPED` and
 * `NEUTRAL` are the deliberate exceptions — see `PASSING_STATES`.
 */
export function foldCheckRollup(nodes: readonly RollupNode[]): CheckRollup {
  if (nodes.length === 0) return "none";
  const verdicts = nodes.map(verdictOf);
  if (verdicts.includes("failing")) return "failing";
  if (verdicts.includes("pending")) return "pending";
  return "passing";
}

/**
 * One check's own verdict for the checks pane. Skipped and neutral runs
 * report as `none` here rather than as a pass: a row says what that run
 * did, where the rollup says whether the branch is safe.
 */
function checkState(state: string): CheckRollup {
  if (FAILING_STATES.has(state)) return "failing";
  if (state === "SUCCESS") return "passing";
  if (PASSING_STATES.has(state)) return "none";
  return "pending";
}

/** Host and path of a remote URL, in any of the three spellings git accepts. */
function splitRemote(url: string): { host: string; path: string } | undefined {
  if (url.includes("://")) {
    try {
      const parsed = new URL(url);
      // `hostname`, not `host`: an `ssh://git@host:22/o/n` remote must not
      // carry the SSH port into an API hostname or a `--repo` slug.
      return { host: parsed.hostname, path: parsed.pathname };
    } catch {
      return undefined;
    }
  }
  // scp-like: [user@]host:path, which is not a URL and never parses as one.
  const scp = /^(?:[^@\s]+@)?([^:\s]+):(.+)$/.exec(url);
  return scp === null ? undefined : { host: scp[1] ?? "", path: scp[2] ?? "" };
}

/**
 * The repository a remote URL names: `git@host:owner/name.git`,
 * `https://host/owner/name.git`, and `ssh://git@host/owner/name` all resolve.
 * Anything else — no remote, a local path, a URL with no owner — is
 * undefined, which is how a non-GitHub layout stays silent.
 */
export function parseRemoteUrl(url: string): RepoRef | undefined {
  const split = splitRemote(url.trim());
  if (split === undefined) return undefined;
  const segments = split.path.split("/").filter((segment) => segment !== "");
  if (segments.length !== 2) return undefined;
  const [owner, rawName] = segments;
  if (owner === undefined || rawName === undefined) return undefined;
  const name = rawName.replace(/\.git$/, "");
  const host = split.host.toLowerCase();
  if (host === "" || owner === "" || name === "") return undefined;
  return {
    host,
    owner,
    name,
    slug:
      host === "github.com" ? `${owner}/${name}` : `${host}/${owner}/${name}`,
  };
}

/**
 * The repository behind `origin`, read offline from the bare repo's shared
 * config so that every worktree, the bare root, and a detached checkout all
 * answer the same. Undefined when there is no `origin` or it does not parse.
 */
export async function resolveRepo(
  exec: Exec,
  commonDir: string,
): Promise<RepoRef | undefined> {
  const result = await exec.exec(
    "git",
    [
      "config",
      "--file",
      path.join(commonDir, "config"),
      "--get",
      "remote.origin.url",
    ],
    { cwd: commonDir },
  );
  return result.code === 0 ? parseRemoteUrl(result.stdout.trim()) : undefined;
}

/**
 * Whether this session can reach GitHub: `gh` installed, an `origin` that
 * parses, and an authenticated host. Every failure carries a reason a human
 * can act on, and none of them is an error — the caller degrades instead.
 */
export async function probe(
  exec: Exec,
  commonDir: string,
): Promise<Capability> {
  const version = await exec.exec("gh", ["--version"], {
    timeout: TIMEOUT_MS,
  });
  if (version.code !== 0) {
    return { kind: "unavailable", reason: "the gh CLI is not installed" };
  }
  const repo = await resolveRepo(exec, commonDir);
  if (repo === undefined) {
    return {
      kind: "unavailable",
      reason: "no GitHub origin remote for this repository",
    };
  }
  const auth = await exec.exec(
    "gh",
    ["auth", "status", "--hostname", repo.host],
    {
      timeout: TIMEOUT_MS,
    },
  );
  if (auth.code !== 0) {
    return {
      kind: "unavailable",
      reason: `gh is not authenticated for ${repo.host}`,
    };
  }
  return { kind: "ready", repo };
}

/** One index row from a `gh pr list` element. */
function toPullRequest(value: unknown): PullRequest {
  const raw = record(value);
  return {
    number: int(raw.number),
    title: text(raw.title),
    url: text(raw.url),
    branch: text(raw.headRefName),
    base: text(raw.baseRefName),
    headOid: text(raw.headRefOid),
    isDraft: raw.isDraft === true,
    reviewDecision: reviewDecisionOf(text(raw.reviewDecision)),
    checks: foldCheckRollup(list(raw.statusCheckRollup).map(record)),
    author: text(record(raw.author).login),
    updatedAt: text(raw.updatedAt),
  };
}

function reviewDecisionOf(raw: string): PullRequest["reviewDecision"] {
  switch (raw) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return undefined;
  }
}

/**
 * Every open pull request of `repo`, in one call — never one `gh pr view`
 * per worktree. Fork pull requests are dropped: their head branch lives in
 * another repository, so joining them to a local branch by name would put
 * somebody else's work on your row.
 */
export async function listOpenPullRequests(
  exec: Exec,
  repo: RepoRef,
  signal?: AbortSignal,
): Promise<PullRequest[]> {
  return readPrList(
    await ghJson(
      exec,
      [
        "pr",
        "list",
        "--repo",
        repo.slug,
        "--state",
        "open",
        "--limit",
        String(INDEX_LIMIT),
        "--json",
        PR_FIELDS,
      ],
      signal,
    ),
  );
}

/** How many pull requests of one branch are asked for: enough to see that there are several. */
const BRANCH_LIMIT = 10;

/**
 * The open pull requests whose head is `branch`, asked for by name. The
 * index is capped, so a repository busy enough to fill it can hide the very
 * branch the session is on, or one of two pull requests it has; this is the
 * targeted question that tells "no pull request" apart from "not on this
 * page", and one from several.
 */
export async function pullRequestsOn(
  exec: Exec,
  repo: RepoRef,
  branch: string,
  signal?: AbortSignal,
): Promise<PullRequest[]> {
  return readPrList(
    await ghJson(
      exec,
      [
        "pr",
        "list",
        "--repo",
        repo.slug,
        "--state",
        "open",
        "--head",
        branch,
        "--limit",
        String(BRANCH_LIMIT),
        "--json",
        PR_FIELDS,
      ],
      signal,
    ),
  ).filter((pr) => pr.branch === branch);
}

/**
 * Rows from a `gh pr list` payload, with fork pull requests dropped: their
 * head branch lives in another repository, so joining them to a local
 * branch by name would put somebody else's work on your row.
 *
 * A payload that is not an array is a failure, never an empty list. An
 * empty index is a load-bearing answer — it is what makes `/pr create`
 * offer to open one — so a truncated body, an error object, or a `gh` that
 * changed its output shape must not be able to masquerade as "this branch
 * has no pull request".
 */
function readPrList(payload: unknown): PullRequest[] {
  if (!Array.isArray(payload)) {
    throw new Error(
      `gh pr list returned ${payload === null ? "null" : typeof payload}, not a list of pull requests`,
    );
  }
  return payload
    .filter((entry) => record(entry).isCrossRepository !== true)
    .map(toPullRequest);
}

/** A login, with a deleted user reading as GitHub's own `ghost`. */
function authorOf(value: unknown): { author: string; isBot: boolean } {
  const raw = record(value);
  const login = text(raw.login);
  return {
    author: login === "" ? "ghost" : login,
    isBot: raw.__typename === "Bot" || login.endsWith("[bot]"),
  };
}

function toComment(value: unknown): ThreadComment {
  const raw = record(value);
  return {
    ...authorOf(raw.author),
    body: text(raw.body),
    createdAt: text(raw.createdAt),
    url: text(raw.url),
  };
}

function toThread(value: unknown): ReviewThread {
  const raw = record(value);
  const comments = list(record(raw.comments).nodes).map(toComment);
  const line = raw.line;
  return {
    id: text(raw.id),
    path: text(raw.path),
    line: typeof line === "number" ? line : undefined,
    isResolved: raw.isResolved === true,
    isOutdated: raw.isOutdated === true,
    diffHunk: text(record(list(record(raw.comments).nodes)[0]).diffHunk),
    comments,
  };
}

function reviewStateOf(raw: string): ReviewSummary["state"] {
  switch (raw) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "DISMISSED":
      return "dismissed";
    case "PENDING":
      return "pending";
    default:
      return "commented";
  }
}

function toReview(value: unknown): ReviewSummary {
  const raw = record(value);
  return {
    ...authorOf(raw.author),
    state: reviewStateOf(text(raw.state)),
    body: text(raw.body),
    url: text(raw.url),
  };
}

/**
 * One pull request's review threads, reviews, and conversation, or
 * undefined when the repository or the pull request does not resolve.
 * `checks` is left empty here — it comes from `gh pr checks`, which reports
 * per-run detail the GraphQL rollup does not.
 *
 * Undefined rather than an empty detail on purpose: a deleted, moved, or
 * unreadable pull request would otherwise render as a pull request with no
 * discussion, which is a different and much more reassuring claim than the
 * truth.
 */
export async function fetchDetail(
  exec: Exec,
  repo: RepoRef,
  number: number,
  signal?: AbortSignal,
): Promise<PullRequestDetail | undefined> {
  const payload = await ghJson(
    exec,
    [
      "api",
      "graphql",
      "--hostname",
      repo.host,
      "-f",
      `query=${DETAIL_QUERY}`,
      "-F",
      `owner=${repo.owner}`,
      "-F",
      `name=${repo.name}`,
      "-F",
      `number=${number}`,
    ],
    signal,
  );
  const raw = record(record(record(payload).data).repository).pullRequest;
  if (record(raw).headRefOid === undefined) return undefined;
  const pr = record(raw);
  const threads = list(record(pr.reviewThreads).nodes).map(toThread);
  return {
    number,
    headOid: text(pr.headRefOid),
    threads,
    reviews: list(record(pr.reviews).nodes).map(toReview),
    conversation: list(record(pr.comments).nodes).map(toComment),
    checks: [],
    // One page of each connection is fetched, which is enough for every
    // pull request anybody reviews by hand. Saying so is what keeps a
    // partial view from reading as a complete one.
    truncated:
      hasNextPage(pr.reviewThreads) ||
      hasNextPage(pr.reviews) ||
      hasNextPage(pr.comments) ||
      list(record(pr.reviewThreads).nodes).some((node) =>
        hasNextPage(record(node).comments),
      ),
    fetchedAt: Date.now(),
  };
}

/** Whether a GraphQL connection said it has another page. */
function hasNextPage(connection: unknown): boolean {
  return record(record(connection).pageInfo).hasNextPage === true;
}

/**
 * Per-check detail for the checks pane. `gh pr checks` exits non-zero
 * whenever a check is failing or still running, which is exactly when the
 * pane is worth looking at, so a parseable body is success regardless of the
 * exit code; an unparseable one (no checks reported at all) is no checks.
 */
export async function listChecks(
  exec: Exec,
  repo: RepoRef,
  number: number,
  signal?: AbortSignal,
): Promise<CheckRun[]> {
  const result = await exec.exec(
    "gh",
    [
      "pr",
      "checks",
      String(number),
      "--repo",
      repo.slug,
      "--json",
      "name,state,link",
    ],
    { timeout: TIMEOUT_MS, signal },
  );
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return [];
  }
  return list(payload).map((entry) => {
    const raw = record(entry);
    const link = text(raw.link);
    return {
      name: text(raw.name),
      state: checkState(text(raw.state)),
      url: link === "" ? undefined : link,
    };
  });
}

/** The branch `gh pr create` would target by default. */
export async function defaultBranch(
  exec: Exec,
  repo: RepoRef,
): Promise<string> {
  const payload = await ghJson(exec, [
    "repo",
    "view",
    repo.slug,
    "--json",
    "defaultBranchRef",
  ]);
  return text(record(record(payload).defaultBranchRef).name);
}

/** What `createPullRequest` opens. */
export interface CreateOptions {
  /** The branch to open it from; it must already exist on `origin`. */
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

/** Opens a pull request and returns its URL, which `gh` prints on success. */
export async function createPullRequest(
  exec: Exec,
  repo: RepoRef,
  opts: CreateOptions,
): Promise<string> {
  const output = await gh(exec, [
    "pr",
    "create",
    "--repo",
    repo.slug,
    "--head",
    opts.head,
    "--base",
    opts.base,
    "--title",
    opts.title,
    "--body",
    opts.body,
    ...(opts.draft ? ["--draft"] : []),
  ]);
  const url = output
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("http"));
  return url ?? output;
}

/** Takes a draft pull request out of draft. */
export async function markReady(
  exec: Exec,
  repo: RepoRef,
  number: number,
): Promise<void> {
  await gh(exec, ["pr", "ready", String(number), "--repo", repo.slug]);
}

/** Opens a pull request in the browser, through `gh`'s own opener. */
export async function openInBrowser(
  exec: Exec,
  repo: RepoRef,
  number: number,
): Promise<void> {
  await gh(exec, ["pr", "view", String(number), "--repo", repo.slug, "--web"]);
}

/**
 * Pushes the commit `tip` to `branch` on origin, and no other: whatever the
 * branch came to hold since is not sent. By name, so that git resolves the
 * address once, by its own rules, and no address is in an argument or an
 * error. `git push -u` sets no upstream for a commit, so with `track` the
 * branch is pointed at what was pushed afterwards, as `-u` would have. It
 * is git rather than `gh`, and `/pr` needs it, so it lives here instead of
 * reaching into `core/worktree`.
 */
export async function pushBranch(
  exec: Exec,
  cwd: string,
  branch: string,
  tip: string,
  opts: { track?: boolean } = {},
): Promise<void> {
  const args = ["push", "origin", `${tip}:refs/heads/${branch}`];
  const result = await exec.exec("git", args, {
    cwd,
    timeout: PUSH_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    throw new GhError("git", args, result);
  }
  // The push went through: a branch that tracks nothing is no failure of it.
  if (opts.track)
    await exec.exec(
      "git",
      ["branch", `--set-upstream-to=origin/${branch}`, branch],
      { cwd },
    );
}

/**
 * Every repository a push to origin from `cwd` goes to, as git resolves it
 * now: `pushurl` where one is set, `insteadOf` applied. Asked afresh, since
 * a cached remote says nothing of where the next push lands. One that does
 * not parse is undefined. Only the repository is kept of an address, which
 * may hold a password.
 */
export async function pushDestinations(
  exec: Exec,
  cwd: string,
): Promise<(RepoRef | undefined)[]> {
  const args = ["remote", "get-url", "--push", "--all", "origin"];
  const result = await exec.exec("git", args, { cwd });
  if (result.code !== 0) throw new GhError("git", args, result);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map(parseRemoteUrl);
}

/**
 * The commit GitHub has for `branch` of `repo`: undefined when it says that
 * there is no such branch, and a throw when it does not say.
 */
export async function remoteHead(
  exec: Exec,
  repo: RepoRef,
  branch: string,
): Promise<string | undefined> {
  const args = [
    "api",
    ...(repo.host === "github.com" ? [] : ["--hostname", repo.host]),
    `repos/${repo.owner}/${repo.name}/git/ref/heads/${branch}`,
    "--jq",
    ".object.sha",
  ];
  const result = await exec.exec("gh", args, { timeout: TIMEOUT_MS });
  if (result.code === 0) return result.stdout.trim();
  if (/\b404\b/.test(result.stderr)) return undefined;
  throw new GhError("gh", args, result);
}

/** The commit GitHub has as the head of pull request `number` of `repo`. */
export async function pullRequestHead(
  exec: Exec,
  repo: RepoRef,
  number: number,
): Promise<string> {
  const output = await gh(exec, [
    "pr",
    "view",
    String(number),
    "--repo",
    repo.slug,
    "--json",
    "headRefOid",
  ]);
  return text(record(JSON.parse(output)).headRefOid);
}

/**
 * Commits on the checkout's `HEAD` that `base` does not have, and `-1` when
 * `base` is not a local object — a fetch behind, a force-push, a head that
 * was never pulled. Both answers gate a write; only `0` clears it.
 */
export async function countAhead(
  exec: Exec,
  cwd: string,
  base: string,
): Promise<number> {
  const result = await exec.exec(
    "git",
    ["rev-list", "--count", `${base}..HEAD`],
    { cwd },
  );
  if (result.code !== 0) return -1;
  const count = Number.parseInt(result.stdout.trim(), 10);
  return Number.isNaN(count) ? -1 : count;
}
