/**
 * Another process at the same repository, for `check-slot.test.ts`:
 * `hold` takes the slot and keeps it, `turns` takes it a few times and logs
 * when each turn began and ended, `config` writes settings one by one.
 */
import "../../setup.ts";
import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { setSetting } from "../../../src/core/menu/api.ts";
import { takeCheckSlot } from "../../../src/workflows/orca/check-slot.ts";
import { configDirectory } from "../../../src/workflows/orca/config.ts";
import { repositoryAt } from "../../../src/workflows/orca/store.ts";

const [commonDir, what, who, file] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];
const repo = repositoryAt(commonDir);
const { signal } = new AbortController();
if (what === "hold") {
  await takeCheckSlot(repo, who, signal);
  process.stdout.write("held\n");
  await delay(600_000);
} else if (what === "turns")
  for (let turn = 0; turn < 3; turn++) {
    const release = await takeCheckSlot(repo, who, signal);
    fs.appendFileSync(file, `begin ${who}\n`);
    await delay(60);
    fs.appendFileSync(file, `end ${who}\n`);
    release();
  }
else
  for (let n = 0; n < 20; n++) {
    const key = `${who}.${n}`;
    const property = {
      ...{ key, label: key, default: "no" },
      options: ["no", "yes"].map((value) => ({ value, label: value })),
    };
    const directory = configDirectory(repo);
    setSetting(
      repo.root,
      { title: "", file, directory, properties: [property] },
      key,
      "yes",
    );
    await delay(5);
  }
