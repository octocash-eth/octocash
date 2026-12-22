import { type Address, parseUnits } from "viem";
import { beforeEach, expect, test, vi } from "vitest";
import { fetchSwapQuote } from "./delora";
import { getOwnQuote } from "./routing";
import { type SellRequest, sellQuote } from "./sell-quote";

vi.mock("./delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delora")>()),
  fetchSwapQuote: vi.fn(),
}));
vi.mock("./routing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./routing")>()),
  getOwnQuote: vi.fn(),
}));

const TOKEN = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const USDC = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const units = (n: string) => parseUnits(n, 18);
const usdc = (n: string) => parseUnits(n, 6);

/** 103 tokens of $1 would be needed for 100 USDC. */
const request = (over: Partial<SellRequest> = {}): SellRequest => ({
  chainId: 8453,
  token: TOKEN,
  decimals: 18,
  out: { token: USDC, decimals: 6 },
  amount: units("103"),
  max: units("1000"),
  price: 1,
  ...over,
});
/** Answers with what `give` says for an amount in whole tokens; null when there is no route. */
const own = (give: (amount: number) => number | null) =>
  vi.mocked(getOwnQuote).mockImplementation(async (input) => {
    const amount = give(Number(input.amount / 10n ** 14n) / 1e4);
    return amount === null ? null : ({ output: { amount: usdc(amount.toFixed(6)) } } as never);
  });
const delora = (give: (amount: number) => number) =>
  vi.mocked(fetchSwapQuote).mockImplementation(
    async (input) =>
      ({
        quote: { outputAmount: usdc(give(Number(input.amount / 10n ** 14n) / 1e4).toFixed(6)).toString() },
        fetchedAt: 0,
      }) as never,
  );

beforeEach(() => {
  vi.mocked(getOwnQuote).mockReset();
  vi.mocked(fetchSwapQuote).mockReset();
});

test("a good own route is enough: one quote, and Delora isn't asked", async () => {
  own((n) => n * 0.998);
  expect(await sellQuote(request())).toEqual({ amountIn: units("103"), amountOut: usdc("102.794") });
  expect(getOwnQuote).toHaveBeenCalledTimes(1);
  expect(fetchSwapQuote).not.toHaveBeenCalled();
});

test("a poor own route is compared with Delora, and the better one counts", async () => {
  own((n) => n * 0.5);
  delora((n) => n * 0.99);
  expect((await sellQuote(request()))?.amountOut).toBe(usdc("101.97"));
});

test("with too little to trade with, more is sold until it is enough", async () => {
  own((n) => n * 0.7);
  delora(() => 1);
  const found = await sellQuote(request());
  expect(found?.amountIn).toBeGreaterThan(units("103"));
  expect(found?.amountOut).toBeGreaterThanOrEqual(usdc("100"));
});

test("never more than there is, and an emptied pool gives what it has", async () => {
  own((n) => Math.min(n, 20));
  delora(() => 1);
  const found = await sellQuote(request({ max: units("150") }));
  expect(found?.amountOut).toBe(usdc("20"));
  expect(found?.amountIn).toBeLessThanOrEqual(units("150"));
});

test("null when nobody buys it; an error when that couldn't be asked", async () => {
  own(() => null);
  vi.mocked(fetchSwapQuote).mockRejectedValue(new Error("Request failed (500): UNKNOWN: No adapters available"));
  expect(await sellQuote(request())).toBeNull();
  vi.mocked(fetchSwapQuote).mockRejectedValue(new Error("Request failed (429): RATE_LIMIT"));
  await expect(sellQuote(request())).rejects.toThrow("429");
});

test("no wallet is named to Delora", async () => {
  own(() => null);
  delora((n) => n);
  await sellQuote(request());
  expect(vi.mocked(fetchSwapQuote).mock.calls[0][0].walletAddress).toMatch(/^0x0+$/);
});
