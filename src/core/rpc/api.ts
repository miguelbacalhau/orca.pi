/**
 * A Pi in RPC mode, from both of its ends. `RpcChild` is the client: it
 * starts a `pi --mode rpc` child behind the process gate, talks to it, keeps
 * its open questions and ends it. `surviveClosedOutput` is for the child: it
 * lets one whose client died end in order. Which Pi, with what extensions and
 * for what, is the caller's. Pure: it registers nothing.
 */
export {
  type OpenQuestion,
  RpcChild,
  type RpcChildListener,
  type RpcChildOptions,
  type RpcExit,
  type RpcFacts,
  type RpcRecord,
} from "./client.ts";
export { surviveClosedOutput } from "./output.ts";
