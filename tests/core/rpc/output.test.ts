import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { surviveClosedOutput } from "../../../src/core/rpc/api.ts";

const failing = (code: string) => {
  const write = vi.fn((_chunk, _encoding, done) =>
    done(Object.assign(new Error(code), { code })),
  );
  const stream = new Writable({ write });
  const failed = vi.fn();
  stream.on("error", failed);
  surviveClosedOutput([stream]);
  return { stream, write, failed };
};
const written = (stream: Writable) =>
  new Promise((resolve) => stream.write("x", resolve));

describe("surviveClosedOutput", () => {
  it("loses what is written to a closed pipe, and tries it once", async () => {
    const { stream, write, failed } = failing("EPIPE");
    expect(await written(stream)).toBeFalsy();
    expect(await written(stream)).toBeFalsy();
    expect(write).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });

  it("leaves any other error one", async () => {
    const { stream, failed } = failing("ENOSPC");
    expect(await written(stream)).toMatchObject({ code: "ENOSPC" });
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
  });
});
