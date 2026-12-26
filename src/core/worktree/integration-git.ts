import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";
import {
  conflictedPaths,
  createWorktree,
  DURABLE_ARGS,
  durableGit,
  GitError,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
  type WorktreeCheckout,
} from "./git.ts";

/**
 * Low-level Git operations for verified integration, independent of any
 * session. Every command is durable (`DURABLE_ARGS`). `run` refuses `git
 * worktree`: checkouts are created, removed, and pruned through the typed
 * operations, which serialize registry changes per repository.
 */
export function integrationGit(exec: Exec, cwd: string) {
  const run = async (args: string[], directory = cwd): Promise<string> => {
    if (args[0] === "worktree")
      throw new Error(
        "git worktree goes through createWorktree, removeWorktree, or pruneWorktrees",
      );
    return durableGit(exec, directory, args);
  };
  let commonDir: Promise<string> | undefined;
  /** The realpath'd common dir: where registry changes run, and what serializes them. */
  const repository = (): Promise<string> => {
    commonDir ??= run(["rev-parse", "--git-common-dir"]).then((dir) =>
      fs.realpathSync(path.resolve(cwd, dir)),
    );
    return commonDir;
  };
  return {
    run,
    repository,
    async createWorktree(checkout: WorktreeCheckout) {
      await createWorktree(exec, await repository(), checkout);
    },
    async removeWorktree(
      directory: string,
      opts: { force?: boolean | "locked" } = {},
    ) {
      await removeWorktree(exec, await repository(), directory, opts);
    },
    async pruneWorktrees() {
      await pruneWorktrees(exec, await repository());
    },
    /**
     * `git merge --no-commit --no-ff <source>` in `directory`, leaving the
     * merge in progress for whoever resolves it; the conflicted paths, none
     * when it merged cleanly. Any other failure throws.
     */
    async startMerge(directory: string, source: string): Promise<string[]> {
      const args = ["merge", "--no-commit", "--no-ff", source];
      const result = await exec.exec("git", [...DURABLE_ARGS, ...args], {
        cwd: directory,
      });
      if (result.code === 0) return [];
      const conflicts = await conflictedPaths(exec, directory);
      if (conflicts.length > 0) return conflicts;
      throw new GitError(args, result);
    },
    resolve(ref: string) {
      return run([
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${ref}^{commit}`,
      ]);
    },
    tree(commit: string) {
      return run(["rev-parse", "--verify", `${commit}^{tree}`]);
    },
    /** Every registered checkout, as git lists them now. */
    async worktrees() {
      return listWorktrees(exec, await repository());
    },
    /** Whether `directory` is a registered worktree, its directory there or not. */
    async registered(directory: string) {
      const real = (target: string) => {
        const parent = path.dirname(path.resolve(target));
        try {
          return path.join(fs.realpathSync(parent), path.basename(target));
        } catch {
          return path.resolve(target);
        }
      };
      const entries = await listWorktrees(exec, await repository());
      return entries.some((entry) => real(entry.path) === real(directory));
    },
    async occupied(ref: string) {
      const entries = await listWorktrees(exec, await repository());
      return entries.some(
        (entry) =>
          entry.branch !== undefined && `refs/heads/${entry.branch}` === ref,
      );
    },
    async clean(directory: string) {
      return (
        (await run(
          ["status", "--porcelain", "--untracked-files=all"],
          directory,
        )) === ""
      );
    },
    /** Fingerprint a writer's partial work without touching the index. */
    async workDigest(directory: string): Promise<string> {
      const hash = createHash("sha256");
      const paths = await run(
        ["ls-files", "--others", "--exclude-standard", "-z"],
        directory,
      );
      hash.update(
        JSON.stringify([
          await run(["rev-parse", "HEAD"], directory),
          await run(["ls-files", "--stage", "-z"], directory),
          await run(
            [
              "diff",
              "--binary",
              "--no-ext-diff",
              "--no-textconv",
              "HEAD",
              "--",
            ],
            directory,
          ),
          paths,
        ]),
      );
      for (const name of paths.split("\0").filter(Boolean)) {
        const file = path.join(directory, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() && !stat.isSymbolicLink())
          throw new Error(`Inspect unexpected path ${name} before resuming`);
        hash.update(JSON.stringify([name, stat.mode, stat.size]));
        hash.update(
          stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file),
        );
      }
      return hash.digest("hex");
    },
    async trackedDigest(directory: string): Promise<string> {
      // One listing holds both what `ls-files --stage -z` and what
      // `ls-files -v -z` print, which the digest is made of: each entry is
      // the flag letter, a space, and the staged entry.
      const listing = await run(["ls-files", "-v", "--stage", "-z"], directory);
      const digest = createHash("sha256");
      const entries: string[] = [];
      let flags = "";
      for (const flagged of listing.split("\0").filter(Boolean)) {
        const entry = flagged.slice(flagged.indexOf(" ") + 1);
        entries.push(entry);
        flags += `${flagged.slice(0, flagged.indexOf(" "))} ${entry.slice(entry.indexOf("\t") + 1)}\0`;
      }
      digest.update(flags);
      for (const entry of entries) {
        const separator = entry.indexOf("\t");
        const filename = entry.slice(separator + 1);
        const file = path.join(directory, filename);
        const stat = fs.lstatSync(file);
        // Gitlinks need a separate recursive verification contract. Refuse them
        // rather than treating an uninitialized directory as verified contents.
        if (!stat.isFile() && !stat.isSymbolicLink())
          throw new Error(
            "candidate contains an unsupported tracked file type",
          );
        const bytes = stat.isSymbolicLink()
          ? fs.readlinkSync(file, { encoding: "buffer" })
          : fs.readFileSync(file);
        digest.update(JSON.stringify([entry, stat.mode & 0o111, bytes.length]));
        digest.update(bytes);
      }
      return digest.digest("hex");
    },
    async candidateMatches(
      directory: string,
      commit: string,
      tree: string,
      trackedDigest?: string,
    ) {
      if ((await run(["rev-parse", "HEAD"], directory)) !== commit)
        return false;
      if ((await run(["write-tree"], directory)) !== tree) return false;
      if (!(await this.clean(directory))) return false;
      if (
        trackedDigest !== undefined &&
        (await this.trackedDigest(directory)) !== trackedDigest
      )
        return false;
      for (const marker of [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
      ]) {
        const file = await run(["rev-parse", "--git-path", marker], directory);
        if (fs.existsSync(path.resolve(directory, file))) return false;
      }
      return true;
    },
    async prepare(directory: string, expected: string, source: string) {
      await createWorktree(exec, await repository(), {
        path: directory,
        detach: true,
        commit: expected,
      });
      const result = await exec.exec(
        "git",
        [
          ...DURABLE_ARGS,
          "-c",
          "user.name=Orca integration",
          "-c",
          "user.email=orca@localhost",
          "-c",
          "commit.gpgSign=false",
          "merge",
          "--no-ff",
          "--no-edit",
          source,
        ],
        { cwd: directory },
      );
      if (result.code !== 0) {
        const conflicts = await conflictedPaths(exec, directory);
        if (conflicts.length > 0)
          return { status: "conflict" as const, conflicts };
        throw new Error(`candidate merge failed: ${result.stderr}`);
      }
      return {
        status: "prepared" as const,
        commit: await run(["rev-parse", "HEAD"], directory),
      };
    },
    async retain(ref: string, commit: string) {
      await run(["update-ref", ref, commit, ""]);
    },
    /** Git owns the ref lock and performs the expected-value test within it. */
    async publish(
      ref: string,
      commit: string,
      expected: string,
    ): Promise<boolean> {
      const result = await exec.exec(
        "git",
        [...DURABLE_ARGS, "update-ref", "--no-deref", ref, commit, expected],
        { cwd },
      );
      if (result.code === 0) return true;
      const actual = await this.resolve(ref);
      if (actual !== expected) return false;
      throw new Error(`conditional publication failed: ${result.stderr}`);
    },
    /**
     * Throws away an interrupted preparation's scratch candidate: its
     * worktree, forced, and its retained ref. Idempotent, so a crash part
     * way through just discards again.
     */
    async discardCandidate(directory: string, ref: string) {
      if (fs.existsSync(directory)) {
        await this.removeWorktree(directory, { force: true }).catch(() => {});
        // A crash inside `worktree add` can leave a directory git never registered.
        fs.rmSync(directory, { recursive: true, force: true });
      }
      await this.pruneWorktrees();
      if (
        (await run(["rev-parse", "--verify", "--quiet", ref]).catch(
          () => "",
        )) !== ""
      )
        await run(["update-ref", "-d", ref]);
    },
    async removeCandidate(directory: string, ref: string, commit: string) {
      // Never force-remove a checkout that a check or a person modified.
      await this.removeWorktree(directory);
      await run(["update-ref", "-d", ref, commit]);
    },
  };
}
