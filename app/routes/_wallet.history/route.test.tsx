import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { stringify } from "superjson";
import { consolidation, dai, finishedRuns, paidWithSkip, payment, toBase, usdt, WALLET_A } from "test/history-records";
import { ANA, hash, inService, onChain, SAFE, safePayment, waitingRun, YOU } from "test/safe-records";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { RunsHistory } from "~/components/history/runs-history";
import { getPendingSafeTxs, getSafeTx } from "~/lib/api/safe-transaction-service";
import {
  forgetUnsavedConsolidations,
  getSnapshot,
  saveConsolidationRecord,
  storeConsolidation,
  storedRecord,
} from "~/lib/consolidation-store";
import { allSends, forgetUnsavedSends } from "~/lib/open-sends";
import { ACTIVE_RUN_KEY, acquireRunLock } from "~/lib/run-lock";
import { readSafeInfo } from "~/lib/safe";
import type { ConsolidationState, StepAnswer } from "~/lib/types";
import History, { meta } from "./route";

// The real records, in the real localStorage; only the wallet and the run that is going on are replaced.
const active = vi.hoisted(() => ({ run: null as { id: string; kind: "consolidation" | "payment" } | null }));
vi.mock("~/context/run-provider", () => ({ useActiveRun: () => active.run }));
vi.mock("~/components/run/run-bar", () => ({ RunBar: () => null }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useConfig: () => ({}),
  useAccount: () => ({ addresses: [WALLET_A], isConnected: true }),
  useEnsName: () => ({ data: undefined }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));
// A card that throws while it draws, whatever the reason.
vi.mock("~/components/run/run-summary", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/components/run/run-summary")>();
  return {
    ...original,
    receivedText: (state: ConsolidationState, tense: "will" | "did") => {
      if (state.id === "breaks" && state.destinationIsOwn) throw new Error("can't draw this");
      return original.receivedText(state, tense);
    },
  };
});
vi.mock("~/lib/api/safe-transaction-service", () => ({ getSafeTx: vi.fn(), getPendingSafeTxs: vi.fn() }));
vi.mock("~/lib/safe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/safe")>()),
  readSafeInfo: vi.fn(),
}));
vi.mock("~/hooks/use-token", () => ({ useToken: () => ({ data: undefined }) }));
vi.mock("~/components/site", () => ({ SiteHeader: () => <header /> }));
vi.mock("~/utils/meta", () => ({
  generateMeta: vi.fn(() => [
    { title: "History" },
    { name: "description", content: "View your consolidation transaction history" },
    { name: "robots", content: "noindex" },
  ]),
}));

const flags = vi.hoisted(() => ({ safes: true }));
vi.mock("~/data/features", () => ({
  get SAFES_ENABLED() {
    return flags.safes;
  },
}));
beforeEach(() => {
  flags.safes = true;
});

const KEY = "octocash:consolidations";

/** Viewport: `matchMedia` answers for the app's only query, "at least 768 px wide". */
function setViewport(kind: "desktop" | "mobile") {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: kind === "desktop",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

let client = new QueryClient();
/** The main History, or the one of a Safe. */
let view: "main" | "safe" = "main";
const IN_SAFE = { kind: "safe", safe: SAFE } as const;
const page = () => (
  <QueryClientProvider client={client}>
    <MemoryRouter>{view === "main" ? <History /> : <RunsHistory scope={IN_SAFE} headingLevel="h2" />}</MemoryRouter>
  </QueryClientProvider>
);
function show(...records: ConsolidationState[]) {
  localStorage.setItem(KEY, stringify(Object.fromEntries(records.map((record) => [record.id, record]))));
  return { user: userEvent.setup(), ...render(page()) };
}
const cards = () => screen.queryAllByRole("article");
const toggleOf = (card: HTMLElement) => within(card).getByRole("button", { name: /^Details/ });
const stepsIn = (card: HTMLElement) => within(card).findByRole("region", { name: "Steps" });
const openSearch = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: "Search" }));
const search = () => screen.getByRole("textbox", { name: "Search history" });
/** The open panel with all filters. */
const filtersPanel = () => within(screen.getByRole("dialog", { name: "Filters" }));
const openFilters = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: /^Filters/ }));
const filterGroup = (name: string) => within(filtersPanel().getByRole("group", { name }));
const optionsOf = (name: string) =>
  filterGroup(name)
    .getAllByRole("button")
    .map((option) => option.textContent);
const storedIds = () => Object.keys(getSnapshot()).sort();

const looks = vi.hoisted(() => ({ asked: [] as string[], answer: { kind: "checking" } as StepAnswer }));
vi.mock("~/lib/look-up", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/look-up")>()),
  lookUpStep: vi.fn(async (_step: unknown, { id }: ConsolidationState) => {
    looks.asked.push(id);
    return looks.answer;
  }),
}));

