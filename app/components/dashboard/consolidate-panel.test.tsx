import { bech32m } from "@scure/base";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { Address } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { DestinationSelection } from "~/components/dashboard/destination-fields";
import type { ConsolidationForm } from "~/hooks/use-consolidation-form";
import type { RunRequest } from "~/lib/run-record";
import type { RunScope } from "~/lib/run-scope";
import { ConsolidatePanel, DestinationStep } from "./consolidate-panel";

const THIS_SAFE = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as const;
const OTHER_SAFE = "0x0afe5afe5afe5afe5afe5afe5afe5afe5afe5afe" as const;
const run = vi.hoisted(() => ({
  active: null as { id: string; kind: "consolidation" | "payment" } | null,
  paused: null as { id: string; kind: "consolidation" | "payment"; scope: RunScope; toClaim: boolean } | null,
  openDraft: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock("~/context/run-provider", () => ({
  useActiveRun: () => run.active,
  usePausedRun: () => run.paused,
  useRunActions: () => ({ openDraft: run.openDraft }),
}));
vi.mock("react-router", () => ({
  useNavigate: () => run.navigate,
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("~/context/currency-provider", () => ({ useFormatFiat: () => (usd: number) => `$${usd.toFixed(2)}` }));
vi.mock("wagmi", () => ({ useAccount: () => ({ addresses: [W1, W2] }) }));
vi.mock("~/components/railgun/railgun-pool-warning", () => ({
  RailgunPoolWarning: ({ chainName }: { chainName: string }) => <p>Pool warning for {chainName}</p>,
}));
vi.mock("~/components/address", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/address")>()),
  // Like the real one, it shows a short form of the address.
  AddressSelector: ({
    id,
    value,
    ...aria
  }: {
    id?: string;
    value: string;
    "aria-invalid"?: boolean;
    "aria-describedby"?: string;
  }) => (
    <button type="button" id={id} {...aria}>
      {value ? `${value.slice(0, 6)}..${value.slice(-4)}` : ""}
    </button>
  ),
}));
vi.mock("~/components/token", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/components/token")>()),
  TokenSelector: ({ id }: { id?: string }) => <button type="button" id={id} />,
}));

const W1 = "0x1111111111111111111111111111111111111111" as Address;
const W2 = "0x2222222222222222222222222222222222222222" as Address;
const STRANGER = "0x9999999999999999999999999999999999999999";

function makeRailgunAddress(): string {
  const data = new Uint8Array(73);
  data[0] = 1;
  data.fill(0x42, 1, 33);
  const networkId = new Uint8Array(8).fill(0xff);
  const mask = new TextEncoder().encode("railgun");
  for (let i = 0; i < mask.length; i++) networkId[i] ^= mask[i];
  data.set(networkId, 33);
  data.fill(0x24, 41, 73);
  return bech32m.encode("0zk", bech32m.toWords(data), 127);
}

const REQUEST = { id: "consolidation-7" } as RunRequest;
const USDC_BASE: DestinationSelection = {
  walletAddress: W1,
  chainId: 8453,
  tokenInfo: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, symbol: "USDC" },
};

function formWith(change: Partial<ConsolidationForm> = {}): ConsolidationForm {
  return {
    amounts: {},
    setAmount: vi.fn(),
    amountError: () => null,
    hasAmountError: false,
    hasAmount: true,
    destination: USDC_BASE,
    setDestination: vi.fn(),
    betaAccepted: false,
    setBetaAccepted: vi.fn(),
    blockedReason: null,
    amountReason: null,
    destinationNote: null,
    isSafeLoading: false,
    selectedUsd: 5276.42,
    planned: [],
    request: REQUEST,
    ...change,
  };
}

const review = () => screen.getByRole("button", { name: "Review" });

beforeEach(() => {
  run.active = null;
  run.paused = null;
  run.openDraft.mockClear();
  run.navigate.mockClear();
});

describe("ConsolidatePanel", () => {
  test("Send to, Chain and Token are labelled, with the selected value and Review", () => {
    render(<ConsolidatePanel form={formWith()} />);
    expect(screen.getByRole("button", { name: /^Send to/ })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Chain" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Token/ })).toBeInTheDocument();
    expect(screen.getByText("Selected").nextElementSibling).toHaveTextContent("$5276.42");
    expect(screen.queryByText(/You receive/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Fees and price changes/)).not.toBeInTheDocument();
  });

  test("Review opens the plan on its own page, without waiting for anything", async () => {
    const user = userEvent.setup();
    render(<ConsolidatePanel form={formWith()} />);
    await user.click(review());
    expect(run.openDraft).toHaveBeenCalledWith(REQUEST);
    expect(run.navigate).toHaveBeenCalledWith("/run?id=consolidation-7");
  });

  test("Review is disabled with the form's reason as its description", () => {
    render(<ConsolidatePanel form={formWith({ request: null, blockedReason: "Choose a chain and a token." })} />);
    expect(review()).toBeDisabled();
    expect(review()).toHaveAccessibleDescription("Choose a chain and a token.");
  });

  test("while another consolidation runs, Review is disabled with a link to it", () => {
    run.active = { id: "consolidation-1", kind: "consolidation" };
    render(<ConsolidatePanel form={formWith()} />);
    expect(review()).toBeDisabled();
    expect(review()).toHaveAccessibleDescription("Another consolidation is running. View it");
    expect(screen.getByRole("link", { name: "View it" })).toHaveAttribute("href", "/run?id=consolidation-1");
  });

  test.each([
    ["consolidation", "A consolidation has tokens to claim. View it"],
    ["payment", "A payment has tokens to claim. View it"],
  ] as const)("a paused %s with tokens to claim is linked, and Review can still start another", async (kind, text) => {
    run.paused = { id: "consolidation-1", kind, scope: { kind: "accounts" }, toClaim: true };
    const user = userEvent.setup();
    render(<ConsolidatePanel form={formWith()} />);
    expect(screen.getByText(/tokens to claim/)).toHaveTextContent(text);
    expect(screen.getByRole("link", { name: "View it" })).toHaveAttribute("href", "/run?id=consolidation-1");
    await user.click(review());
    expect(run.openDraft).toHaveBeenCalledWith(REQUEST);
  });

  test.each([
    [
      "the wallets'",
      { kind: "accounts" } as const,
      THIS_SAFE,
      "A consolidation from your wallets has tokens to claim. View it",
    ],
    [
      "another Safe's",
      { kind: "safe", safe: OTHER_SAFE } as const,
      THIS_SAFE,
      "A consolidation from another Safe has tokens to claim. View it",
    ],
    [
      "this Safe's",
      { kind: "safe", safe: THIS_SAFE } as const,
      THIS_SAFE,
      "A consolidation has tokens to claim. View it",
    ],
    [
      "a Safe's, on the dashboard",
      { kind: "safe", safe: THIS_SAFE } as const,
      undefined,
      "A consolidation from a Safe has tokens to claim. View it",
    ],
  ])("a paused run that is %s says whose it is", (_, scope, safe, text) => {
    run.paused = { id: "consolidation-1", kind: "consolidation", scope, toClaim: true };
    render(<ConsolidatePanel form={formWith()} safe={safe} />);
    expect(screen.getByText(/tokens to claim/)).toHaveTextContent(text);
  });

  test("a paused run without anything to claim isn't mentioned", () => {
    run.paused = { id: "consolidation-1", kind: "consolidation", scope: { kind: "accounts" }, toClaim: false };
    render(<ConsolidatePanel form={formWith()} />);
    expect(screen.queryByRole("link", { name: "View it" })).not.toBeInTheDocument();
  });

  test("a paused run is also linked next to the form's reason", () => {
    run.paused = { id: "consolidation-1", kind: "consolidation", scope: { kind: "accounts" }, toClaim: true };
    render(<ConsolidatePanel form={formWith({ request: null, blockedReason: "Choose a chain and a token." })} />);
    expect(review()).toHaveAccessibleDescription(
      "Choose a chain and a token. A consolidation has tokens to claim. View it",
    );
  });

  test("an address that isn't theirs is labelled External and shown in full", () => {
    const { rerender } = render(<ConsolidatePanel form={formWith()} />);
    expect(screen.queryByText("External")).not.toBeInTheDocument();
    rerender(<ConsolidatePanel form={formWith({ destination: { ...USDC_BASE, walletAddress: STRANGER } })} />);
    const label = screen.getByText("External");
    expect(label.parentElement).toHaveTextContent(`External${STRANGER}`);
  });

  test("a field that became empty by itself is marked, and says why", () => {
    const wallet = "Your Safe couldn't be loaded. Choose where to send it.";
    const { rerender } = render(
      <ConsolidatePanel
        form={formWith({
          destination: { chainId: 8453 },
          request: null,
          destinationNote: { field: "wallet", message: wallet },
        })}
      />,
    );
    const sendTo = screen.getByRole("button", { name: /^Send to/ });
    expect(sendTo).toHaveAttribute("aria-invalid", "true");
    expect(sendTo).toHaveAccessibleDescription(wallet);
    expect(screen.getByRole("combobox", { name: "Chain" })).not.toHaveAttribute("aria-invalid");

    const chain = "Gnosis can't receive these tokens any more. Choose another chain.";
    rerender(
      <ConsolidatePanel
        form={formWith({
          destination: { walletAddress: W1 },
          request: null,
          destinationNote: { field: "chain", message: chain },
        })}
      />,
    );
    expect(screen.getByRole("combobox", { name: "Chain" })).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("combobox", { name: "Chain" })).toHaveAccessibleDescription(chain);
    expect(screen.getByRole("button", { name: /^Send to/ })).not.toHaveAttribute("aria-invalid");
  });

  test("a Safe that is still loading is not called External, and its chain waits", () => {
    const safe = "0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe";
    render(
      <ConsolidatePanel
        form={formWith({
          destination: { ...USDC_BASE, walletAddress: safe },
          request: null,
          blockedReason: "Loading your Safe…",
          isSafeLoading: true,
        })}
      />,
    );
    expect(screen.queryByText("External")).not.toBeInTheDocument();
    // Under Send to, and as what Review waits for.
    expect(screen.getAllByText("Loading your Safe…")).toHaveLength(2);
    expect(screen.getByRole("combobox", { name: "Chain" })).toBeDisabled();
    expect(review()).toHaveAccessibleDescription("Loading your Safe…");
  });

  test("0zk: Railgun's tokens, the pool warning, the one-hour notice and the beta box", async () => {
    const zk = makeRailgunAddress();
    const form = formWith({
      request: null,
      blockedReason: "Confirm the Railgun beta notice.",
      destination: {
        walletAddress: zk,
        chainId: 42161,
        tokenInfo: { address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6, symbol: "USDC" },
      },
    });
    const user = userEvent.setup();
    render(<ConsolidatePanel form={form} />);
    expect(screen.getByText("Pool warning for Arbitrum One")).toBeInTheDocument();
    expect(screen.getByText(/about 1 hour/)).toBeInTheDocument();
    expect(review()).toHaveAccessibleDescription("Confirm the Railgun beta notice.");
    await user.click(screen.getByRole("checkbox", { name: /Railgun integration is in beta/ }));
    expect(form.setBetaAccepted).toHaveBeenCalledWith(true);
  });

  test("what Review waits for stays in view with it: the beta box is in the part that stays at the bottom", () => {
    const zk = makeRailgunAddress();
    render(
      <ConsolidatePanel
        form={formWith({
          request: null,
          blockedReason: "Confirm the Railgun beta notice.",
          destination: { walletAddress: zk, chainId: 42161, tokenInfo: USDC_BASE.tokenInfo },
        })}
      />,
    );
    const stays = review().closest("[data-slot=review-bar]");
    expect(stays).not.toBeNull();
    expect(stays).toContainElement(screen.getByRole("checkbox", { name: /Railgun integration is in beta/ }));
    expect(stays).not.toContainElement(screen.getByText("Pool warning for Arbitrum One"));
  });
});

describe("DestinationStep", () => {
  test("focus moves to its heading, and its back link returns to the tokens", async () => {
    const onBack = vi.fn();
    const user = userEvent.setup();
    render(<DestinationStep form={formWith()} onBack={onBack} />);
    expect(screen.getByRole("heading", { name: "Where should it go?" })).toHaveFocus();
    const bar = within(screen.getByRole("region", { name: "Review" }));
    expect(bar.getByText("$5276.42")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tokens" }));
    expect(onBack).toHaveBeenCalled();
    await user.click(bar.getByRole("button", { name: "Review" }));
    expect(run.openDraft).toHaveBeenCalledWith(REQUEST);
  });
});
