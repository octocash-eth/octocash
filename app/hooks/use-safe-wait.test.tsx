import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  ANA,
  BEN,
  hash,
  inService,
  NEW_OWNER,
  neverPosted,
  onChain,
  QUEUE,
  safePayment,
  safeRun,
  waitingRun,
  YOU,
} from "test/safe-records";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getPendingSafeTxs, getSafeTx } from "~/lib/api/safe-transaction-service";
import { findSafeExecution, readSafeInfo } from "~/lib/safe";
import { type ConsolidationState, ERROR_CODES } from "~/lib/types";
import { useSafeWait, useSafeWaits } from "./use-safe-wait";

const wallet = vi.hoisted(() => ({ connected: [] as string[] }));
vi.mock("~/hooks/use-connected-addresses", () => ({ useConnectedAddresses: () => wallet.connected }));
vi.mock("~/lib/api/safe-transaction-service", () => ({ getSafeTx: vi.fn(), getPendingSafeTxs: vi.fn() }));
vi.mock("~/lib/safe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/safe")>()),
  readSafeInfo: vi.fn(),
  findSafeExecution: vi.fn(),
}));

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const waitOf = (state: ConsolidationState | null) => renderHook(() => useSafeWait(state), { wrapper });
/** The first answer about a run. */
async function answer(state: ConsolidationState) {
  const { result } = waitOf(state);
  await waitFor(() => expect(result.current?.kind).not.toBe("checking"));
  return result.current;
}
function setVisible(isVisible: boolean) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(isVisible ? "visible" : "hidden");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
}

beforeEach(() => {
  client = new QueryClient();
  wallet.connected = [YOU];
  vi.mocked(readSafeInfo).mockReset().mockResolvedValue(onChain());
  vi.mocked(getSafeTx)
    .mockReset()
    .mockResolvedValue(inService([YOU]));
  vi.mocked(getPendingSafeTxs).mockReset().mockResolvedValue([]);
  vi.mocked(findSafeExecution).mockReset().mockResolvedValue({ kind: "none" });
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("not waiting", () => {
  test.each<[string, ConsolidationState | null]>([
    ["no run", null],
    ["a plan", safeRun()],
    ["a run that is over", waitingRun({}, undefined, { status: "partial" })],
    ["a request that was never posted", waitingRun(neverPosted(), ERROR_CODES.SAFE_QUEUE_BLOCKED)],
    ["a Safe step that stopped before its request", waitingRun({}, undefined, { metadata: {} })],
  ])("%s: null, and nothing is asked", (_, state) => {
    expect(waitOf(state).result.current).toBeNull();
    expect(readSafeInfo).not.toHaveBeenCalled();
    expect(getSafeTx).not.toHaveBeenCalled();
  });
});

describe("waiting", () => {
  test("one more signature: who signed, who didn't, and which one is you", async () => {
    expect(await answer(waitingRun())).toEqual({
      kind: "waiting",
      missing: 1,
      owners: [
        { address: YOU, signed: true, isYou: true },
        { address: ANA, signed: false, isYou: false },
        { address: BEN, signed: false, isYou: false },
      ],
      link: QUEUE,
    });
  });

  test("every connected wallet that is an owner is you", async () => {
    wallet.connected = [YOU.toLowerCase(), BEN.toLowerCase()];
    const wait = await answer(waitingRun());
    expect(wait?.kind === "waiting" && wait.owners.map(({ isYou }) => isYou)).toEqual([true, false, true]);
  });

  test("a lower threshold or a new owner is picked up", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [YOU, ANA, BEN, NEW_OWNER], threshold: 3 }));
    expect(await answer(waitingRun())).toMatchObject({ kind: "waiting", missing: 2, owners: { length: 4 } });

    client.clear();
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ threshold: 1 }));
    expect(await answer(waitingRun())).toMatchObject({ kind: "ready" });
  });

  test("a signature of someone who is no longer an owner doesn't count", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [YOU, BEN] }));
    vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA]));
    const saved = [YOU, ANA].map((owner) => ({ owner, signature: "0x5170" as const }));
    expect(await answer(waitingRun({ confirmations: saved }))).toMatchObject({ kind: "waiting", missing: 1 });
  });

  test("an owner who was removed sees that they can no longer sign", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [ANA, BEN] }));
    expect(await answer(waitingRun())).toMatchObject({ kind: "not-owner", link: QUEUE });
  });

  test("a removed owner can still continue what the others signed", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [ANA, BEN] }));
    vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA, BEN]));
    expect(await answer(waitingRun())).toMatchObject({ kind: "ready" });
  });

  test("a request that replaced one that would have failed says so", async () => {
    expect(await answer(waitingRun({ refreshed: true }))).toMatchObject({ kind: "waiting", isRefreshed: true });
  });

  test("the service doesn't have it: the others can't see it", async () => {
    vi.mocked(getSafeTx).mockResolvedValue(null);
    expect(await answer(waitingRun())).toMatchObject({ kind: "not-in-queue" });
  });

  test("a run that stopped when the tab closed waits too", async () => {
    const state = waitingRun({}, undefined, { status: "executing" });
    const plan = state.plan.map((step) => (step.status === "failed" ? { ...step, status: "executing" } : step));
    expect(await answer({ ...state, plan: plan as ConsolidationState["plan"] })).toMatchObject({ kind: "waiting" });
  });
});