test("a payment that may have been sent is looked up, and the card says what the chain does", async () => {
  looks.answer = { kind: "sent", hash: `0x${"cd".repeat(32)}`, isFinal: true };
  show(payment("unsure", { id: "maybe" }), consolidation({ id: "done", updatedAt: 1 }));
  await waitFor(() => expect(screen.getAllByRole("img", { name: "Completed" })).toHaveLength(2));
  expect(document.body.textContent).not.toMatch(/Not confirmed|Checking/);
  expect(looks.asked).toEqual(["maybe"]);
  // The answer is only for the page.
  expect(getSnapshot().maybe).not.toHaveProperty("answers");
  expect(getSnapshot().maybe.status).toBe("partial");
});

const paused = (id: string) => consolidation({ id, status: "paused" });
/** Paused, with its last bridge not claimed yet. */
const toClaim = (id: string) => {
  const { plan } = consolidation();
  return consolidation({
    id,
    status: "paused",
    plan: [...plan.slice(0, -1), { ...plan[plan.length - 1], status: "pending" }],
  });
};
/** Opens the menu and its question. */
async function askToClear(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "More history options" }));
  await user.click(await screen.findByRole("menuitem", { name: "Clear all history" }));
  return screen.findByRole("dialog", { name: "Clear all history?" });
}

beforeEach(() => {
  view = "main";
  localStorage.clear();
  client = new QueryClient();
  forgetUnsavedConsolidations();
  forgetUnsavedSends();
  active.run = null;
  setViewport("desktop");
});

describe("meta", () => {
  test("returns meta tags with noIndex", () => {
    expect(meta()).toEqual([
      { title: "History" },
      { name: "description", content: "View your consolidation transaction history" },
      { name: "robots", content: "noindex" },
    ]);
  });
});

describe("empty page", () => {
  test("says so and links to the dashboard", () => {
    show();
    expect(screen.getByRole("heading", { name: "History" })).toBeInTheDocument();
    expect(screen.getByText("No consolidations yet")).toBeInTheDocument();
    expect(screen.getByText("Run a consolidation to see it here.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Start consolidating" })).toHaveAttribute("href", "/dashboard");
  });

  test("has no menu, search or filters", () => {
    show();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  test("a record that can't be read is left out and the page still opens", () => {
    show(consolidation(), { id: "damaged" } as ConsolidationState);
    expect(cards()).toHaveLength(1);
  });
});

describe("damaged records", () => {
  /** A record to break: nothing about its shape is checked. */
  type Loose = ReturnType<typeof JSON.parse>;
  const seed = (records: Record<string, unknown>) => localStorage.setItem(KEY, stringify(records));
  const warn = vi.spyOn(console, "warn");
  beforeEach(() => {
    warn.mockReset().mockImplementation(() => {});
  });
  afterAll(() => warn.mockRestore());

  test("a record that is null doesn't take the page down", () => {
    seed({ a: consolidation({ id: "a" }), b: null });
    render(page());
    expect(cards()).toHaveLength(1);
  });

  test("the page, its search and its open cards work next to damaged records, and each is named once", async () => {
    const broken: [record: ConsolidationState, change: (record: Loose) => void][] = [
      [consolidation({ id: "page-symbol" }), (record) => delete record.sourceTokens[0].symbol],
      [consolidation({ id: "page-decimals" }), (record) => Object.assign(record.destinationToken, { decimals: "x" })],
      [consolidation({ id: "page-wallet" }), (record) => delete record.destinationToken.walletAddress],
      [consolidation({ id: "page-date" }), (record) => Object.assign(record, { updatedAt: Number.NaN })],
      [consolidation({ id: "page-step" }), (record) => delete record.plan[0].inputTokens[0].symbol],
      [payment("not-sent", { id: "page-unsent" }), (record) => delete record.payment.amount],
      // Only this one shows: a hash is optional.
      [consolidation({ id: "page-hash" }), (record) => Object.assign(record.results.eth, { transactionHash: null })],
    ];
    seed(
      Object.fromEntries(
        [
          consolidation({ id: "good" }),
          ...broken.map(([record, change]) => {
            const copy = structuredClone(record);
            change(copy);
            return copy;
          }),
        ].map((record) => [record.id, record]),
      ),
    );
    const user = userEvent.setup();
    render(page());
    expect(cards()).toHaveLength(2);
    await openSearch(user);
    await user.type(search(), "consolidation");
    expect(cards()).toHaveLength(2);
    for (const card of cards()) await user.click(toggleOf(card));
    for (const card of cards()) expect(await stepsIn(card)).toBeInTheDocument();
    const named = warn.mock.calls.map(([text]) => String(text));
    for (const id of ["symbol", "decimals", "wallet", "date", "step", "unsent"])
      expect(named.filter((text) => text.includes(`page-${id}`))).toHaveLength(1);
  });

  test("a card that breaks says so and can be deleted; the rest of the page works", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { user } = show(consolidation({ id: "breaks" }), consolidation({ id: "good", updatedAt: 1 }));
    expect(cards()).toHaveLength(2);
    const [card, other] = cards();
    expect(card).toHaveTextContent("This record can't be shown.");
    await user.click(toggleOf(other));
    expect(await stepsIn(other)).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(storedIds()).toEqual(["good"]));
    expect(screen.queryByText("This record can't be shown.")).not.toBeInTheDocument();
    await vi.waitFor(() => expect(screen.getByRole("group", { name: "Runs" })).toHaveFocus());
    error.mockRestore();
  });
});

