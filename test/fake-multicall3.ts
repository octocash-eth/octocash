import {
  type Abi,
  type Address,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  hexToBigInt,
  multicall3Abi,
} from "viem";
import { vi } from "vitest";

export const FAKE_MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

export interface FakeCall {
  address: Address;
  functionName: string;
  args: readonly unknown[];
}
export type FakeResult = { status: "success"; result: unknown } | { status: "failure"; error?: unknown };
/** Answers one `aggregate3` batch, like a viem `multicall` mock; a rejection fails the whole eth_call. */
export type FakeMulticall = (batch: { contracts: FakeCall[]; blockNumber: bigint }) => Promise<FakeResult[]>;

/**
 * A public client whose `request` serves `eth_call`s to Multicall3 `aggregate3` from `handler`.
 * `abis` must cover every function the batches call, to decode their calldata and encode results.
 * A result that does not encode under its function's outputs is returned as a failed call.
 */
export function fakeMulticallClient(handler: FakeMulticall, abis: Abi[]) {
  const abi = abis.flat() as Abi;
  const request = vi.fn(
    async ({ method, params }: { method: string; params: [{ data: Hex }, Hex] }, _options?: { retryCount?: number }) => {
    if (method !== "eth_call") throw new Error(`unexpected ${method}`);
    const [{ data }, block] = params;
    const { args } = decodeFunctionData({ abi: multicall3Abi, data });
    const calls = (args?.[0] ?? []) as readonly { target: Address; callData: Hex }[];
    const contracts = calls.map((c) => {
      const decoded = decodeFunctionData({ abi, data: c.callData });
      return { address: c.target, functionName: decoded.functionName, args: decoded.args ?? [] };
    });
    const results = await handler({ contracts, blockNumber: hexToBigInt(block) });
    return encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      result: results.map((r, i) => {
        if (r.status !== "success") return { success: false, returnData: "0x" as Hex };
        try {
          const returnData = encodeFunctionResult({
            abi,
            functionName: contracts[i].functionName,
            result: r.result,
          } as never);
          return { success: true, returnData };
        } catch {
          return { success: false, returnData: "0x" as Hex };
        }
      }),
    });
  });
  return { request, chain: { contracts: { multicall3: { address: FAKE_MULTICALL3 } } } };
}
