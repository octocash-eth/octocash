// @vitest-environment node
import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { USDC } from "~/data/token-contracts";
import { getOwnQuote } from "~/lib/routing";
import { checkDeloraRoutableToUsdc } from "./delora";
import { checkRoutableToUsdc } from "./routability";

vi.mock("~/lib/routing", () => ({ getOwnQuote: vi.fn() }));
vi.mock("./delora", () => ({ checkDeloraRoutableToUsdc: vi.fn() }));

const TOKEN = "0x1111111111111111111111111111111111111111" as Address;
const probe = (chainId: number) => ({ chainId, token: TOKEN, decimals: 18, unitaryPrice: 2 });

describe("checkRoutableToUsdc", () => {
  beforeEach(() => {
    vi.mocked(getOwnQuote).mockReset();
    vi.mocked(checkDeloraRoutableToUsdc).mockReset().mockResolvedValue(false);
  });

  test("routability passes when only the own router finds a route", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue({} as never);
    expect(await checkRoutableToUsdc(probe(1))).toBe(true);
    expect(checkDeloraRoutableToUsdc).not.toHaveBeenCalled();
    const [input, target, ctx] = vi.mocked(getOwnQuote).mock.calls[0];
    expect(input.amount).toBe(500000000000000000n);
    expect(input.walletAddress).toBe(zeroAddress);
    expect(target.token).toBe(USDC[1]);
    expect(ctx).toEqual({ maxFeePerGas: 0n });
  });

  test("falls back to Delora when the own router finds nothing", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(null);
    vi.mocked(checkDeloraRoutableToUsdc).mockResolvedValue(true);
    expect(await checkRoutableToUsdc(probe(1))).toBe(true);
  });

  test("own-router errors do not break the check", async () => {
    vi.mocked(getOwnQuote).mockRejectedValue(new Error("rpc down"));
    vi.mocked(checkDeloraRoutableToUsdc).mockResolvedValue(true);
    expect(await checkRoutableToUsdc(probe(1))).toBe(true);
  });

  test("an aborted probe runs neither router", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await checkRoutableToUsdc(probe(1), controller.signal)).toBe(false);
    expect(getOwnQuote).not.toHaveBeenCalled();
    expect(checkDeloraRoutableToUsdc).not.toHaveBeenCalled();
  });

  test("not routable when neither finds a route", async () => {
    vi.mocked(getOwnQuote).mockResolvedValue(null);
    expect(await checkRoutableToUsdc(probe(1))).toBe(false);
  });
});