test("a card that broke shows again after its record changes", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  show(consolidation({ id: "breaks" }));
  expect(cards()[0]).toHaveTextContent("This record can't be shown.");
  act(() => {
    // In the same month, so it is the same card.
    localStorage.setItem(KEY, stringify({ breaks: consolidation({ id: "breaks", destinationIsOwn: false }) }));
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  });
  expect(screen.queryByText("This record can't be shown.")).not.toBeInTheDocument();
  expect(cards()[0]).toHaveTextContent("3,899.50 USDC");
  error.mockRestore();
});

describe("a run in progress whose id isn't known", () => {
  // Storage is full: the tab that runs holds the lock, but couldn't save which run it is.
  const REFUSAL = "A run is in progress. Try again when it's done.";
  async function withUnknownRun(test: () => Promise<void>) {
    const release = await acquireRunLock("somewhere");
    localStorage.removeItem(ACTIVE_RUN_KEY);
    try {
      await test();
    } finally {
      release?.();
    }
  }

  test("nothing is deleted until it is done", async () => {
    const { user } = show(paused("maybe-running"));
    await user.click(toggleOf(cards()[0]));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = within(await screen.findByRole("dialog"));
    await withUnknownRun(async () => {
      await user.click(dialog.getByRole("button", { name: "Delete" }));
      expect(await dialog.findByRole("alert")).toHaveTextContent(REFUSAL);
      expect(storedIds()).toEqual(["maybe-running"]);
    });
    await user.click(dialog.getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(storedIds()).toEqual([]));
  });

  test("nothing is cleared until it is done", async () => {
    const { user } = show(paused("maybe-running"), consolidation({ id: "done" }));
    const dialog = within(await askToClear(user));
    await withUnknownRun(async () => {
      await user.click(dialog.getByRole("button", { name: "Clear all" }));
      expect(await dialog.findByRole("alert")).toHaveTextContent(REFUSAL);
      expect(storedIds()).toEqual(["done", "maybe-running"]);
    });
    await user.click(dialog.getByRole("button", { name: "Clear all" }));
    await vi.waitFor(() => expect(storedIds()).toEqual([]));
  });

  test("this tab knows its own run, so the others can go", async () => {
    active.run = { id: "mine", kind: "consolidation" };
    const { user } = show(consolidation({ id: "mine", status: "executing" }), consolidation({ id: "done" }));
    const dialog = within(await askToClear(user));
    await withUnknownRun(async () => {
      await user.click(dialog.getByRole("button", { name: "Clear all" }));
      await vi.waitFor(() => expect(storedIds()).toEqual(["mine"]));
    });
  });
});

describe("list", () => {
  test("counts the runs, with those that need attention first and the rest by month", () => {
    show(consolidation({ id: "a" }), toClaim("b"), payment());
    expect(screen.getByRole("status")).toHaveTextContent("2 consolidations, 1 payment");
    const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual(["Needs attention", "December 2026"]);
    expect(within(cards()[0]).getByRole("link", { name: "Resume" })).toBeInTheDocument();
  });

  test("a run that is only paused is with the rest, and can still go on", () => {
    show(consolidation({ id: "a" }), paused("b"));
    const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual(["December 2026"]);
    expect(screen.getByRole("link", { name: "Resume" })).toHaveAttribute("href", "/run?id=b");
  });

  test("10 entries per page; attention isn't split over pages", async () => {
    const { user } = show(...Array.from({ length: 11 }, (_, i) => toClaim(`paused-${i}`)), ...finishedRuns(12));
    expect(cards()).toHaveLength(21);
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(cards()).toHaveLength(2);
    expect(screen.queryByText("Needs attention")).not.toBeInTheDocument();
  });

  test("a search or a filter goes back to the first page", async () => {
    const { user } = show(...finishedRuns(25), paused("p"));
    await user.click(screen.getByRole("button", { name: "Go to last page" }));
    expect(screen.getByText("Page 3 of 3")).toBeInTheDocument();
    await openSearch(user);
    await user.type(search(), "usdt");
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Go to last page" }));
    await openFilters(user);
    await user.click(filterGroup("Status").getByRole("button", { name: "Completed" }));
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument();
  });

  test("deleting the last entry of the last page shows the page before", async () => {
    const { user } = show(...finishedRuns(11));
    await user.click(screen.getByRole("button", { name: "Go to last page" }));
    expect(cards()).toHaveLength(1);
    await user.click(toggleOf(cards()[0]));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(cards()).toHaveLength(10));
    expect(screen.queryByText(/^Page/)).not.toBeInTheDocument();
  });
});

