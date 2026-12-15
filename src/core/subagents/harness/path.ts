/** Looks an executable up the way a shell would, without running anything. */
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The executable file `name` resolves to in `env.PATH`'s directories, if
 * any, as an absolute path. A relative `PATH` entry is resolved here, once,
 * against this process's directory: whoever checks the file and whoever
 * starts it, from another directory, then mean the same one.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const names =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map((ext) => name + ext)
      : [name];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    for (const candidate of names) {
      try {
        const file = path.resolve(dir, candidate);
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return file;
      } catch {}
    }
  }
  return undefined;
}
