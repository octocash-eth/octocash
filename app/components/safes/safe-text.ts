import type { SafeAccount } from "~/lib/accounts";
import { ownersText } from "~/lib/safe-rounds";

/** How many owners sign, on the networks where the person is one. Not one number when it differs per network. */
export function signersText(safe: SafeAccount): string {
  const texts = new Set(
    Object.values(safe.deployments)
      .filter(({ controlled }) => controlled)
      .map(({ threshold, owners }) => ownersText(threshold, owners.length)),
  );
  return texts.size === 1 ? [...texts][0] : "Who signs depends on the network";
}

export const CANT_SIGN = "None of your connected wallets can sign for this Safe.";

export const CHECKING = "Checking this Safe…";
export const COULDNT_CHECK = "We couldn't check this Safe right now.";
export const SAME_SHORT = "Another Safe here has the same short address. Compare the full address.";