describe("expand and collapse", () => {
  test("a card is closed by default, and opens and closes", async () => {
    const { user } = show(consolidation());
    const [card] = cards();
    expect(toggleOf(card)).toHaveAttribute("aria-expanded", "false");
    expect(within(card).queryByRole("region", { name: "Steps" })).not.toBeInTheDocument();
    await user.click(toggleOf(card));
    expect(await stepsIn(card)).toBeInTheDocument();
    expect(toggleOf(card)).toHaveAttribute("aria-expanded", "true");
    await user.click(toggleOf(card));
    expect(within(card).queryByRole("region", { name: "Steps" })).not.toBeInTheDocument();
  });

  test("cards open independently", async () => {
    const { user } = show(...finishedRuns(2));
    for (const card of cards()) await user.click(toggleOf(card));
    for (const card of cards()) expect(await stepsIn(card)).toBeInTheDocument();
  });
});

describe("delete", () => {
  async function askToDelete(user: ReturnType<typeof userEvent.setup>) {
    await user.click(toggleOf(cards()[0]));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    return within(await screen.findByRole("dialog", { name: "Delete consolidation?" }));
  }

  test("confirming removes the record", async () => {
    const { user } = show(consolidation({ id: "delete-me" }), payment("done", { id: "keep-me", updatedAt: 1 }));
    const dialog = await askToDelete(user);
    expect(dialog.getByText(/This will permanently delete this consolidation/)).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(storedIds()).toEqual(["keep-me"]));
    expect(cards()).toHaveLength(1);
  });

  test("canceling keeps it", async () => {
    const { user } = show(consolidation({ id: "keep-me" }));
    const dialog = await askToDelete(user);
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(storedIds()).toEqual(["keep-me"]);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toHaveFocus());
  });

  test("focus goes to the list after it, also when nothing is left", async () => {
    const { user } = show(consolidation({ id: "a" }), consolidation({ id: "b" }));
    for (const left of [1, 0]) {
      const dialog = await askToDelete(user);
      await user.click(dialog.getByRole("button", { name: "Delete" }));
      await vi.waitFor(() => expect(cards()).toHaveLength(left));
      await vi.waitFor(() => expect(screen.getByRole("group", { name: "Runs" })).toHaveFocus());
    }
    expect(screen.getByText("No consolidations yet")).toBeInTheDocument();
  });

  test("not when it started while the question was open", async () => {
    const { user } = show(consolidation({ id: "started", status: "paused" }));
    const dialog = await askToDelete(user);
    const release = await acquireRunLock("started");
    try {
      await user.click(dialog.getByRole("button", { name: "Delete" }));
      expect(await dialog.findByText("A run in progress can't be deleted.")).toBeInTheDocument();
      expect(storedIds()).toEqual(["started"]);
    } finally {
      release?.();
    }
  });
});