describe("enough signatures", () => {
  beforeEach(() => void vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA])));

  test("ready when it is next", async () => {
    expect(await answer(waitingRun())).toMatchObject({ kind: "ready" });
  });

  test("a record left as executing by a refused send isn't being sent", async () => {
    expect(await answer(waitingRun({ status: "executing" }, ERROR_CODES.USER_REJECTED))).toMatchObject({
      kind: "ready",
    });
  });

  test("the Safe refused a signature before: ready, but that is known", async () => {
    expect(await answer(waitingRun({}, ERROR_CODES.SAFE_SIGNATURE_REFUSED))).toMatchObject({
      kind: "ready",
      isRefused: true,
    });
  });

  test("an earlier one waiting: blocked", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 6 }));
    vi.mocked(getPendingSafeTxs).mockResolvedValue([inService([ANA], { nonce: 6, safeTxHash: hash(60) })]);
    expect(await answer(waitingRun())).toEqual({ kind: "blocked", by: "earlier", link: QUEUE });
  });

  test("the earlier ones were deleted: blocked by their numbers", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 6 }));
    vi.mocked(getPendingSafeTxs).mockResolvedValue([inService([YOU, ANA])]);
    expect(await answer(waitingRun())).toMatchObject({ kind: "blocked", by: "numbers" });
  });

  test("blocked, and the queue can't be read: nothing is said about what waits", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 6 }));
    vi.mocked(getPendingSafeTxs).mockRejectedValue(new Error("down"));
    expect(await answer(waitingRun())).toEqual({ kind: "blocked", link: QUEUE });
  });

  test("one signature is enough now, and another one has the same number: blocked", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ threshold: 1 }));
    vi.mocked(getPendingSafeTxs).mockResolvedValue([inService([ANA], { safeTxHash: hash(71) })]);
    expect(await answer(waitingRun())).toMatchObject({ kind: "blocked", by: "same-number" });
    // An earlier version of our own doesn't count, as when sending.
    client.clear();
    expect(await answer(waitingRun({ replacedTxHashes: [hash(71)] }))).toMatchObject({ kind: "ready" });
  });
});

describe("its number is used", () => {
  beforeEach(() => void vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 8 })));

  test("executed elsewhere, also an earlier version of it", async () => {
    vi.mocked(findSafeExecution).mockResolvedValue({ kind: "success", hash: hash(1) });
    expect(await answer(waitingRun({ replacedTxHashes: [hash(69)] }))).toMatchObject({ kind: "executed" });
    expect(vi.mocked(findSafeExecution).mock.calls[0][0].replacedTxHashes).toEqual([hash(69)]);
  });

  test("replaced only when the chain shows another transaction", async () => {
    expect(await answer(waitingRun())).toMatchObject({ kind: "replaced" });
  });

  test("the chain can't tell: not called replaced", async () => {
    vi.mocked(findSafeExecution).mockRejectedValue(new Error("no state"));
    expect(await answer(waitingRun())).toMatchObject({ kind: "unsure" });
  });

  test("ours was executed and failed: not called replaced", async () => {
    vi.mocked(findSafeExecution).mockResolvedValue({ kind: "failure", hash: hash(1) });
    expect(await answer(waitingRun())).toMatchObject({ kind: "failed" });
  });

  test("a saved 'replaced' is looked up again", async () => {
    vi.mocked(findSafeExecution).mockResolvedValue({ kind: "success", hash: hash(1) });
    const state = waitingRun({ status: "superseded" }, ERROR_CODES.SAFE_TX_SUPERSEDED);
    expect(await answer(state)).toMatchObject({ kind: "executed" });
  });
});

