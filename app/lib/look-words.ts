import type { Look } from "./run-outcome";

/**
 * What to say about something that may have been sent. `checking`: the chain is being asked. `waiting`: it isn't there,
 * and can still come. `part`: that goes for only a part of it. On the page of an ended run nothing yet means `checking`.
 */

/** `what`: "this payment". */
export const lookTitle = (look: Look = "checking", what: string): string =>
  look === "checking"
    ? `Checking if ${what} was sent`
    : `${what[0].toUpperCase()}${what.slice(1)} hasn't been sent yet`;

export const lookLabel = (look: Look): string => (look === "checking" ? "Checking" : "Not sent yet");

/** Next to an amount. Without `look` the run is still going on, and nobody looks before it is over. */
export const lookChip = (look?: Look): string => (look ? lookLabel(look) : "To be checked");

/** Why it says that of a part of a token. */
export const lookNote = (look: Look | undefined, amount: string): string =>
  look ? "It can still go through, so don't send it again yet." : `We'll check if ${amount} was sent.`;

/** About a skipped step. Nothing while it is being checked: then it only turns. */
export function lookLine(look?: Look): string {
  if (!look) return "We'll check if this was sent when the run is over.";
  return look === "part"
    ? "Some of it went through. The rest hasn't been sent yet, but it can still go through."
    : "It hasn't been sent yet, but it can still go through.";
}

/** After the name of a step. */
export function lookStatus(look: Look = "checking"): string {
  if (look === "checking") return "checking if it was sent";
  return look === "part" ? "some of it hasn't been sent yet" : "it hasn't been sent yet";
}
