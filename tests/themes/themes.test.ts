/**
 * Every theme this package ships must load in pi: pi validates a theme file
 * against its strict schema and drops the whole theme on any error, a key
 * pi does not define included. The schema is the one the installed pi
 * publishes, so bumping the pi dev dependency re-checks every theme.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const THEMES = path.join(ROOT, "themes");
const SCHEMA = path.join(
  ROOT,
  "node_modules/@earendil-works/pi-coding-agent/schemas/theme.schema.json",
);

const validator = Compile(JSON.parse(fs.readFileSync(SCHEMA, "utf8")));
const files = fs.readdirSync(THEMES).filter((file) => file.endsWith(".json"));

describe("shipped themes", () => {
  it("ships at least one theme", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)("%s passes pi's theme schema", (file) => {
    const theme: unknown = JSON.parse(
      fs.readFileSync(path.join(THEMES, file), "utf8"),
    );
    const errors = [...validator.Errors(theme)].map(
      (error) => `${error.instancePath || "/"}: ${error.message}`,
    );
    expect(errors).toEqual([]);
  });

  it.each(files)("%s is named after its file", (file) => {
    const theme = JSON.parse(fs.readFileSync(path.join(THEMES, file), "utf8"));
    expect(theme.name).toBe(path.basename(file, ".json"));
  });
});
