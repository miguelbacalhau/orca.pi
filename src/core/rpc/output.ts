import type { Writable } from "node:stream";

type Done = (error?: Error | null) => void;

/** The two ways a stream hands a chunk to its pipe; both may be replaced. */
interface Pipe {
  _write(chunk: unknown, encoding: BufferEncoding, done: Done): void;
  _writev?(
    chunks: { chunk: unknown; encoding: BufferEncoding }[],
    done: Done,
  ): void;
}

const surviving = new WeakSet<object>();

/**
 * Lets this process, a Pi in RPC mode, outlive its client by as much as the
 * gate allows. A write to the closed pipe fails with `EPIPE`, on which Pi
 * exits at once, in the middle of the orderly shutdown that the end of its
 * input began. From here on such a write is lost instead, as nobody reads it.
 * Pi keeps its own reference to `write`, so the streams' inner write is
 * what is replaced. Any other error stays one.
 */
export function surviveClosedOutput(
  streams: readonly Writable[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams) {
    if (surviving.has(stream)) continue;
    surviving.add(stream);
    const pipe = stream as unknown as Pipe;
    let closed = false;
    const lost =
      (done: Done): Done =>
      (error) => {
        if ((error as NodeJS.ErrnoException | null)?.code !== "EPIPE")
          return done(error);
        closed = true;
        done();
      };
    const write = pipe._write;
    pipe._write = (chunk, encoding, done) =>
      closed ? done() : write.call(stream, chunk, encoding, lost(done));
    const writev = pipe._writev;
    if (writev)
      pipe._writev = (chunks, done) =>
        closed ? done() : writev.call(stream, chunks, lost(done));
  }
}
