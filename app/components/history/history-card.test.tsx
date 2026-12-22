import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import {
  consolidation,
  dai,
  eth,
  firstVersionClaim,
  paidWithSkip,
  payment,
  RECIPIENT,
  toBase,
  usdc,
  usdt,
  WALLET_A,
} from "test/history-records";
import { QUEUE, safePayment, safeRun, waitingRun } from "test/safe-records";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { CurrencyProvider } from "~/context/currency-provider";
import { type HistoryEntry, toHistoryEntry } from "~/lib/history-entry";
import { withKeptMoney } from "~/lib/payment-topup";
import type { SafeWait } from "~/lib/safe-wait";
import { type ConsolidationState, ERROR_CODES } from "~/lib/types";
import { HistoryCard } from "./history-card";

const active = vi.hoisted(() => ({ run: null as { id: string; kind: "consolidation" | "payment" } | null }));
vi.mock("~/context/run-provider", () => ({ useActiveRun: () => active.run }));
const wallet = vi.hoisted(() => ({ connected: [] as string[] }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useAccount: () => ({ addresses: wallet.connected, isConnected: wallet.connected.length > 0 }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
// The details load by themselves. When that fails, React throws the error where they would be.
const details = vi.hoisted(() => ({ fail: false }));
vi.mock("./history-details", async (importOriginal) => {
  const { HistoryDetails } = await importOriginal<typeof import("./history-details")>();
  return {
    HistoryDetails: (props: Parameters<typeof HistoryDetails>[0]) => {
      if (details.fail) throw new TypeError("Failed to fetch dynamically imported module");
      return <HistoryDetails {...props} />;
    },
  };
});
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/lib/api/coingecko", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/coingecko")>()),
  fetchCoinGeckoExchangeRates: vi.fn(async () => ({ USD: 1, EUR: 0.5 })),
}));

const waits = { now: null as SafeWait | null };
function entryOf(state: ConsolidationState): HistoryEntry {
  const entry = toHistoryEntry(state, {
    connected: wallet.connected as `0x${string}`[],
    isRunning: (id) => id === active.run?.id,
    ...(waits.now ? { waits: new Map([[state.id, waits.now]]) } : {}),
  });
  if (!entry) throw new Error("no entry");
  return entry;
}

function show(state: ConsolidationState, isOpen = false) {
  const onToggle = vi.fn();
  const onDelete = vi.fn();
  const { unmount } = render(
    <MemoryRouter>
      <HistoryCard entry={entryOf(state)} isOpen={isOpen} onToggle={onToggle} onDelete={onDelete} onDeleted={vi.fn()} />
    </MemoryRouter>,
  );
  return { card: screen.getByRole("article"), onToggle, onDelete, unmount, user: userEvent.setup() };
}
/** The parts of an open card load by themselves. */
async function showOpen(state: ConsolidationState) {
  const shown = show(state, true);
  await screen.findByRole("region", { name: "Steps" });
  return shown;
}
const section = (name: string) => within(screen.getByRole("region", { name }));

beforeEach(() => {
  active.run = null;
  waits.now = null;
  details.fail = false;
  wallet.connected = [WALLET_A];
  localStorage.clear();
});