test("executed, says the service, before the chain shows it", async () => {
  vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA], { isExecuted: true, transactionHash: hash(1) }));
  expect(await answer(waitingRun())).toMatchObject({ kind: "executed" });
});

describe("a request the service refused", () => {
  const refused = { status: "superseded" as const };
  test("isn't waited for", async () => {
    const { result } = waitOf(waitingRun(refused, ERROR_CODES.SAFE_SERVICE_ERROR));
    await waitFor(() => expect(result.current).toBeNull());
  });
  test("isn't in the queue, also when the owner of the run was removed", async () => {
    vi.mocked(readSafeInfo).mockResolvedValue(onChain({ owners: [ANA, BEN] }));
    vi.mocked(getSafeTx).mockResolvedValue(null);
    expect(await answer(waitingRun())).toEqual({ kind: "not-in-queue", isFormerOwner: true, link: QUEUE });
  });
  test("but an earlier version of it can still be executed", async () => {
    const state = waitingRun({ ...refused, replacedTxHashes: [hash(69)] }, ERROR_CODES.SAFE_SERVICE_ERROR);
    expect(await answer(state)).toMatchObject({ kind: "not-in-queue" });
  });
});

describe("unreachable", () => {
  test("the service is down: who signed when it was saved, and no guess about the rest", async () => {
    vi.mocked(getSafeTx).mockRejectedValue(new Error("down"));
    expect(await answer(waitingRun())).toEqual({ kind: "unreachable", signed: [YOU], link: QUEUE });
  });

  test("the chain is down: the same", async () => {
    vi.mocked(readSafeInfo).mockRejectedValue(new Error("down"));
    expect(await answer(waitingRun())).toMatchObject({ kind: "unreachable", signed: [YOU] });
  });

  test("the saved signatures are enough without the service", async () => {
    vi.mocked(getSafeTx).mockRejectedValue(new Error("down"));
    const confirmations = [YOU, ANA].map((owner) => ({ owner, signature: "0x5170" as const }));
    expect(await answer(waitingRun({ confirmations }))).toMatchObject({ kind: "ready" });
  });
});

test("nothing it sees changes the run", async () => {
  vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA]));
  const state = waitingRun();
  const before = structuredClone(state);
  await answer(state);
  expect(state).toEqual(before);
});

test("no requests while the tab is hidden; every 15 seconds otherwise", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const asked = () => vi.mocked(getSafeTx).mock.calls.length;
  setVisible(true);
  const { result } = waitOf(waitingRun());
  await waitFor(() => expect(result.current?.kind).toBe("waiting"));
  expect(asked()).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(14_000));
  expect(asked()).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(asked()).toBe(2);

  setVisible(false);
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(asked()).toBe(2);
  expect(result.current?.kind).toBe("waiting");

  setVisible(true);
  await waitFor(() => expect(asked()).toBe(3));
});

test("a service that stops answering: after the time limit 'ready' doesn't stay", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA]));
  const run = waitingRun();
  const runs = [run];
  const { result } = renderHook(() => useSafeWaits(runs), { wrapper });
  await waitFor(() => expect(result.current.get(run.id)?.kind).toBe("ready"));

  const real = await vi.importActual<typeof import("~/lib/api/safe-transaction-service")>(
    "~/lib/api/safe-transaction-service",
  );
  vi.mocked(getSafeTx).mockImplementation(real.getSafeTx);
  vi.stubGlobal(
    "fetch",
    (_: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );
  await act(() => vi.advanceTimersByTimeAsync(40_000));
  expect(result.current.get(run.id)?.kind).toBe("unreachable");
  vi.unstubAllGlobals();
});

test("opened in a hidden tab: nothing is asked until it shows", async () => {
  setVisible(false);
  const { result } = waitOf(waitingRun());
  await act(async () => {});
  expect(getSafeTx).not.toHaveBeenCalled();
  expect(result.current).toEqual({ kind: "checking", link: QUEUE });
  setVisible(true);
  await waitFor(() => expect(result.current?.kind).toBe("waiting"));
});

