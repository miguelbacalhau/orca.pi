import {
  type Exec,
  ExecutionScope,
  scopedExec,
} from "../../../src/core/execution/api.ts";
import { SyncRunner } from "../../../src/workflows/orca/objective-sync.ts";

/** Another Pi that syncs an objective, for a test that kills it. */
const [repo, key] = process.argv.slice(2);
const exec: Exec = { exec: scopedExec(new ExecutionScope()) };
const run = { exec, repo: JSON.parse(repo), scopes: new Set() };
await new SyncRunner().run(run as never, key);