describe("clear all", () => {
  test("'Clear all history' is in the menu, asks, names the number of unfinished runs, and keeps a running one", async () => {
    active.run = { id: "running", kind: "consolidation" };
    const { user } = show(
      consolidation({ id: "running", status: "executing" }),
      consolidation({ id: "done" }),
      paused("paused-1"),
      payment("short", { id: "paused-2" }),
    );
    expect(screen.queryByText("Clear all history")).not.toBeInTheDocument();
    const dialog = within(await askToClear(user));
    expect(dialog.getByText(/2 unfinished runs will be lost/)).toBeInTheDocument();
    expect(dialog.getByText(/The run in progress stays/)).toBeInTheDocument();
    expect(storedIds()).toHaveLength(4);
    await user.click(dialog.getByRole("button", { name: "Clear all" }));
    await vi.waitFor(() => expect(storedIds()).toEqual(["running"]));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("focus goes to the title after it: the menu is gone", async () => {
    const { user } = show(consolidation());
    const dialog = within(await askToClear(user));
    await user.click(dialog.getByRole("button", { name: "Clear all" }));
    await vi.waitFor(() => expect(screen.getByRole("heading", { name: "History" })).toHaveFocus());
  });

  test("without unfinished runs it doesn't mention them", async () => {
    const { user } = show(consolidation());
    const dialog = within(await askToClear(user));
    expect(dialog.queryByText(/unfinished/)).not.toBeInTheDocument();
    expect(dialog.queryByText(/in progress/)).not.toBeInTheDocument();
  });

  test("canceling keeps everything", async () => {
    const { user } = show(consolidation({ id: "a" }));
    const dialog = within(await askToClear(user));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(storedIds()).toEqual(["a"]);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "More history options" })).toHaveFocus());
  });

  test("keeps a run that started while the question was open", async () => {
    const { user } = show(paused("started"), consolidation({ id: "done" }));
    const dialog = within(await askToClear(user));
    const release = await acquireRunLock("started");
    try {
      await user.click(dialog.getByRole("button", { name: "Clear all" }));
      await vi.waitFor(() => expect(storedIds()).toEqual(["started"]));
    } finally {
      release?.();
    }
  });
});

describe("when what was sent can't be remembered", () => {
  /** Stopped in a version that kept its sends in the run only. */
  const open = (id: string) => {
    const state = paused(id);
    const plan = state.plan.map((step, index) =>
      index === 0
        ? {
            ...step,
            status: "failed" as const,
            attempt: { nonce: 5, startedAt: 1, sent: [{ hash: "0x01" as const, isFinalCall: true }] },
          }
        : step,
    );
    return { ...state, plan, prices: {} };
  };
  const fill = () => {
    const setItem = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "octocash:sends") throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
  };

  test("nothing is deleted or cleared, and the page says why", async () => {
    const { user } = show(open("a"), open("b"));
    const full = fill();
    try {
      await user.click(toggleOf(cards()[0]));
      await user.click(await screen.findByRole("button", { name: "Delete" }));
      const dialog = within(await screen.findByRole("dialog"));
      await user.click(dialog.getByRole("button", { name: "Delete" }));
      expect(await dialog.findByRole("alert")).toHaveTextContent(
        "This run wasn't deleted. Your browser's storage is full, so we can't remember what it sent. Delete another run first, then try again.",
      );
      await user.click(dialog.getByRole("button", { name: "Cancel" }));
      const all = within(await askToClear(user));
      await user.click(all.getByRole("button", { name: "Clear all" }));
      expect(await all.findByRole("alert")).toHaveTextContent(
        "Nothing was deleted. Your browser's storage is full, so we can't remember what they sent, and that may still go through.",
      );
      expect(storedIds()).toEqual(["a", "b"]);
    } finally {
      full.mockRestore();
    }
  });

  test("Clear all deletes the runs that leave nothing to remember, and says that the other one stayed", async () => {
    const { user } = show(open("a"), consolidation({ id: "done" }), consolidation({ id: "done-2" }));
    const full = fill();
    try {
      const all = within(await askToClear(user));
      await user.click(all.getByRole("button", { name: "Clear all" }));
      expect(await all.findByRole("alert")).toHaveTextContent(
        "1 run stayed, and the others are deleted. Your browser's storage is full, so we can't remember what it sent, and that may still go through.",
      );
      expect(all.queryByText(/will be lost/)).not.toBeInTheDocument(); // it stayed, so that isn't true
      expect(storedIds()).toEqual(["a"]);
    } finally {
      full.mockRestore();
    }
  });

  test("from full storage to a History that saves again, by doing what it says", async () => {
    const { user } = show(consolidation({ id: "done" }), consolidation({ id: "done-2" }));
    const setItem = Storage.prototype.setItem;
    const sizeOf = () => Object.values({ ...localStorage }).reduce((sum, value) => sum + String(value).length, 0);
    const limit = sizeOf();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (sizeOf() - (this.getItem(key)?.length ?? 0) + value.length > limit) {
        throw new DOMException("full", "QuotaExceededError");
      }
      setItem.call(this, key, value);
    });
    try {
      // This one never fitted, so only this tab has it, and deleting it makes no room.
      act(() => void saveConsolidationRecord(open("stuck")));
      expect([storedRecord("stuck"), storedRecord("done")?.id]).toEqual([undefined, "done"]);
      const remove = async (index: number) => {
        const button = screen.queryByRole("button", { name: "Delete" });
        if (!button) await user.click(toggleOf(cards()[index]));
        await user.click(await screen.findByRole("button", { name: "Delete" }));
        const dialog = within(await screen.findByRole("dialog"));
        await user.click(dialog.getByRole("button", { name: "Delete" }));
        return dialog;
      };
      const isStuck = (card: HTMLElement) => within(card).queryByText("Paused") !== null;
      const dialog = await remove(cards().findIndex(isStuck));
      expect(await dialog.findByRole("alert")).toHaveTextContent("Delete a finished run first, then try again.");
      await user.click(dialog.getByRole("button", { name: "Cancel" }));
      await user.click(toggleOf(cards().find(isStuck) as HTMLElement));

      await remove(cards().findIndex((card) => !isStuck(card)));
      await vi.waitFor(() => expect(storedIds()).toHaveLength(2));
      await remove(cards().findIndex(isStuck));
      await vi.waitFor(() => expect(storedIds()).toHaveLength(1));
      expect(storedIds()).not.toContain("stuck");
      // What it sent is remembered, and there is room for a new run again.
      const state = open("new");
      expect(allSends()).toMatchObject([{ runId: "stuck", hashes: ["0x01"] }]);
      expect(storeConsolidation({ ...state, plan: state.plan.slice(0, 1) })).toBe(true);
    } finally {
      full.mockRestore();
    }
  });
});

