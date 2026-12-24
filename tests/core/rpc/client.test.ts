import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RpcChild,
  type RpcChildListener,
  type RpcRecord,
} from "../../../src/core/rpc/api.ts";

const dir = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "orca-rpc-")),
);
const children: RpcChild[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map((child) => child.stop(500)));
});

/** A child that is `script`, with `out` to write a record and `on` for what it reads. */
function start(script: string, listener: RpcChildListener = {}) {
  const child = new RpcChild({
    command: process.execPath,
    args: [
      "-e",
      `const out = (r) => process.stdout.write(typeof r === "string" ? r : JSON.stringify(r) + "\\n");
       const on = (f) => { let b = ""; process.stdin.on("data", (d) => { b += d; let i;
         while ((i = b.indexOf("\\n")) >= 0) { f(JSON.parse(b.slice(0, i))); b = b.slice(i + 1); } }); };
       ${script}`,
    ],
    cwd: dir,
    listener,
  });
  children.push(child);
  return child;
}
const ok = `const ok = (r, data) => out({ id: r.id, type: "response", command: r.type, success: true, data });`;

describe("RpcChild", () => {
  it("pairs responses with their requests, whatever their order", async () => {
    const child = start(
      `${ok} let first; on((r) => { if (!first) { first = r; return; } ok(r, "second"); ok(first, "first\\u2028"); });`,
    );
    const answers = [
      child.request({ type: "a" }),
      child.request({ type: "b" }),
    ];
    // A line separator inside a string ends no record.
    expect(await Promise.all(answers)).toEqual(["first\u2028", "second"]);
  });

  it("fails each slash command by its own error, however many run at once", async () => {
    const child = start(`${ok}
      const fail = (name) => out({ type: "extension_error", event: "command", extensionPath: "command:" + name, error: name + " broke" });
      const held = []; on((r) => { held.push(r); if (held.length < 3) return;
        fail("one"); fail("nobodys"); fail("two"); out({ type: "x" });
        for (const h of held.splice(0)) ok(h, { disposition: "handled" }); });`);
    const three = ["/one now", "/fine", "/two"];
    const results = async () =>
      (await Promise.allSettled(three.map((line) => child.prompt(line)))).map(
        (r) => (r.status === "fulfilled" ? r.value : r.reason.message),
      );
    expect(await results()).toEqual(["one broke", "handled", "two broke"]);
    // One nobody here asked for is not kept for a later run of that command.
    three[1] = "/nobodys";
    three[0] = "/a";
    three[2] = "/b";
    expect((await results())[1]).toBe("nobodys broke");
  });

  it("reports what is no record, and goes on", async () => {
    const problems: string[] = [];
    const records: RpcRecord[] = [];
    const child = start(
      `${ok} on((r) => { out("not json\\n"); out("7\\n"); out('{"id":"' + r.id + '","type":"response",\\n');
        out({ type: "response", success: false, error: "Failed to parse" }); out({ type: "after" }); });`,
      {
        problem: (message) => problems.push(message),
        record: (record) => {
          records.push(record);
          throw new Error("a listener's own");
        },
      },
    );
    // Whoever waits for a response that cannot be read is told.
    await expect(child.request({ type: "a" })).rejects.toThrow("malformed");
    await vi.waitFor(() => expect(records).toEqual([{ type: "after" }]));
    expect([...problems].sort()).toEqual([
      "Failed to parse",
      "The session wrote a malformed record: not json",
      expect.stringContaining("The session wrote a malformed record: {"),
      "The session wrote no record: 7",
    ]);
  });

  it("takes the queue out before it aborts", async () => {
    const child = start(
      `${ok} const seen = []; on((r) => { seen.push(r.type); ok(r, r.type === "clear_queue" ? { steering: ["x"], followUp: [] } : undefined); if (seen.length === 2) out({ type: "seen", seen }); });`,
      {
        record: (record) =>
          expect(record.seen).toEqual(["clear_queue", "abort"]),
      },
    );
    expect(await child.abort()).toEqual({ steering: ["x"], followUp: [] });
  });

  it("shows another extension's dialog by its own request, and lets go of all as the child ends", async () => {
    const child = start(
      `out({ type: "extension_ui_request", id: "q", method: "confirm", title: "Sure?" });
       on((r) => { if (r.type === "end") { console.error("no more"); process.exit(3); } });`,
    );
    await vi.waitFor(() => expect(child.questions).toHaveLength(1));
    expect(child.questions[0]).toMatchObject({
      request: "q",
      method: "confirm",
      record: { title: "Sure?" },
    });
    expect(() => child.answer("q", "Yes")).toThrow("Not an answer");
    await expect(child.request({ type: "end" })).rejects.toThrow(
      "The session ended with code 3: no more",
    );
    expect(child.questions).toEqual([]);
    expect(await child.exited).toMatchObject({ code: 3, how: "unexpected" });
    await expect(child.request({ type: "a" })).rejects.toThrow("code 3");
    expect(child.answer("q", true)).toBe(false);
  });

  it("answers an editor with its text", async () => {
    const child = start(
      `${ok} out({ type: "extension_ui_request", id: "e", method: "editor", title: "Notes", prefill: "a" });
       on((r) => { if (r.type === "extension_ui_response") out({ type: "got", value: r.value }); });`,
      { record: (record) => got.push(record) },
    );
    const got: RpcRecord[] = [];
    await vi.waitFor(() => expect(child.questions).toHaveLength(1));
    expect(child.questions[0].method).toBe("editor");
    expect(() => child.answer("e", true)).toThrow("Not an answer");
    expect(child.answer("e", "a\nb")).toBe(true);
    await vi.waitFor(() =>
      expect(got.at(-1)).toEqual({ type: "got", value: "a\nb" }),
    );
  });

  it("is killed in time even when the system does not list its processes", async () => {
    const ps = path.join(dir, "ps");
    fs.writeFileSync(ps, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
    const problems: string[] = [];
    const child = start(
      `${ok} on((r) => ok(r)); setInterval(() => {}, 1000);`,
      { problem: (message) => problems.push(message) },
    );
    await child.request({ type: "a" });
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    try {
      const at = Date.now();
      let ticks = 0;
      const ticking = setInterval(() => ticks++, 20);
      expect(await child.stop(50)).toMatchObject({ how: "killed" });
      clearInterval(ticking);
      expect(Date.now() - at).toBeLessThan(5000);
      expect(problems).toEqual([
        expect.stringContaining(
          "Commands the session had started may still run",
        ),
      ]);
      // The hub went on meanwhile.
      expect(ticks).toBeGreaterThan(5);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails as a request does when there is nothing to start", async () => {
    const child = new RpcChild({
      command: path.join(dir, "missing"),
      args: [],
      cwd: dir,
      listener: {},
    });
    await expect(child.request({ type: "a" })).rejects.toThrow("code 127");
  });
});
