/**
 * Whether the user is behind what the model does now (`userBehind`), and the
 * two ways besides a prompt in which they get there: a message a command of
 * ours sends for them (`fromUser`), and their answer to a question a tool
 * asked (`expectAnswer`).
 */
export { expectAnswer, fromUser, userBehind } from "./store.ts";