describe("closed card", () => {
  test("closed card: two sources, '+ 2 more', the arrow, amount, value, '3 chains, 2 wallets' and the date", () => {
    // ETH on Arbitrum, USDT on OP, DAI on Polygon and OP's own USDC: three chains, two wallets.
    const sourceTokens = [eth(0.5), usdt(640), dai(512.33), usdc(100, 10)];
    const { card } = show(
      consolidation({
        sourceTokens,
        plan: sourceTokens.flatMap((token, index) => toBase(`s${index}`, token, 600)),
      }),
    );
    expect(card).toHaveTextContent("0.50 ETH + 640.00 USDT + 2 more");
    expect(within(card).getByRole("img", { name: "to" })).toBeInTheDocument();
    expect(card).toHaveTextContent("2,400.00 USDC");
    expect(card).toHaveTextContent("$2,400.00");
    expect(card).toHaveTextContent("From 3 chains, 2 wallets");
    expect(card).toHaveTextContent("Dec 17");
    expect(card).toHaveTextContent("10:42 AM");
    expect(screen.queryByRole("region", { name: "Steps" })).not.toBeInTheDocument();
  });

  test("one source on one chain: its chain and wallet", () => {
    const { card } = show(consolidation({ sourceTokens: [usdt(640)], plan: toBase("usdt", usdt(640), 639.5) }));
    expect(card).toHaveTextContent("OP Mainnet");
    expect(card).toHaveTextContent("0x7A3f..C8E2");
    expect(card).not.toHaveTextContent("more");
    expect(card).not.toHaveTextContent("wallets");
  });

  test("a payment has the label Payment, and the same arrow as a consolidation", () => {
    const { card } = show(payment());
    expect(within(card).getByText("Payment")).toBeInTheDocument();
    const path = within(card).getByRole("img", { name: "to" }).innerHTML;
    document.body.innerHTML = "";
    const other = show(consolidation()).card;
    expect(within(other).queryByText("Payment")).not.toBeInTheDocument();
    expect(within(other).getByRole("img", { name: "to" }).innerHTML).toBe(path);
  });

  test("only a recipient the record marks as external is called External", () => {
    expect(within(show(payment()).card).getByText("External")).toBeInTheDocument();
    document.body.innerHTML = "";
    const unmarked = payment("done", { payment: { recipient: RECIPIENT, amount: 2_000_000_000n } });
    expect(within(show(unmarked).card).queryByText("External")).not.toBeInTheDocument();
  });

  test("completed has a check with an accessible name and no label; others have a label and a sentence", () => {
    const done = show(consolidation()).card;
    expect(within(done).getByRole("img", { name: "Completed" })).toBeInTheDocument();
    expect(done).not.toHaveTextContent("Completed");
    const others: [ConsolidationState, label: string, sentence: string][] = [
      [payment("not-sent"), "Not sent", "The payment wasn't sent: less arrived than it needs."],
      [payment("unsure"), "Not confirmed", "Checking if this payment was sent."],
      [
        payment("short"),
        "Paused",
        "You need 49.58 USDC more. Nothing has been sent, and your 1,950.42 USDC is in your wallet on Base.",
      ],
      [
        consolidation({
          status: "partial",
          plan: [...toBase("usdt", usdt(640), 639.5), ...toBase("dai", dai(512.33), 500, { status: "skipped" })],
        }),
        "Partial",
        "0.5 ETH and 512.33 DAI weren't moved. They stayed in your wallets.",
      ],
    ];
    for (const [state, label, sentence] of others) {
      document.body.innerHTML = "";
      const { card } = show(state);
      expect(within(card).getAllByText(label)[0]).toBeVisible();
      expect(within(card).getByText(sentence)).toBeInTheDocument();
      expect(within(card).queryByRole("img", { name: "Completed" })).not.toBeInTheDocument();
    }
  });

  test("a paid payment with a skipped step is completed, without a line about the step", () => {
    const { card } = show(paidWithSkip());
    expect(within(card).getByRole("img", { name: "Completed" })).toBeInTheDocument();
    expect(card).toHaveTextContent("2,000.00 USDC");
    expect(card).not.toHaveTextContent("Partial");
    expect(card).not.toHaveTextContent("skipped");
  });

  test("attention: Resume for a consolidation, Finish payment for a payment, both link to /run?id=…", () => {
    show(consolidation({ id: "run 1", status: "paused" }));
    expect(screen.getByRole("link", { name: "Resume" })).toHaveAttribute("href", "/run?id=run%201");
    document.body.innerHTML = "";
    show(payment("short", { id: "pay 1" }));
    expect(screen.getByRole("link", { name: "Finish payment" })).toHaveAttribute("href", "/run?id=pay%201");
  });

  test("a running run has View", () => {
    active.run = { id: "run 1", kind: "consolidation" };
    const { card } = show(consolidation({ id: "run 1", status: "executing" }));
    expect(within(card).getByText("In progress")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute("href", "/run?id=run%201");
    expect(screen.queryByRole("link", { name: "Resume" })).not.toBeInTheDocument();
  });

  test.each(["done", "not-sent", "unsure"] as const)("a payment that is %s has nothing to finish", (outcome) => {
    show(payment(outcome));
    // Only the addresses are links.
    for (const link of screen.queryAllByRole("link")) expect(link).toHaveAccessibleName(/on the block explorer/);
  });

  test("an amount that isn't certain isn't shown as exact", () => {
    const { card } = show(payment("unsure"));
    expect(card).toHaveTextContent("Not confirmed");
    expect(card).not.toHaveTextContent("2,000.00");
    expect(card).toHaveTextContent("$2,007.62 used");
    document.body.innerHTML = "";
    const maybe = {
      code: ERROR_CODES.SEND_UNCERTAIN,
      title: "We can't tell if this was sent",
      message: "",
      recoverable: true,
      timestamp: 1,
    };
    const partial = show(
      consolidation({
        status: "partial",
        sourceTokens: [usdt(640), dai(512.33)],
        plan: [
          ...toBase("usdt", usdt(640), 639.5),
          ...toBase("dai", dai(512.33), 500, { status: "skipped", error: maybe }),
        ],
      }),
    );
    expect(partial.card).toHaveTextContent("At least 639.50 USDC");
    expect(partial.card).not.toHaveTextContent("$639.50");
  });

  test("a payment that wasn't sent shows what they were going to get", () => {
    expect(show(payment("not-sent")).card).toHaveTextContent("2,000.00 USDC");
  });

  test("what a paused consolidation will give is an estimate", () => {
    const { card } = show(
      consolidation({ status: "paused", sourceTokens: [usdt(640)], plan: toBase("usdt", usdt(640), 639.5) }),
    );
    expect(card).toHaveTextContent("~639.50 USDC");
    expect(card).toHaveTextContent("~$639.50");
  });

  test("the toggle says whether it is open, and the buttons in the card don't toggle it", async () => {
    const { user, onToggle } = show(consolidation({ status: "paused" }));
    const toggle = screen.getByRole("button", { name: /^Details of consolidation, Dec 17/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("link", { name: "Resume" }));
    expect(onToggle).not.toHaveBeenCalled();
    await user.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  test("a token named '<img src=x onerror=1>' shows as text", async () => {
    const symbol = "<img src=x onerror=1>";
    const fake = { ...usdt(640), symbol, name: symbol };
    await showOpen(consolidation({ sourceTokens: [fake], plan: toBase("fake", fake, 1) }));
    const card = screen.getByRole("article");
    expect(card).toHaveTextContent(`640.00 ${symbol}`);
    expect(card.querySelector("img[src='x']")).toBeNull();
  });
});

describe("open card", () => {
  test("a consolidation: what was used, what was received, the totals and the steps", async () => {
    await showOpen(consolidation());
    expect(screen.getByRole("button", { name: /^Details/ })).toHaveAttribute("aria-expanded", "true");
    expect(section("You used").getAllByRole("listitem")).toHaveLength(4);
    expect(section("You received").getByText("3,899.50")).toBeInTheDocument();
    const totals = section("Totals");
    expect(totals.getByText("Total cost")).toBeInTheDocument();
    expect(totals.getByText("Network fees")).toBeInTheDocument();
    expect(totals.getByRole("button", { name: "Fees and price changes" })).toHaveAttribute("aria-expanded", "false");
    expect(section("Steps").getAllByRole("link", { name: /View tx/ })).toHaveLength(6);
    expect(screen.getByRole("article")).toHaveTextContent("ID: consolidation-1");
    expect(screen.getByRole("article")).toHaveTextContent("6 steps");
  });

  test("an external wallet received it", async () => {
    await showOpen(
      consolidation({ destinationToken: usdc(0, 8453, RECIPIENT), destinationIsOwn: false, sourceTokens: [usdt(1)] }),
    );
    expect(section("The external wallet received").getByText("External")).toBeInTheDocument();
  });

  test("an old record whose wallet is connected now is yours", async () => {
    await showOpen(consolidation({ destinationIsOwn: undefined }));
    expect(screen.getByRole("region", { name: "You received" })).toBeInTheDocument();
  });

  test("a payment: You used, They received, You kept", async () => {
    await showOpen(payment());
    expect(screen.getByRole("region", { name: "You used" })).toBeInTheDocument();
    expect(section("They received").getByText("2,000.00")).toBeInTheDocument();
    expect(section("You kept").getByText("6.75")).toBeInTheDocument();
  });

  test("the recipient's address is short, as a link to the explorer", async () => {
    await showOpen(payment());
    expect(screen.queryByText(RECIPIENT)).not.toBeInTheDocument();
    expect(section("They received").getByRole("link")).toHaveAttribute(
      "href",
      expect.stringMatching(new RegExp(`^https://.+/address/${RECIPIENT}$`)),
    );
  });

  test("a payment without a mark isn't called external", async () => {
    await showOpen(payment("done", { payment: { recipient: RECIPIENT, amount: 2_000_000_000n } }));
    expect(screen.queryByText("External")).not.toBeInTheDocument();
  });

  test("a payment that is short: They'll receive exactly, and what is in your wallet for now", async () => {
    await showOpen(payment("short"));
    expect(section("They'll receive exactly").getByText("2,000.00")).toBeInTheDocument();
    expect(section("In your wallet for now").getByText("1,950.42")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "You kept" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "You used" })).toBeInTheDocument();
    expect(section("Totals").getByText("You used")).toBeInTheDocument();
    expect(screen.queryByText("You use")).not.toBeInTheDocument();
  });

  test("a payment that paused for another reason doesn't say where the money is", async () => {
    await showOpen(payment("paused"));
    expect(screen.getByRole("region", { name: "They'll receive exactly" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "In your wallet for now" })).not.toBeInTheDocument();
  });

  test("a payment that wasn't sent: what they were going to receive, and what you kept", async () => {
    await showOpen(payment("not-sent"));
    expect(section("They were going to receive").getByText("2,000.00")).toBeInTheDocument();
    expect(section("You kept").getByText("1,950.42")).toBeInTheDocument();
    expect(section("Totals").getByText("They received").nextSibling).toHaveTextContent("Nothing");
  });

  test("a replaced payment from a Safe: nothing says where the money is, paused or kept", async () => {
    const paused = safePayment({ status: "superseded", outcome: "replaced" }, ERROR_CODES.SAFE_TX_SUPERSEDED);
    const { unmount } = await showOpen(paused);
    expect(screen.queryByRole("region", { name: "In this Safe for now" })).not.toBeInTheDocument();
    unmount();

    const kept = withKeptMoney(paused, true);
    if (!kept) throw new Error("not kept");
    const { card } = await showOpen(kept);
    expect(card).toHaveTextContent("This request sent nothing.");
    expect(document.body.textContent).not.toMatch(/Kept in|kept|stayed|Not moved/i);
  });

  test("a payment nobody can confirm gives no amount", async () => {
    await showOpen(payment("unsure"));
    expect(section("They received").getByText("Not confirmed:")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "You kept" })).not.toBeInTheDocument();
  });

  test("a completed payment has Copy transaction link", async () => {
    await showOpen(payment());
    expect(screen.getByRole("button", { name: "Copy transaction link" })).toBeInTheDocument();
  });

  test("a paid payment with a skipped step: the link, the skipped step, and what wasn't used", async () => {
    const { card } = await showOpen(paidWithSkip());
    expect(within(card).getByRole("img", { name: "Completed" })).toBeInTheDocument();
    expect(card).not.toHaveTextContent("Partial");
    expect(screen.getByRole("button", { name: "Copy transaction link" })).toBeInTheDocument();
    expect(section("They received").getByText("2,000.00")).toBeInTheDocument();
    expect(section("Steps").getAllByText("Skipped").length).toBeGreaterThan(0);
    const unused = section("You used")
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("DAI"));
    expect(unused).toHaveTextContent("Not moved");
  });

  test.each([
    ["a consolidation", consolidation()],
    ["a payment that wasn't sent", payment("not-sent")],
    ["a payment nobody can confirm", payment("unsure")],
  ])("%s has no transaction link to copy", async (_name, state) => {
    await showOpen(state);
    expect(screen.queryByRole("button", { name: "Copy transaction link" })).not.toBeInTheDocument();
  });

  test("without saved values: 'Value not saved' and no totals", async () => {
    const { card } = await showOpen(consolidation({ prices: undefined }));
    expect(within(card).getByText("Value not saved")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Totals" })).not.toBeInTheDocument();
    expect(card).not.toHaveTextContent("$");
  });

  test("values follow the selected currency", async () => {
    localStorage.setItem("octocash:currency", JSON.stringify("EUR"));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CurrencyProvider>
          <MemoryRouter>
            <HistoryCard entry={entryOf(payment())} isOpen onToggle={vi.fn()} onDelete={vi.fn()} onDeleted={vi.fn()} />
          </MemoryRouter>
        </CurrencyProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole("region", { name: "Totals" });
    expect((await screen.findAllByText("1.000,00 €")).length).toBe(2); // the closed line and their card
    expect(section("Totals").getByText("1.003,81 €")).toBeInTheDocument();
    expect(screen.getByRole("article")).not.toHaveTextContent("$");
  });
});

