import { useEffect } from "react";
import { useConfig } from "wagmi";

/** Set on `<html>` while this browser has a wallet connection saved that isn't restored yet. */
const ATTRIBUTE = "data-saved-wallet";

/**
 * The pages are prerendered without a wallet, so they would invite to connect one until the saved connection is read.
 * This runs before anything is painted. What has the `saved-wallet:` variant (see app.css) goes by it.
 */
export function SavedWalletScript() {
  return (
    <script
      dangerouslySetInnerHTML={{
        __html: `try {
          if (JSON.parse(localStorage.getItem("wagmi.store")).state.current)
            document.documentElement.setAttribute("${ATTRIBUTE}", "");
        } catch (e) {}`,
      }}
    />
  );
}

/** Ends that state as soon as wagmi knows: from "reconnecting" on, it gives the addresses that were saved. */
export function SavedWalletRestored() {
  const config = useConfig();
  useEffect(
    () =>
      config.subscribe(
        ({ status }) => status,
        (status) => {
          if (status !== "connecting") document.documentElement.removeAttribute(ATTRIBUTE);
        },
      ),
    [config],
  );
  return null;
}
