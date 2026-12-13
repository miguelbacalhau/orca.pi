import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireOwnership,
  ExecutionScope,
  scopedExec,
} from "../../src/core/execution/api.ts";

export async function runExecutionDemo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "orca-execution-"));
  const owner = acquireOwnership(path.join(cwd, "executor.lock"));
  const scope = new ExecutionScope();
  try {
    const result = await scopedExec(scope)("git", ["init", "--quiet"], { cwd });
    if (result.code !== 0) throw new Error(result.stderr);
    return { created: fs.existsSync(path.join(cwd, ".git")), owned: true };
  } finally {
    scope.close();
    await scope.drain();
    owner.release();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
