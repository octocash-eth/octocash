// @vitest-environment node
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GASZIP_DIRECT_DEPOSIT, getGasZipRefuelQuote } from "./gas-zip";

const from = "0x1111111111111111111111111111111111111111";
const to = "0x2222222222222222222222222222222222222222";
const calldata = `0x02${to.slice(2)}0037`;
const chain = (chain: number, short: number, price = 2000) => ({
  chain,
  short,
  price,
  decimals: 18,
  inbound: true,
  minInboundNative: 1,
  minOutboundNative: 1,
  maxInboundNative: 1e19,
  maxOutboundNative: 1e19,
});
const api = vi.fn();
const answer = (expected: number, overrides = {}) =>
  Response.json({
    quotes: [{ chain: 10, expected }],
    calldata,
    expires: Math.floor(Date.now() / 1000) + 60,
    ...overrides,
  });
const request = (target: bigint, maxDepositWei?: bigint) =>
  getGasZipRefuelQuote(8453, 10, target, from, to, { maxDepositWei });
let chains: ReturnType<typeof chain>[];
beforeEach(() => {
  chains = [chain(8453, 54), chain(10, 55), chain(137, 17, 0.2)];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => (url.endsWith("/chains") ? Response.json({ chains }) : api(url))),
  );
  api.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test("pays only the rounded-up shortfall on Base to OP", async () => {
  api.mockResolvedValueOnce(answer(19984803255185)).mockResolvedValueOnce(answer(20000000000001));
  const quote = await request(20000000000000n);
  expect(quote.tx).toEqual({ to: GASZIP_DIRECT_DEPOSIT, data: calldata, value: 20015208300649n });
  expect(quote.minDeliveredWei).toBe(20000000000000n);
});
test("converts POL to ETH before probing and respects minimums", async () => {
  chains[0].minInboundNative = 200000000000000;
  api.mockResolvedValueOnce(answer(0, { calldata: "0x010011", quotes: [{ chain: 137, expected: 2e18 }] }));
  const quote = await getGasZipRefuelQuote(8453, 137, 10n ** 18n, from, from);
  expect(quote.depositWei).toBe(200000000000000n);
  expect(quote.minimumApplied).toBe(true);
});
test("converts 1 POL at $0.20 to ETH at $2000", async () => {
  api.mockResolvedValueOnce(answer(0, { calldata: "0x010011", quotes: [{ chain: 137, expected: 1e18 }] }));
  expect((await getGasZipRefuelQuote(8453, 137, 10n ** 18n, from, from)).depositWei).toBe(100000000000000n);
});
test("cannot round a short JSON integer up to the target", async () => {
  api.mockResolvedValueOnce(
    new Response((await answer(123).text()).replace('"expected":123', '"expected":9007199254740995')),
  );
  await expect(request(9007199254740996n, 9007199254740996n)).rejects.toThrow(/insufficient|cap/i);
});
test.each([
  { calldata: "0x010037" },
  { calldata: `${calldata.slice(0, -2)}36` },
  { expires: 1 },
  { quotes: [{ chain: 1, expected: 999 }] },
  { error: "throttled" },
  { quotes: [] },
])("refuses bad quote %j", async (o) => {
  api.mockImplementation(() => answer(100, o));
  await expect(request(100n)).rejects.toThrow(/GasZipError/);
});
test("stops when the cap cannot cover delivery", async () => {
  api.mockImplementation(() => answer(99));
  await expect(request(100n, 101n)).rejects.toThrow(/cap/);
  expect(api).toHaveBeenCalledTimes(2);
});
test("bounds repeated underdelivery", async () => {
  api.mockImplementation(() => answer(99));
  await expect(request(100n)).rejects.toThrow(/insufficient/i);
  expect(api).toHaveBeenCalledTimes(3);
});
test("rejects invalid price and excessive output before quoting", async () => {
  chains[1].price = 0;
  await expect(request(100n)).rejects.toThrow(/GasZipError/);
  chains[1].price = 2000;
  await expect(request(10n ** 20n)).rejects.toThrow(/GasZipError/);
  expect(api).not.toHaveBeenCalled();
});