test("a final answer isn't asked for again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 8 }));
  const { result } = waitOf(waitingRun());
  await waitFor(() => expect(result.current?.kind).toBe("replaced"));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(readSafeInfo).toHaveBeenCalledTimes(1);
});

test("what used its number can't be read: looked up again after five minutes, not every 15 seconds", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(readSafeInfo).mockResolvedValue(onChain({ nonce: 8 }));
  vi.mocked(findSafeExecution).mockRejectedValue(new Error("no state"));
  const states = [waitingRun()];
  const { result } = renderHook(() => [useSafeWait(states[0]), useSafeWaits(states).get("run-1")], { wrapper });
  await waitFor(() => expect(result.current.map((wait) => wait?.kind)).toEqual(["unsure", "unsure"]));
  await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
  expect(findSafeExecution).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(80_000));
  expect(findSafeExecution).toHaveBeenCalledTimes(2);
});

test("a request the service refused, that nobody has, is looked up once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const states = [waitingRun({ status: "superseded" }, ERROR_CODES.SAFE_SERVICE_ERROR)];
  const { result } = renderHook(() => [useSafeWait(states[0]), useSafeWaits(states).get("run-1")], { wrapper });
  await waitFor(() => expect(result.current).toEqual([null, undefined]));
  await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(getSafeTx).toHaveBeenCalledTimes(1);
});

test("a run that just stopped is looked up again, also when the last answer is fresh", async () => {
  const before = waitingRun();
  const { result, rerender } = renderHook(({ state }: { state: ConsolidationState | null }) => useSafeWait(state), {
    wrapper,
    initialProps: { state: before as ConsolidationState | null },
  });
  await waitFor(() => expect(result.current?.kind).toBe("waiting"));
  rerender({ state: null }); // it runs
  vi.mocked(getSafeTx).mockResolvedValue(inService([YOU, ANA]));
  const plan = before.plan.map((step) =>
    step.error ? { ...step, error: { ...step.error, timestamp: Date.now() + 1 } } : step,
  );
  rerender({ state: { ...before, plan } });
  await waitFor(() => expect(result.current?.kind).toBe("ready"));
});

describe("several runs", () => {
  const second = () => ({ ...safePayment({ safeTxHash: hash(80), safeNonce: 8 }), id: "run-2" });

  test("one after another, and the run page uses the same answers", async () => {
    let answerFirst = (_: ReturnType<typeof inService>) => {};
    const first = new Promise<ReturnType<typeof inService>>((resolve) => {
      answerFirst = resolve;
    });
    vi.mocked(getSafeTx).mockImplementation((_, txHash) =>
      txHash === hash(70) ? first : Promise.resolve(inService([YOU, ANA])),
    );
    const states = [waitingRun(), second()];
    const { result } = renderHook(() => useSafeWaits(states), { wrapper });
    expect(result.current.get("run-1")).toMatchObject({ kind: "checking" });
    await waitFor(() => expect(getSafeTx).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(getSafeTx).toHaveBeenCalledTimes(1);

    answerFirst(inService([YOU]));
    await waitFor(() => expect(result.current.get("run-1")).toMatchObject({ kind: "waiting" }));
    await waitFor(() => expect(result.current.get("run-2")?.kind).not.toBe("checking"));
    expect(getSafeTx).toHaveBeenCalledTimes(2);

    const page = waitOf(states[0]);
    expect(page.result.current).toMatchObject({ kind: "waiting" });
    await act(async () => {});
    expect(getSafeTx).toHaveBeenCalledTimes(2);
  });

  test("every 15 seconds, and only while the page shows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setVisible(true);
    const asked = () => vi.mocked(getSafeTx).mock.calls.length;
    const states: ConsolidationState[] = [waitingRun(), second(), safeRun()];
    const { result } = renderHook(() => useSafeWaits(states), { wrapper });
    await waitFor(() => expect(result.current.get("run-2")?.kind).not.toBe("checking"));
    expect(result.current.has("run-3")).toBe(false);
    expect(asked()).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(15_500));
    expect(asked()).toBe(4);
    setVisible(false);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(asked()).toBe(4);
  });
});
