import { chains } from "~/data/supported-chains";

/** Human-readable chain name, with a stable fallback for unknown ids. */
export function chainNameOf(chainId: number): string {
  return chains[chainId as keyof typeof chains]?.name || `Chain ${chainId}`;
}

interface RefuelProgress {
  fromChainId: number;
  toChainId: number;
  delivered: boolean;
}

/**
 * Friendly stage line for a gas-top-up wait: names the destinations whose
 * refuel hasn't visibly landed yet (delivery is confirmed by the destination
 * wallet's native balance, so "delivered" is ground truth, not a bridge
 * status).
 */
export function refuelStageMessage(refuels: RefuelProgress[]): string {
  const pending = refuels.filter((r) => !r.delivered);
  if (pending.length === 0) {
    return refuels.length > 0 ? "Enough gas available" : "Waiting for enough gas…";
  }
  return `Waiting for enough gas on ${pending.map((r) => chainNameOf(r.toChainId)).join(" + ")}…`;
}

/** While nothing is sent, because the network can still undo an earlier transaction. */
export function settlingMessage(chainId: number): string {
  return `Waiting until ${chainNameOf(chainId)} has confirmed an earlier transaction for good…`;
}

/** Friendly line for a CCTP attestation wait. Circle exposes no intermediate substatus, so we just say we're waiting. */
export function attestationStageMessage(): string {
  return "Waiting for Circle attestation…";
}

/**
 * Friendly line for an Omnibridge wait. Exit = Gnosis to mainnet signature
 * collection on the AMB; enter = watching for the validators to mint the
 * bridged token (USDC.e or the destination token's twin) on Gnosis
 * (delivery is confirmed by the receiver's balance — ground truth).
 */
export function omnibridgeStageMessage(direction: "exit" | "enter"): string {
  return direction === "exit" ? "Waiting for Omnibridge signatures…" : "Waiting for delivery on Gnosis…";
}

/**
 * Friendly line for the Safe submission lifecycle. Only the one after posting
 * has numbers: how many owners have signed. The run doesn't wait for the others:
 * it pauses right after.
 */
export function safeStageMessage(
  phase: "signing" | "proposed" | "executing",
  confirmed: number,
  threshold: number,
): string {
  switch (phase) {
    case "signing":
      return "Sign the Safe transaction in your wallet…";
    case "proposed":
      return `${confirmed} of ${threshold} owners have signed`;
    case "executing":
      return "Executing the Safe transaction…";
  }
}

/**
 * Friendly line for the ERC-4337 smart-wallet (EIP-5792) submission: one
 * approval popup in the wallet, then bundler inclusion.
 */
export function smartStageMessage(phase: "sending" | "confirming"): string {
  return phase === "sending" ? "Approve the batch in your smart wallet…" : "Waiting for the wallet to confirm…";
}
