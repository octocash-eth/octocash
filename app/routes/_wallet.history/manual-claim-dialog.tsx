import { useEffect, useId, useRef, useState } from "react";
import { gnosis } from "viem/chains";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { blockExplorers, supportedChains } from "~/data/supported-chains";
import { useCCTPClaim } from "~/hooks/use-cctp-claim";
import { useOmnibridgeClaim } from "~/hooks/use-omnibridge-claim";
import { answerTo, createTransactionError, isQuestion } from "~/lib/errors";
import type { GoOnAnyway } from "~/lib/open-sends";
import type { TransactionError } from "~/lib/types";

// This maps the explorer URL (both Etherscan and Blockscout) to the chain ID.
const explorerUrls: Array<[string, number]> = [
  ...supportedChains.map((c) => [c.explorerUrl, c.id] as [string, number]),
  ...Object.entries(blockExplorers).map(([chainId, url]) => [url as string, Number(chainId)] as [string, number]),
];

const isAbortError = (e: unknown): boolean => {
  if (!e || typeof e !== "object") return false;
  const name = (e as { name?: unknown }).name;
  const code = (e as { code?: unknown }).code;
  return name === "AbortError" || code === "ABORT_ERR" || code === 20;
};

export function ManualClaimDialog({
  children,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  children?: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  // Support both controlled (no trigger, opened from elsewhere) and
  // uncontrolled (rendered with a `children` trigger) usage.
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (isControlled) controlledOnOpenChange?.(next);
    else setInternalOpen(next);
  };
  const [txUrl, setTxUrl] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** Something sent before stands in the way, and only the person can say whether the claim may go on. */
  const [question, setQuestion] = useState<TransactionError | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { claim } = useCCTPClaim();
  const { claim: claimOmnibridge } = useOmnibridgeClaim();
  const txUrlId = useId();

  // Tracks the in-flight claim so Cancel / dialog dismiss / unmount can
  // abort Circle's attestation poll instead of letting it keep running in
  // the background for up to ~20 minutes after the dialog closes.
  const abortControllerRef = useRef<AbortController | null>(null);

  // Abort any pending poll if the component unmounts mid-claim.
  useEffect(() => () => abortControllerRef.current?.abort(), []);

  function abortInFlightClaim() {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }

  function isLikelyTxUrl(url: string) {
    try {
      const u = new URL(url);
      const hasTx = u.pathname.includes("/tx/");
      const isKnown = explorerUrls.map(([url]) => url).some((k) => u.origin === k);
      return hasTx && isKnown;
    } catch (_) {
      return false;
    }
  }

  async function submitClaim(answer?: GoOnAnyway) {
    setSubmitError(null);
    setQuestion(null);
    if (!isLikelyTxUrl(txUrl)) {
      setSubmitError("Please provide a valid Etherscan or Blockscout transaction URL.");
      return;
    }

    // Replace any prior controller before starting a new submission.
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsSubmitting(true);
    try {
      const chainId = explorerUrls.find(([url]) => txUrl.includes(url))?.[1];
      const tx = txUrl.split("/").pop();
      if (!tx || !chainId) {
        return;
      }
      // Gnosis burns go through the Omnibridge (no CCTP there); everything
      // else is a CCTP burn claimed via Circle attestations.
      const claimTx =
        chainId === gnosis.id
          ? (await claimOmnibridge(tx, controller.signal, answer)).claimTx
          : (await claim(tx, chainId, controller.signal, answer)).mintTx;

      if (!claimTx) {
        setSubmitError("USDC was already claimed.");
        return;
      }

      setOpen(false);
    } catch (err) {
      // User cancellations come back as AbortError / DOMException("AbortError").
      // Stay silent — the dialog is already closing and the cancel was intentional.
      if (controller.signal.aborted || isAbortError(err)) return;
      const error = createTransactionError(err);
      if (isQuestion(error)) setQuestion(error);
      else setSubmitError((err as Error)?.message || "Failed to submit manual claim.");
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      setIsSubmitting(false);
    }
  }

  function handleOpenChange(next: boolean) {
    // Any close path (Cancel, X button, Escape, click-outside) must stop the
    // in-flight poll. Open transitions don't need to touch the controller.
    if (!next) {
      abortInFlightClaim();
      setQuestion(null);
    }
    setOpen(next);
  }

  return (
    <Dialog open={isOpen} onOpenChange={handleOpenChange}>
      {children ? <DialogTrigger asChild>{children}</DialogTrigger> : null}
      <DialogContent className="sm:max-w-[480px]">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submitClaim();
          }}
          className="grid gap-4"
        >
          <DialogHeader>
            <DialogTitle>Manual Claim</DialogTitle>
            <DialogDescription>
              Paste the Etherscan or Blockscout transaction URL for the burn you want to claim.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <label htmlFor={txUrlId} className="text-sm font-medium">
              Transaction URL
            </label>
            <Input
              id={txUrlId}
              placeholder="https://etherscan.io/tx/0x…"
              value={txUrl}
              onChange={(e) => {
                setTxUrl(e.target.value);
                setQuestion(null);
              }}
              required
              autoFocus
            />
            {submitError ? <p className="text-xs text-red-600">{submitError}</p> : null}
          </div>
          {question && (
            <div role="alert" className="grid gap-2 text-sm">
              <p className="font-semibold">{question.title}</p>
              <p>{question.message.replaceAll("this run", "this claim")}</p>
              <div className="flex flex-wrap gap-3 max-sm:flex-col">
                <Button type="button" variant="outline" onClick={() => void submitClaim(answerTo(question))}>
                  Continue anyway
                </Button>
                {question.areUntraceable && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void submitClaim(answerTo(question, true))}
                    className="max-sm:h-auto max-sm:whitespace-normal"
                  >
                    It isn't in my wallet, don't ask again
                  </Button>
                )}
              </div>
            </div>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" onClick={abortInFlightClaim}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Claiming…" : question ? "Check again" : "Claim"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default ManualClaimDialog;
