import type { HistoryEntry } from "./history-entry";
import { runScope } from "./run-scope";
import { type SafeWait, safeRequestOf } from "./safe-wait";

/** What a Safe's own runs still need. */
export interface SafeTodo {
  /** Runs that aren't over, with one that is going on now. */
  unfinished: number;
  /** "1 ready to continue, 1 waiting for signatures", or null when nothing needs doing. */
  text: string | null;
  /** Whether a request of one of them waits in the Safe. "maybe" when nobody can tell. */
  request: "waits" | "maybe" | null;
}

function requestIn({ wait, state }: HistoryEntry): SafeTodo["request"] {
  const kind: SafeWait["kind"] | undefined = wait?.kind ?? (safeRequestOf(state) ? "checking" : undefined);
  switch (kind) {
    case "waiting":
    case "ready":
    case "blocked":
    case "not-owner":
      return "waits";
    case "checking":
    case "unreachable":
    case "unsure":
      return "maybe";
    default:
      return null;
  }
}

/** By the lowercase address of the Safe. A run from accounts that only pays a Safe isn't one of that Safe. */
export function safeTodos(entries: readonly HistoryEntry[]): ReadonlyMap<string, SafeTodo> {
  const runs = new Map<string, HistoryEntry[]>();
  for (const entry of entries) {
    if (!entry.needsAttention && entry.status !== "running") continue;
    const scope = runScope(entry.state);
    if (scope.kind !== "safe") continue;
    const key = scope.safe.toLowerCase();
    runs.set(key, [...(runs.get(key) ?? []), entry]);
  }
  return new Map([...runs].map(([safe, own]) => [safe, todoOf(own)]));
}

function todoOf(runs: HistoryEntry[]): SafeTodo {
  const toDo = runs.filter(({ needsAttention }) => needsAttention);
  const ready = toDo.filter(({ status }) => status === "ready-to-continue").length;
  // Only when the Safe said so: before that, and when it can't be read, nobody knows what the run waits for.
  const waiting = toDo.filter(({ wait }) => wait?.kind === "waiting" || wait?.kind === "not-owner").length;
  const other = toDo.length - ready - waiting;
  const parts = [
    ready > 0 && `${ready} ready to continue`,
    waiting > 0 && `${waiting} waiting for signatures`,
    other > 0 && `${other} unfinished`,
  ].filter(Boolean);
  const requests = runs.map(requestIn);
  return {
    unfinished: runs.length,
    text: parts.join(", ") || null,
    request: requests.includes("waits") ? "waits" : requests.includes("maybe") ? "maybe" : null,
  };
}
