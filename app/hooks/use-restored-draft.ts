import { useLayoutEffect, useMemo } from "react";
import { useAccount } from "wagmi";
import { type RunView, useRunActions } from "~/context/run-provider";
import type { RunRequest } from "~/lib/run-record";
import { savedDraft } from "~/lib/saved-draft";

/**
 * After a reload, asks for the plan of this tab again when it hadn't started: the same tokens and destination, with the
 * balances and quotes of now. Gives what is asked for until that is under way.
 */
export function useRestoredDraft(id: string | null, phase: RunView["phase"]): RunRequest | null {
  const { openDraft } = useRunActions();
  const { status } = useAccount();
  const isMissing = id !== null && phase === "missing";
  const request = useMemo(() => (isMissing ? savedDraft(id) : null), [id, isMissing]);
  // What was chosen on the dashboard is dropped when the wallets change, so not before the ones of this browser are back.
  const isWaiting =
    status === "connecting" ||
    status === "reconnecting" ||
    (request !== null && status === "disconnected" && document.documentElement.hasAttribute("data-saved-wallet"));
  useLayoutEffect(() => {
    if (request && !isWaiting) openDraft(request);
  }, [request, isWaiting, openDraft]);
  return request;
}