describe("details that can't be loaded", () => {
  const SENTENCE = "The details couldn't be loaded. Reload the page to try again.";
  const props = { isOpen: true, onToggle: vi.fn(), onDeleted: vi.fn() };
  const card = (state: ConsolidationState, onDelete = vi.fn()) => (
    <MemoryRouter>
      <HistoryCard entry={entryOf(state)} {...props} onDelete={onDelete} />
    </MemoryRouter>
  );
  beforeEach(() => {
    details.fail = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    return () => error.mockRestore();
  });

  test("a paused run keeps its status line, Resume and Delete", async () => {
    const onDelete = vi.fn();
    const user = userEvent.setup();
    render(card(consolidation({ id: "run 1", status: "paused" }), onDelete));
    expect(await screen.findByText(SENTENCE)).toBeInTheDocument();
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getByText(/^It stopped before it finished/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Resume" })).toHaveAttribute("href", "/run?id=run%201");
    expect(screen.getByRole("article")).toHaveTextContent("3,899.50 USDC");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(onDelete).toHaveBeenCalledOnce());
  });

  test("they show again after the record changes", async () => {
    const { rerender } = render(card(consolidation({ status: "paused" })));
    expect(await screen.findByText(SENTENCE)).toBeInTheDocument();
    details.fail = false;
    rerender(card(consolidation()));
    expect(await screen.findByRole("region", { name: "Steps" })).toBeInTheDocument();
    expect(screen.queryByText(SENTENCE)).not.toBeInTheDocument();
  });
});

