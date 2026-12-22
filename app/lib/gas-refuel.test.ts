// @vitest-environment node
import type { Address } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("./gas-zip", () => ({
  getGasZipRefuelQuote: vi.fn(),
}));
vi.mock("./gas-delora", () => ({
  getDeloraRefuelQuote: vi.fn(),
}));
vi.mock("./gas", () => ({
  getNativeBalance: vi.fn(),
}));
vi.mock("~/data/supported-chains", () => ({
  chains: {
    1: { id: 1, name: "Ethereum", nativeCurrency: { symbol: "ETH", decimals: 18 } },
    10: { id: 10, name: "OP Mainnet", nativeCurrency: { symbol: "ETH", decimals: 18 } },
    100: { id: 100, name: "Gnosis", nativeCurrency: { symbol: "XDAI", decimals: 18 } },
    137: { id: 137, name: "Polygon", nativeCurrency: { symbol: "POL", decimals: 18 } },
  },
  transports: undefined,
}));

import { getNativeBalance } from "./gas";
import { getDeloraRefuelQuote } from "./gas-delora";
import { type GasRefuelQuote, type GasRefuelRecord, getGasRefuelQuote, waitForRefuelDelivery } from "./gas-refuel";
import { getGasZipRefuelQuote } from "./gas-zip";

const WALLET = "0x1111111111111111111111111111111111111111" as Address;
const RECIPIENT = "0x2222222222222222222222222222222222222222" as Address;

const quote = (provider: "gaszip" | "delora"): GasRefuelQuote => ({
  provider,
  fromChainId: 1,
  toChainId: 10,
  depositWei: 1_200_000_000_000_000n,
  expectedWei: 1_000_000_000_000_000n,
  minDeliveredWei: 900_000_000_000_000n,
  tx: { to: RECIPIENT, data: "0x", value: 1_200_000_000_000_000n },
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getGasRefuelQuote", () => {
  test("passes the original deficit and spending cap to Gas.zip", async () => {
    vi.mocked(getGasZipRefuelQuote).mockResolvedValue(quote("gaszip"));
    const options = { maxDepositWei: 1200000000000000n };
    const result = await getGasRefuelQuote(1, 10, 1n, WALLET, RECIPIENT, options);
    expect(result.provider).toBe("gaszip");
    expect(getGasZipRefuelQuote).toHaveBeenCalledWith(1, 10, 1n, WALLET, RECIPIENT, options);
  });
  test("asks Delora only as a fallback, for at most the same cap, and only after Gas.zip failed", async () => {
    const ask = (options: Parameters<typeof getGasRefuelQuote>[5]) =>
      getGasRefuelQuote(1, 10, 5n, WALLET, RECIPIENT, options);
    vi.mocked(getDeloraRefuelQuote).mockResolvedValue(quote("delora"));
    vi.mocked(getGasZipRefuelQuote).mockResolvedValue(quote("gaszip"));
    expect((await ask({ maxDepositWei: 9n, fallback: true })).provider).toBe("gaszip");

    vi.mocked(getGasZipRefuelQuote).mockRejectedValue(new Error("GasZipError: Quote: Insufficent Liquidity"));
    await expect(ask({ maxDepositWei: 9n })).rejects.toThrow(/Insufficent Liquidity/);
    await expect(ask({ fallback: true })).rejects.toThrow(/Insufficent Liquidity/);
    expect(getDeloraRefuelQuote).not.toHaveBeenCalled();

    expect((await ask({ maxDepositWei: 9n, fallback: true })).provider).toBe("delora");
    expect(getDeloraRefuelQuote).toHaveBeenCalledExactlyOnceWith(1, 10, 5n, WALLET, RECIPIENT, 9n);

    vi.mocked(getDeloraRefuelQuote).mockRejectedValue(new Error("DeloraRefuelError: Route unavailable"));
    await expect(ask({ maxDepositWei: 9n, fallback: true })).rejects.toThrow(/Insufficent Liquidity/);
  });
  test("throws GasRefuelError with the provider reason on failure", async () => {
    vi.mocked(getGasZipRefuelQuote).mockRejectedValue(new Error("ExternalAPIError: no adapters"));

    await expect(getGasRefuelQuote(1, 10, 10n ** 15n, WALLET, RECIPIENT)).rejects.toThrow(
      /GasRefuelError:.*ExternalAPIError: no adapters/,
    );
  });
});

describe("waitForRefuelDelivery", () => {
  const record: GasRefuelRecord = {
    provider: "gaszip",
    txHash: "0xdeposit",
    fromChainId: 1,
    toChainId: 10,
    toAddress: RECIPIENT,
    baselineWei: "1000",
    minDeliveredWei: "500",
  };

  test("new records require the absolute target even if the old threshold was cleared", async () => {
    vi.mocked(getNativeBalance).mockResolvedValueOnce(1500n).mockResolvedValueOnce(1600n);
    await waitForRefuelDelivery({ ...record, requiredBalanceWei: "1600" }, 10000, 1);
    expect(getNativeBalance).toHaveBeenCalledTimes(2);
  });
  test("legacy Delora deposits still use their original baseline", async () => {
    vi.mocked(getNativeBalance).mockResolvedValue(1500n);
    await waitForRefuelDelivery({ ...record, provider: "delora" }, 10000, 1);
  });
  test("resolves once the destination balance clears baseline + minDelivered", async () => {
    const seen: boolean[] = [];
    vi.mocked(getNativeBalance)
      .mockResolvedValueOnce(1000n) // below threshold (1500)
      .mockResolvedValueOnce(1600n); // landed

    await waitForRefuelDelivery(record, 10_000, 1, (d) => seen.push(d));

    expect(seen).toEqual([false, true]);
  });

  test("resolves immediately on retry when funds already arrived", async () => {
    vi.mocked(getNativeBalance).mockResolvedValue(10_000n);

    await expect(waitForRefuelDelivery(record, 10_000, 1)).resolves.toBeUndefined();
    expect(getNativeBalance).toHaveBeenCalledTimes(1);
  });

  test("keeps polling through transient RPC errors", async () => {
    vi.mocked(getNativeBalance).mockRejectedValueOnce(new Error("rpc down")).mockResolvedValueOnce(2000n);

    await expect(waitForRefuelDelivery(record, 10_000, 1)).resolves.toBeUndefined();
  });

  test("throws GAS_TOPUP_TIMEOUT when the deadline passes", async () => {
    vi.mocked(getNativeBalance).mockResolvedValue(0n);

    await expect(waitForRefuelDelivery(record, 5, 1)).rejects.toThrow(/GAS_TOPUP_TIMEOUT/);
  });

  test("rejects unsupported destination chains", async () => {
    await expect(waitForRefuelDelivery({ ...record, toChainId: 99999 }, 10, 1)).rejects.toThrow(
      /Unsupported destination chain/,
    );
  });
});
