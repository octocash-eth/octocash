import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { BASE, SAFE as RECORD_SAFE, YOU } from "test/safe-records";
import { getAddress } from "viem";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getSafeInfo } from "~/lib/api/safe-transaction-service";
import { useSpendableAccounts } from "./use-spendable-accounts";

vi.mock("~/lib/api/safe-transaction-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/safe-transaction-service")>()),
  getSafeInfo: vi.fn(),
}));
const connected = vi.hoisted(() => ["0x7A3f51C9b2E84d06F19a8bC35De27640fA91C8E2"]);
const smartAccounts = vi.hoisted(() => []);
vi.mock("./use-connected-addresses", () => ({ useConnectedAddresses: () => connected }));
vi.mock("./use-smart-accounts", () => ({ useSmartAccounts: () => ({ smartAccounts }) }));

// The records write it without its checksum.
const SAFE = getAddress(RECORD_SAFE.toLowerCase());
const KEY = "octocash:enabled-safes";
let client: QueryClient;
const show = () => {
  client = new QueryClient();
  return renderHook(() => useSpendableAccounts(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  }).result;
};
const info = { address: SAFE, owners: [YOU], threshold: 1, nonce: 0, version: "1.4.1" };

const OTHER = getAddress("0x2222222222222222222222222222222222222222");
const checkOf = (result: ReturnType<typeof show>, safe: string) => result.current.safeChecks.get(safe.toLowerCase());

afterEach(() => onlineManager.setOnline(true));
beforeEach(() => {
  localStorage.clear();
  vi.mocked(getSafeInfo)
    .mockReset()
    .mockImplementation(async (chainId) => (chainId === BASE ? info : null));
});

test("accounts and Safes are apart; the Safes people already added stay", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase(), "garbage"]));
  const result = show();
  expect(result.current.enabledSafes).toEqual([SAFE]);
  expect(result.current.safeStatus).toBe("loading");
  await waitFor(() => expect(result.current.safeStatus).toBe("ready"));
  expect(result.current.accountAddresses).toEqual([YOU]);
  expect(result.current.safes.map(({ address }) => address)).toEqual([SAFE]);
  expect(result.current.accounts.get(SAFE.toLowerCase())?.kind).toBe("safe");
});

test("a network that doesn't answer gives an error, and the Safe stays", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase()]));
  vi.mocked(getSafeInfo).mockRejectedValue(new Error("down"));
  const result = show();
  await waitFor(() => expect(result.current.safeStatus).toBe("error"));
  expect(result.current.enabledSafes).toEqual([SAFE]);
  expect(result.current.safes).toEqual([]);
});

test("saves the chosen Safes in lowercase, each once", async () => {
  const result = show();
  expect(result.current.safeStatus).toBe("ready");
  act(() => result.current.changeEnabledSafes({ add: [SAFE, SAFE.toLowerCase() as typeof SAFE], remove: [] }));
  expect(JSON.parse(localStorage.getItem(KEY) ?? "")).toEqual([SAFE.toLowerCase()]);
  await waitFor(() => expect(result.current.safes).toHaveLength(1));
});

test("a change goes on from what is saved, also when this page didn't hear of it yet", () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase()]));
  const result = show();
  localStorage.setItem(KEY, JSON.stringify([OTHER.toLowerCase(), YOU.toLowerCase()]));
  act(() => result.current.changeEnabledSafes({ add: [], remove: [YOU] }));
  expect(JSON.parse(localStorage.getItem(KEY) ?? "")).toEqual([OTHER.toLowerCase()]);
});

test("a network where the Safe isn't, as it said before, isn't missed when it fails", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase()]));
  const result = show();
  await waitFor(() => expect(result.current.safeStatus).toBe("ready"));
  expect(result.current.hasUncheckedSafes).toBe(false);
  const fail = (failing: (chainId: number) => boolean) => {
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
      if (failing(chainId)) throw new Error("down");
      return chainId === BASE ? info : null;
    });
    return act(() => client.refetchQueries());
  };
  await fail((chainId) => chainId !== BASE);
  await waitFor(() => expect(result.current.safeStatus).toBe("error"));
  expect(result.current.hasUncheckedSafes).toBe(false);
  // Only what failed is asked again, so everything has to answer first.
  await fail(() => false);
  await waitFor(() => expect(result.current.safeStatus).toBe("ready"));
  await fail((chainId) => chainId === BASE);
  await waitFor(() => expect(result.current.hasUncheckedSafes).toBe(true));
});

test("a network that never answered is missed", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase()]));
  vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
    if (chainId !== BASE) throw new Error("down");
    return info;
  });
  const result = show();
  await waitFor(() => expect(result.current.safeStatus).toBe("error"));
  expect(result.current.hasUncheckedSafes).toBe(true);
});

test("offline, with nothing read: not ready, and the Safe counts as not read", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase()]));
  onlineManager.setOnline(false);
  const result = show();
  expect(result.current.safeStatus).toBe("error");
  expect(checkOf(result, SAFE)?.status).toBe("unread");
  // It goes on by itself.
  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(checkOf(result, SAFE)).toEqual({ status: "read", failedChainIds: [] }));
  expect(result.current.safeStatus).toBe("ready");
});

test("each Safe is judged on its own", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase(), OTHER.toLowerCase()]));
  vi.mocked(getSafeInfo).mockImplementation(async (chainId, safe) => {
    if (safe === OTHER) throw new Error("down");
    return chainId === BASE ? { ...info, owners: [OTHER] } : null;
  });
  const result = show();
  await waitFor(() => expect(result.current.safeStatus).toBe("error"));
  expect(checkOf(result, SAFE)).toEqual({ status: "read", failedChainIds: [] });
  expect(checkOf(result, OTHER)?.failedChainIds).toContain(BASE);
  expect([...result.current.partlyReadSafes]).toEqual([OTHER.toLowerCase()]);
});

test("a check that fails later: the Safe still shows, but planning gets only what was checked", async () => {
  localStorage.setItem(KEY, JSON.stringify([SAFE.toLowerCase()]));
  const result = show();
  await waitFor(() => expect(result.current.safes).toHaveLength(1));
  vi.mocked(getSafeInfo).mockRejectedValue(new Error("down"));
  act(() => result.current.checkSafesAgain());
  // Nothing failed yet, so there is nothing to ask again.
  expect(result.current.isCheckingSafes).toBe(false);
  await act(() => client.refetchQueries());
  await waitFor(() => expect(result.current.safeStatus).toBe("error"));
  expect(Object.keys(result.current.safes[0].deployments)).toEqual([String(BASE)]);
  expect(result.current.shownAccounts.get(SAFE.toLowerCase())).toBe(result.current.safes[0]);
  // Still a Safe, never taken for a wallet, but one that can't act anywhere.
  expect(result.current.accounts.get(SAFE.toLowerCase())).toMatchObject({ kind: "safe", deployments: {} });
  expect(result.current.partlyReadSafes.size).toBe(0);
});
