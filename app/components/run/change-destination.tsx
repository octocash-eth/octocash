import { useId, useState } from "react";
import {
  DestinationFields,
  type DestinationSelection,
  destinationChainIds,
  RailgunBetaBox,
} from "~/components/dashboard/destination-fields";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import {
  completeDestination,
  destinationReason,
  destinationTokenOf,
  isSafe,
  safeChainIds,
} from "~/hooks/use-consolidation-form";
import { useEnabledSafes } from "~/hooks/use-enabled-safes";
import { isRailgunAddress } from "~/lib/railgun";
import { EMPTY_FORM, type RunRequest } from "~/lib/run-record";

interface ChangeDestinationProps {
  request: RunRequest;
  /** Gets the same request with another destination, to plan again. */
  onChange: (request: RunRequest) => void;
}

/** "Change", next to what arrives while a consolidation is reviewed: another wallet, chain or token. */
export function ChangeDestination({ request, onChange }: ChangeDestinationProps) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        <Button
          variant="link"
          aria-label="Change where it goes"
          className="-my-1.5 -mr-1 h-8 px-1 text-pink-700 max-md:-my-3 max-md:h-11 dark:text-pink-400"
        >
          Change
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogTitle>Where should it go instead?</DialogTitle>
        <DialogDescription>The steps and fees are calculated again.</DialogDescription>
        {/* Mounted when it opens, so it always starts from the plan on screen. */}
        <Fields
          request={request}
          onCancel={() => setIsOpen(false)}
          onSave={(next) => {
            setIsOpen(false);
            if (next) onChange(next);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function Fields({
  request,
  onCancel,
  onSave,
}: {
  request: RunRequest;
  onCancel: () => void;
  /** Null when it is still the same destination. */
  onSave: (request: RunRequest | null) => void;
}) {
  const { accounts, scope, destinationToken: planned, form = EMPTY_FORM } = request;
  const [enabledSafes] = useEnabledSafes();
  const [betaAccepted, setBetaAccepted] = useState(form.railgunBetaAccepted);
  const [destination, setDestination] = useState<DestinationSelection>({
    walletAddress: planned.railgunAddress ?? planned.walletAddress,
    chainId: planned.chainId,
    tokenInfo: { address: planned.token, decimals: planned.decimals, symbol: planned.symbol },
  });
  const reasonId = useId();

  const safe = scope.kind === "safe" ? scope.safe : undefined;
  const allowedChainIds = safeChainIds(safe, accounts);
  const { walletAddress, chainId } = destination;
  const isRailgun = isRailgunAddress(walletAddress);
  const isToSafe = isSafe(accounts, walletAddress);
  // Never sent to as a plain address: it may not exist on that chain.
  const isUnknownSafe = !isToSafe && enabledSafes.includes(walletAddress?.toLowerCase() ?? "");
  const canReceive =
    chainId !== undefined && destinationChainIds(walletAddress, accounts, allowedChainIds).includes(chainId);
  const next = destinationTokenOf(destination);
  const reason = isUnknownSafe
    ? "Your Safe isn't loaded here. Go back and choose it there."
    : !next || (isRailgun && !betaAccepted)
      ? destinationReason(destination, betaAccepted, null)
      : canReceive
        ? null
        : "Choose a chain and a token.";

  const save = () => {
    if (!next || reason) return;
    const isSame =
      next.chainId === planned.chainId &&
      next.token.toLowerCase() === planned.token.toLowerCase() &&
      next.walletAddress.toLowerCase() === planned.walletAddress.toLowerCase() &&
      next.railgunAddress === planned.railgunAddress;
    onSave(
      isSame
        ? null
        : {
            ...request,
            destinationToken: next,
            // So that the dashboard shows it too after "Back".
            form: {
              ...form,
              destination,
              isDestinationShown: true,
              isDestinationChosen: true,
              destinationNote: undefined,
              isToSafe,
              railgunBetaAccepted: isRailgun && betaAccepted,
            },
          },
    );
  };

  return (
    <>
      <DestinationFields
        value={destination}
        onChange={(chosen) => setDestination(completeDestination(chosen))}
        accounts={accounts}
        allowedChainIds={allowedChainIds}
        thisSafe={safe}
        hideBeta
      />
      {isRailgun && <RailgunBetaBox checked={betaAccepted} onCheckedChange={setBetaAccepted} />}
      <p id={reasonId} aria-live="polite" className="text-sm text-muted-foreground empty:hidden">
        {reason}
      </p>
      <DialogFooter>
        <Button variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={save} disabled={reason !== null} aria-describedby={reason ? reasonId : undefined}>
          Update
        </Button>
      </DialogFooter>
    </>
  );
}
