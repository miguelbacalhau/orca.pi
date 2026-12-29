/**
 * Whether the user is behind what the model does now (`userBehind`), and the
 * one way besides a prompt in which they get there: a message a command of
 * ours sends for them (`fromUser`). `userMessage` tells which message of theirs
 * it is, `userAsked` when they asked, `userMark` what it was marked with then,
 * `userSaw` which question was in the chat before them as they did, and
 * `userOrder` in which words, where those may order anything.
 */
export {
  fromUser,
  type Ran,
  type Seen,
  userAsked,
  userBehind,
  userMark,
  userMessage,
  userOrder,
  userSaw,
} from "./store.ts";