describe("delete", () => {
  test("asks first", async () => {
    const { user, onDelete, onToggle } = await showOpen(consolidation());
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete consolidation?" }));
    expect(onDelete).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(onDelete).toHaveBeenCalledOnce());
    expect(onToggle).not.toHaveBeenCalled();
  });

  test("a run in progress can't be deleted", async () => {
    active.run = { id: "consolidation-1", kind: "consolidation" };
    await showOpen(consolidation({ status: "executing" }));
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.getByText("A run in progress can't be deleted.")).toBeInTheDocument();
  });
});

describe("a claim that the first version saved without inputs", () => {
  const timeout = { code: ERROR_CODES.TIMEOUT, title: "Too long", message: "", recoverable: true, timestamp: 1 };
  test.each([
    ["pending", { status: "pending" }, "~100.00 USDC", "You receive", "~100.00"],
    ["failed", { status: "failed", error: timeout }, "~100.00 USDC", "You receive", "~100.00"],
    ["skipped", { status: "skipped" }, "~0.00 USDC", "You receive", "~0.00"],
    ["skipped, maybe sent", { status: "skipped", error: timeout }, "Not confirmed", "You receive", "Not confirmed:"],
    ["done", { status: "success" }, "100.00 USDC", "You received", "100.00"],
  ] as const)("%s: the amount, and no value that was never saved", async (_, claim, result, title, amount) => {
    const { card } = await showOpen(firstVersionClaim(claim));
    expect(within(card).getByTitle(result)).toHaveTextContent(result);
    expect(card).toHaveTextContent("Value not saved");
    expect(screen.getByRole("region", { name: title })).toHaveTextContent(amount);
    expect(card).not.toHaveTextContent("$");
    expect(screen.queryByRole("region", { name: "Totals" })).not.toBeInTheDocument();
  });
});

