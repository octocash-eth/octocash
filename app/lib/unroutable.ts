/**
 * Whether a Delora quote error means the token genuinely has no route to the
 * target, as opposed to a transient/server failure. Only the former is safe
 * to skip; the latter must propagate.
 *
 * Delora reports "no route" as HTTP 500 with `code: "UNKNOWN"` and message
 * "No adapters available for this request" (verified live), so the HTTP
 * status can't discriminate — we match on the message/code text embedded in
 * the error instead. `NO_AVAILABLE_QUOTES` is the documented code for the
 * same condition. If Delora ever rewords these, unroutable tokens will fail
 * plans loudly instead of being silently dropped — the safe direction.
 */
export function isUnroutableTokenError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return msg.includes("no adapters available") || msg.includes("no_available_quotes");
}
