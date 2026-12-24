/**
 * Whether the user is behind what the model does now (`userBehind`), and the
 * one way besides a prompt in which they get there: a message a command of
 * ours sends for them (`fromUser`). `userAsked` tells when they asked.
 */
export { fromUser, userAsked, userBehind } from "./store.ts";
