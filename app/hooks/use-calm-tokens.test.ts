import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { TokenAmount } from "~/lib/types";
import { MAX_WAIT_MS, QUIET_MS, useCalmTokens } from "./use-calm-tokens";

const token = (symbol: string) =>
  ({ symbol, chainId: 1, token: `0x${symbol}`, walletAddress: "0x1", amount: 1n }) as unknown as TokenAmount;
const prices = new Map<string, number>();
const usdOf = ({ symbol }: TokenAmount) => prices.get(symbol);

beforeEach(() => {
  vi.useFakeTimers();
  prices.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

function start(symbols: string[]) {
  const props = (list: string[], isReading = true, owner = "me") => ({
    tokens: list.map(token),
    usdOf,
    isReading,
    owner,
  });
  const { result, rerender } = renderHook(useCalmTokens, { initialProps: props(symbols) });
  return {
    shown: () => result.current.map(({ symbol }) => symbol).join(" "),
    read: (...args: Parameters<typeof props>) => rerender(props(...args)),
    wait: (ms: number) => act(() => vi.advanceTimersByTime(ms)),
  };
}

test("what comes in quickly is shown together, once it is quiet", () => {
  const { shown, read, wait } = start([]);
  read(["A"]);
  wait(100);
  read(["B", "A"]);
  wait(QUIET_MS - 1);
  expect(shown()).toBe("");
  wait(1);
  expect(shown()).toBe("B A");
});

test("news that keeps coming doesn't hold the list for longer than the maximum", () => {
  const { shown, read, wait } = start([]);
  const list: string[] = [];
  for (let ms = 0; ms < MAX_WAIT_MS; ms += 200) {
    expect(shown()).toBe("");
    list.push(`T${ms}`);
    read([...list]);
    wait(200);
  }
  expect(shown()).toBe(list.join(" "));
});

test("a price is news too", () => {
  const { shown, read, wait } = start(["A", "B"]);
  prices.set("B", 5);
  read(["B", "A"]);
  expect(shown()).toBe("A B");
  wait(QUIET_MS);
  expect(shown()).toBe("B A");
});

test("when everything is read, and for another wallet, nothing is held back", () => {
  const { shown, read } = start(["A"]);
  read(["A", "B"]);
  expect(shown()).toBe("A");
  read(["C"], true, "somebody else");
  expect(shown()).toBe("C");
  read(["C", "D"], true, "somebody else");
  expect(shown()).toBe("C");
  read(["C", "D"], false, "somebody else");
  expect(shown()).toBe("C D");
});
