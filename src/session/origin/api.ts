/**
 * Whether the user is behind what the model does now (`userBehind`), and the
 * one way besides a prompt in which they get there: a message a command of
 * ours sends for them (`fromUser`). `userAsked` tells when they asked, and
 * `userSaw` which question was in the chat before them as they did, and
 * `userOrder` in which words, where those may order anything.
 */
export {
  fromUser,
  type Seen,
  userAsked,
  userBehind,
  userOrder,
  userSaw,
} from "./store.ts";