describe("search and filters", () => {
  const records = () => [consolidation(), payment(), payment("not-sent", { id: "payment-2" })];

  test("searches, and says how many are left", async () => {
    const { user } = show(...records());
    await openSearch(user);
    await user.type(search(), "external");
    expect(cards()).toHaveLength(2);
    expect(screen.getByRole("status")).toHaveTextContent("2 of 3 results");
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(cards()).toHaveLength(3);
  });

  test("no match: 'Nothing matches' and Clear filters", async () => {
    const { user } = show(...records());
    await openSearch(user);
    await user.type(search(), "zzz");
    expect(screen.getByText("Nothing matches")).toBeInTheDocument();
    expect(cards()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(cards()).toHaveLength(3);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  test("one Filters button: types, statuses, tokens and chains offer what occurs, and only that", async () => {
    const { user } = show(...records());
    await openFilters(user);
    expect(optionsOf("Type")).toEqual(["Consolidations", "Payments"]);
    expect(optionsOf("Status")).toEqual(["Completed", "Not sent"]);
    expect(optionsOf("Chains")).toHaveLength(4);
    for (const name of ["Arbitrum One", "Base", "OP Mainnet", "Polygon"])
      expect(filterGroup("Chains").getByRole("button", { name })).toBeInTheDocument();
    await user.click(filterGroup("Status").getByRole("button", { name: "Not sent" }));
    expect(cards()).toHaveLength(1);
    expect(filterGroup("Status").getByRole("button", { name: "Not sent" })).toHaveAttribute("aria-pressed", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filters, 1 on" })).toBeInTheDocument();
  });

  test("what is on shows beside the count, and goes one by one or all at once", async () => {
    const { user } = show(...records());
    await openFilters(user);
    await user.click(filterGroup("Type").getByRole("button", { name: "Payments" }));
    await user.click(filterGroup("Status").getByRole("button", { name: "Completed" }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 3 results");
    await user.click(screen.getByRole("button", { name: /^Remove filter: ?Completed$/ }));
    expect(cards()).toHaveLength(2);
    // Not lost with the button.
    expect(document.body).not.toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(cards()).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /^Remove filter/ })).not.toBeInTheDocument();
  });

  test("a filter with nothing to choose between isn't there", async () => {
    const at = (updatedAt: number, id: string) => consolidation({ id, updatedAt });
    const now = Date.now();
    const { user } = show(at(now, "a"), at(now - 10 * 24 * 60 * 60 * 1000, "b"));
    await openFilters(user);
    expect(filtersPanel().queryByRole("group", { name: "Type" })).not.toBeInTheDocument();
    expect(filtersPanel().queryByRole("group", { name: "Status" })).not.toBeInTheDocument();
    // Both are of the last 30 days.
    expect(optionsOf("Date")).toEqual(["Last 7 days"]);
  });

  test("the search opens from its button, and closes when it is left empty", async () => {
    const { user } = show(...records());
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Search" });
    await user.click(button);
    expect(search()).toHaveFocus();
    expect(button).toHaveAttribute("aria-expanded", "true");
    await user.click(button);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    await user.click(button);
    await user.type(search(), "external");
    expect(cards()).toHaveLength(2);
    // What hides something stays on screen.
    await user.click(document.body);
    expect(search()).toHaveValue("external");
    await user.click(button);
    expect(search()).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(cards()).toHaveLength(3);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  test("one run has nothing to search or filter", () => {
    show(consolidation());
    expect(screen.queryByRole("button", { name: "Search" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Filters/ })).not.toBeInTheDocument();
  });

  test("a selected value stays among the options when its last entry goes", async () => {
    const { user } = show(consolidation({ id: "a" }), payment());
    await openFilters(user);
    await user.click(filterGroup("Type").getByRole("button", { name: "Payments" }));
    await user.click(filterGroup("Wallets").getByRole("button", { name: /0x9E21/ }));
    const other = consolidation({ id: "a", sourceTokens: [usdt(1)], plan: toBase("x", usdt(1), 1) });
    act(() => {
      localStorage.setItem(KEY, stringify({ a: other }));
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    });
    expect(screen.getByText("Nothing matches")).toBeInTheDocument();
    expect(filterGroup("Type").getByRole("button", { name: "Payments" })).toHaveAttribute("aria-pressed", "true");
    const wallet = filterGroup("Wallets").getByRole("button", { name: /0x9E21/ });
    expect(wallet).toHaveAttribute("aria-pressed", "true");
    // Whose it was isn't known anymore.
    expect(screen.getByRole("dialog", { name: "Filters" })).not.toHaveTextContent("External");
    await user.click(wallet);
    expect(filtersPanel().queryByRole("button", { name: /0x9E21/ })).not.toBeInTheDocument();
  });

  test("a selected status, token and chain stay too", async () => {
    const eurOnPolygon = { ...dai(5), symbol: "EURX" };
    const { user } = show(
      consolidation({ id: "a", sourceTokens: [usdt(1)], plan: toBase("x", usdt(1), 1) }),
      consolidation({ id: "b", status: "paused", sourceTokens: [eurOnPolygon], plan: toBase("y", eurOnPolygon, 5) }),
    );
    const chosen = [
      ["Status", "Paused"],
      ["Tokens", "EURX"],
      ["Chains", "Polygon"],
    ];
    await openFilters(user);
    for (const [filter, name] of chosen) await user.click(filterGroup(filter).getByRole("button", { name }));
    await user.keyboard("{Escape}");
    await user.click(toggleOf(cards()[0]));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Nothing matches")).toBeInTheDocument();
    for (const [, name] of chosen)
      expect(screen.getByRole("button", { name: new RegExp(`^Remove filter: ?${name}$`) })).toBeInTheDocument();
    await openFilters(user);
    for (const [filter, name] of chosen)
      expect(filterGroup(filter).getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
  });

  test("the wallets are yours or external", async () => {
    const { user } = show(...records());
    await openFilters(user);
    expect(filtersPanel().getByRole("group", { name: "Wallets" })).toHaveTextContent(
      /Your wallets.*0x7A3f\.\.C8E2.*0x1d94\.\.4Ba6.*External wallets.*0x9E21\.\.b7D4/,
    );
  });

  test("a paid payment with a skipped step is under Completed", async () => {
    const { user } = show(paidWithSkip(), consolidation({ id: "p", status: "partial" }));
    await openFilters(user);
    await user.click(filterGroup("Status").getByRole("button", { name: "Completed" }));
    expect(cards()).toHaveLength(1);
    expect(within(cards()[0]).getByText("Payment")).toBeInTheDocument();
  });

  test("one period at a time", async () => {
    const { user } = show(...records(), consolidation({ id: "old", updatedAt: new Date(2020, 1, 1).getTime() }));
    await openFilters(user);
    const period = (name: string) => filterGroup("Date").getByRole("button", { name });
    await user.click(period("Last 7 days"));
    await user.click(period("Last 12 months"));
    expect(period("Last 7 days")).toHaveAttribute("aria-pressed", "false");
    expect(period("Last 12 months")).toHaveAttribute("aria-pressed", "true");
  });

  test("mobile: one Filters button with the number of active filters", async () => {
    setViewport("mobile");
    const { user } = show(...records());
    expect(screen.queryByRole("button", { name: "Status" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const panel = within(await screen.findByRole("dialog", { name: "Filters" }));
    await user.click(panel.getByRole("button", { name: "Payments" }));
    await user.click(panel.getByRole("button", { name: "Completed" }));
    expect(panel.getByRole("button", { name: "Payments" })).toHaveAttribute("aria-pressed", "true");
    await user.click(panel.getByRole("button", { name: "Show 1 result" }));
    expect(screen.getByRole("button", { name: "Filters, 2 on" })).toBeInTheDocument();
    expect(cards()).toHaveLength(1);
  });

  test("a change by another tab shows", () => {
    show(consolidation());
    const more = consolidation({ id: "b", sourceTokens: [usdt(1)], plan: toBase("x", usdt(1), 1) });
    act(() => {
      localStorage.setItem(KEY, stringify({ b: more, a: consolidation({ id: "a" }) }));
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    });
    expect(cards()).toHaveLength(2);
  });
});

describe("runs that wait in a Safe", () => {
  const signed = (...hashes: string[]) =>
    vi
      .mocked(getSafeTx)
      .mockImplementation(async (_, txHash) => inService(hashes.includes(txHash) ? [YOU, ANA] : [YOU]));
  beforeEach(() => {
    vi.mocked(readSafeInfo).mockReset().mockResolvedValue(onChain());
    vi.mocked(getPendingSafeTxs).mockReset().mockResolvedValue([]);
    vi.mocked(getSafeTx).mockReset();
    view = "safe";
  });

  test("main History has only runs of accounts; a Safe's History only its own", async () => {
    view = "main";
    const { unmount } = show({ ...waitingRun(), id: "of-safe" }, consolidation({ id: "of-wallets" }));
    expect(cards()).toHaveLength(1);
    expect(screen.queryByText("Waiting for signatures")).not.toBeInTheDocument();
    unmount();
    view = "safe";
    render(page());
    expect(cards()).toHaveLength(1);
    expect(screen.getAllByText("Waiting for signatures").length).toBeGreaterThan(0);
    expect(screen.getAllByText("This Safe").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Wallets/ })).not.toBeInTheDocument();
    await act(async () => {});
  });

  test("clearing one History leaves the runs of the other, and says that a request still waits in the Safe", async () => {
    const { user, unmount } = show({ ...waitingRun(), id: "of-safe" }, consolidation({ id: "of-wallets" }));
    let dialog = within(await askToClear(user));
    expect(dialog.getByText(/This will permanently delete the runs of this Safe/)).toBeInTheDocument();
    expect(dialog.getByText(/A request (still|may still) waits? in this Safe\./)).toBeInTheDocument();
    await act(async () => {
      await user.click(dialog.getByRole("button", { name: "Clear all" }));
    });
    expect(storedIds()).toEqual(["of-wallets"]);
    unmount();

    localStorage.clear();
    view = "main";
    const again = show({ ...waitingRun(), id: "of-safe" }, consolidation({ id: "of-wallets" }));
    dialog = within(await askToClear(again.user));
    expect(dialog.getByText(/The runs of your Safes stay\./)).toBeInTheDocument();
    await act(async () => {
      await again.user.click(dialog.getByRole("button", { name: "Clear all" }));
    });
    expect(storedIds()).toEqual(["of-safe"]);
  });

  test("a Safe without runs says so", () => {
    show(consolidation({ id: "of-wallets" }));
    expect(screen.getByText("Nothing here yet")).toBeInTheDocument();
    expect(screen.getByText("What you send or consolidate from this Safe will show up here.")).toBeInTheDocument();
  });

  test("looked up, shown by month, and found by their status", async () => {
    signed(hash(70));
    const { user } = show(
      { ...waitingRun(), id: "ready" },
      { ...safePayment({ safeTxHash: hash(80) }), id: "waiting" },
      consolidation(),
    );
    const list = screen.getByRole("group", { name: "Runs" });
    expect(within(list).queryByText("Needs attention")).not.toBeInTheDocument();
    expect(within(list).getAllByText("Waiting for signatures")).toHaveLength(2);
    expect(await within(list).findByText("Ready to continue")).toBeInTheDocument();
    expect(within(list).getAllByText("Waiting for signatures")).toHaveLength(1);
    expect(within(list).getByRole("link", { name: "Continue" })).toHaveAttribute("href", "/run?id=ready");
    expect(getSafeTx).toHaveBeenCalledTimes(2);

    await openSearch(user);
    await user.type(search(), "ready to continue");
    expect(cards()).toHaveLength(1);
    await user.clear(search());
    await openFilters(user);
    await user.click(filterGroup("Status").getByRole("button", { name: "Waiting for signatures" }));
    expect(cards()).toHaveLength(1);
  });

  test("nothing is asked for runs that don't wait, or that go on now", async () => {
    active.run = { id: "running", kind: "consolidation" };
    show(consolidation(), paused("paused"), { ...waitingRun({}, undefined, { status: "executing" }), id: "running" });
    await act(async () => {});
    expect(readSafeInfo).not.toHaveBeenCalled();
    expect(getSafeTx).not.toHaveBeenCalled();
  });
});

test("with Safes off, the runs of a Safe are in the main History, so that they can be finished", async () => {
  flags.safes = false;
  const { user } = show({ ...waitingRun(), id: "of-safe" }, consolidation({ id: "of-wallets" }));
  expect(cards()).toHaveLength(2);
  const dialog = await askToClear(user);
  expect(dialog).not.toHaveTextContent("The runs of your Safes stay.");
  expect(dialog).toHaveTextContent("wait in a Safe.");
  await user.click(within(dialog).getByRole("button", { name: "Clear all" }));
  await waitFor(() => expect(storedIds()).toEqual([]));
});