test("a name that is cut can be read with the mouse, and a click on it still opens the card", async () => {
  const long = { ...usdt(1), symbol: "VISIT-CLAIM-REWARDS-DOT-EXAMPLE-TOKEN" };
  const { card, user, onToggle } = show(consolidation({ sourceTokens: [long], plan: toBase("x", long, 1) }));
  const toggle = within(card).getByRole("button", { name: /^Details/ });
  const names = [within(card).getByTitle(`1.00 ${long.symbol}`), within(card).getByTitle("1.00 USDC")];
  for (const [index, name] of names.entries()) {
    // Above the toggle that covers the rest, or the browser never shows the title.
    expect(name).toHaveClass("relative", "z-10");
    expect((name as HTMLLabelElement).control).toBe(toggle);
    await user.click(name);
    expect(onToggle).toHaveBeenCalledTimes(index + 1);
  }
});

describe("a run that waits in a Safe", () => {
  const link = (name: string) => screen.getByRole("link", { name });

  test("history: both statuses need attention; Continue opens the run page", () => {
    waits.now = { kind: "ready", link: QUEUE };
    const { card } = show(waitingRun());
    expect(entryOf(waitingRun()).needsAttention).toBe(true);
    expect(card).toHaveTextContent("Ready to continue");
    expect(card).toHaveTextContent("Swap of USDT on Base: enough owners have signed.");
    expect(link("Continue")).toHaveAttribute("href", "/run?id=run-1");
    expect(screen.queryByRole("button", { name: "Copy link to sign" })).not.toBeInTheDocument();
  });

  test("waiting: the link to sign, and the run page", async () => {
    waits.now = { kind: "waiting", missing: 1, owners: [], link: QUEUE };
    const { card, user } = show(safePayment());
    expect(entryOf(safePayment()).needsAttention).toBe(true);
    expect(card).toHaveTextContent("Waiting for signatures");
    expect(link("View")).toHaveAttribute("href", "/run?id=run-1");
    expect(screen.queryByRole("link", { name: /Finish payment|Resume|Continue/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy link to sign" }));
    expect(await navigator.clipboard.readText()).toBe(QUEUE);
  });

  test("open: where the step stands, and the words of a Safe", async () => {
    waits.now = { kind: "waiting", missing: 1, owners: [], link: QUEUE };
    await showOpen(waitingRun());
    expect(section("Steps").getAllByRole("listitem")[0]).toHaveTextContent("Waiting for signatures: Swap");
    expect(screen.getByRole("region", { name: "From this Safe" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "This Safe receives" })).toBeInTheDocument();
  });

  test("a payment from a Safe that is short: what is in this Safe for now", async () => {
    await showOpen(safePayment(null, ERROR_CODES.PAYMENT_SHORTFALL));
    expect(screen.getByRole("region", { name: "In this Safe for now" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/your wallet/);
  });

  test("deleting it says that the request stays in the Safe", async () => {
    waits.now = { kind: "waiting", missing: 1, owners: [], link: QUEUE };
    const { user } = await showOpen(waitingRun());
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "The request stays in the Safe, where the owners can still execute it.",
    );
  });

  test("a finished run from a Safe has no words about a wallet", async () => {
    const { results: _, ...state } = safeRun();
    const plan = state.plan.map((step) => ({ ...step, status: "success" as const }));
    const results = Object.fromEntries(
      plan.map(({ id, chainId, outputToken }) => [
        id,
        { stepId: id, status: "success" as const, chainId, actualOutput: outputToken },
      ]),
    );
    await showOpen({ ...state, plan, results, status: "completed" });
    expect(screen.getByRole("region", { name: "Used from this Safe" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "This Safe received" })).toBeInTheDocument();
  });
});
