import { parse, stringify } from "superjson";
import type { RunRequest } from "./run-record";

// What was asked for in a plan that hasn't started, so that a reload can plan it again. Only the request, never the
// plan: its quotes would be old. In sessionStorage, since a draft belongs to its tab.

const KEY = "octocash:draft";
/** Goes up when an older request can't be planned any more. */
const VERSION = 1;

export function saveDraft(request: RunRequest): void {
  try {
    sessionStorage.setItem(KEY, stringify({ version: VERSION, request }));
  } catch {
    // Then an older one must not come back in its place.
    forgetDraft();
  }
}

/** The request with this id, null when it isn't the last one of this tab or can't be read. */
export function savedDraft(id: string): RunRequest | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    const saved = raw === null ? null : parse<{ version: number; request: RunRequest } | null>(raw);
    if (saved?.version !== VERSION || saved.request.id !== id) return null;
    return saved.request.sourceTokens.length > 0 && saved.request.destinationToken ? saved.request : null;
  } catch {
    return null;
  }
}

export function forgetDraft(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Then it can't be read either.
  }
}
