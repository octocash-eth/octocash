import { render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { SavedWalletRestored, SavedWalletScript } from "./saved-wallet";

let listener: (status: string) => void = () => {};
vi.mock("wagmi", () => ({
  useConfig: () => ({
    subscribe: (_: unknown, onChange: typeof listener) => {
      listener = onChange;
      return () => {};
    },
  }),
}));

const html = document.documentElement;
/** As the browser does with the script in the head. */
const runScript = () => {
  const script = renderToStaticMarkup(<SavedWalletScript />).replace(/^<script>|<\/script>$/g, "");
  // biome-ignore lint/security/noGlobalEval: it is our own script
  window.eval(script);
};
const save = (current: string | null) =>
  localStorage.setItem("wagmi.store", JSON.stringify({ state: { chainId: 1, current }, version: 3 }));

afterEach(() => {
  localStorage.clear();
  html.removeAttribute("data-saved-wallet");
});

test("the page waits only when a connection was saved", () => {
  runScript();
  expect(html).not.toHaveAttribute("data-saved-wallet");
  save(null);
  runScript();
  expect(html).not.toHaveAttribute("data-saved-wallet");
  localStorage.setItem("wagmi.store", "not JSON");
  runScript();
  expect(html).not.toHaveAttribute("data-saved-wallet");
  save("abc");
  runScript();
  expect(html).toHaveAttribute("data-saved-wallet");
});

test.each(["reconnecting", "connected", "disconnected"])("it stops waiting when the wallet is %s", (status) => {
  save("abc");
  runScript();
  render(<SavedWalletRestored />);
  listener("connecting");
  expect(html).toHaveAttribute("data-saved-wallet");
  listener(status);
  expect(html).not.toHaveAttribute("data-saved-wallet");
});
