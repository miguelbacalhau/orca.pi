import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec } from "../execution/api.ts";

// Git can enumerate another worktree before its commondir file is initialized.
// Serialize registry reads/mutations from integration clients in this process.
const worktreeOperations = new Map<string, Promise<string>>();

/** Low-level Git operations for verified integration, independent of the session store. */
export function integrationGit(exec: Exec, cwd: string) {
  // Retained commits and refs must survive a successful durability boundary.
  const durableArgs = ["-c", "core.fsync=all", "-c", "core.fsyncMethod=fsync"];
  const execute = async (
    args: string[],
    directory: string,
  ): Promise<string> => {
    const result = await exec.exec("git", [...durableArgs, ...args], {
      cwd: directory,
    });
    if (result.code !== 0)
      throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  const run = async (args: string[], directory = cwd): Promise<string> => {
    if (args[0] !== "worktree") return execute(args, directory);
    const repository = fs.realpathSync(
      path.resolve(
        directory,
        await execute(["rev-parse", "--git-common-dir"], directory),
      ),
    );
    const previous = worktreeOperations.get(repository) ?? Promise.resolve("");
    const operation = previous
      .catch(() => "")
      .then(() => execute(args, directory));
    worktreeOperations.set(repository, operation);
    try {
      return await operation;
    } finally {
      if (worktreeOperations.get(repository) === operation)
        worktreeOperations.delete(repository);
    }
  };
  return {
    run,
    async repository() {
      return fs.realpathSync(
        path.resolve(cwd, await run(["rev-parse", "--git-common-dir"])),
      );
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
    async occupied(ref: string) {
      const output = await run(["worktree", "list", "--porcelain"]);
      return output.split("\n").includes(`branch ${ref}`);
    },
    async clean(directory: string) {
      return (
        (await run(
          ["status", "--porcelain", "--untracked-files=all"],
          directory,
        )) === ""
      );
    },
    async trackedDigest(directory: string): Promise<string> {
      const entries = await run(["ls-files", "--stage", "-z"], directory);
      const digest = createHash("sha256");
      digest.update(await run(["ls-files", "-v", "-z"], directory));
      for (const entry of entries.split("\0").filter(Boolean)) {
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
      await run(["worktree", "add", "--detach", directory, expected]);
      const result = await exec.exec(
        "git",
        [
          ...durableArgs,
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
        const conflicts = await run(
          ["diff", "--name-only", "--diff-filter=U"],
          directory,
        );
        if (conflicts)
          return {
            status: "conflict" as const,
            conflicts: conflicts.split("\n"),
          };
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
        [...durableArgs, "update-ref", "--no-deref", ref, commit, expected],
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
        await run(["worktree", "remove", "--force", directory]).catch(() => "");
        // A crash inside `worktree add` can leave a directory git never registered.
        fs.rmSync(directory, { recursive: true, force: true });
      }
      await run(["worktree", "prune"]);
      if (
        (await run(["rev-parse", "--verify", "--quiet", ref]).catch(
          () => "",
        )) !== ""
      )
        await run(["update-ref", "-d", ref]);
    },
    async removeCandidate(directory: string, ref: string, commit: string) {
      // Never force-remove a checkout that a check or a person modified.
      await run(["worktree", "remove", directory]);
      await run(["update-ref", "-d", ref, commit]);
    },
  };
}
