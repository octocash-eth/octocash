import type { Address } from "viem";
import { forgetUnsavedSends } from "../app/lib/open-sends";
import type { AttemptHooks, SentCall } from "../app/lib/send-calls";
import { type SendGate, stepGate } from "../app/lib/send-gate";
import type { ConsolidationState, TransactionStep } from "../app/lib/types";
import { makeToken } from "./test-helpers";

const WALLET = "0x00000000000000000000000000000000000000aa" as Address;
const TOKEN = "0x00000000000000000000000000000000000000bb" as Address;

/**
 * The real gate for a run that sends for the first time, with nothing sent before it. For tests of what is behind the
 * gate. `hooks` hear what it hears, and `onAsk` each request that it allowed, before the wallet is asked.
 */
export function newGate({
  onAsk,
  chainId = 1,
  ...hooks
}: AttemptHooks & {
  chainId?: number;
  onAsk?: (request: { from: Address; calls: SentCall[]; nonce?: number }) => void;
} = {}): SendGate {
  if (typeof localStorage !== "undefined") localStorage.removeItem("octocash:sends");
  forgetUnsavedSends();
  const token = makeToken(TOKEN, 1n, chainId, { walletAddress: WALLET });
  const step: TransactionStep = {
    id: "step",
    type: "swap",
    status: "executing",
    chainId,
    inputTokens: [token],
    outputToken: token,
  };
  const state = { id: "run", plan: [step], results: {}, accounts: {}, prices: {}, createdAt: 0, updatedAt: 0 };
  const walletClient = { account: { address: WALLET } } as never;
  const gate = stepGate(step, state as unknown as ConsolidationState, { walletClient, save: () => true });
  const both = Object.fromEntries(
    Object.entries(hooks).map(([name, hook]) => [
      name,
      async (event: never) => {
        (hook as (event: never) => void)(event);
        await (gate[name as keyof AttemptHooks] as ((event: never) => void) | undefined)?.(event);
      },
    ]),
  );
  return {
    ...gate,
    ...both,
    ask: async (request, price) => {
      const going = await gate.ask(request, price);
      onAsk?.({ from: request.from, calls: [request.call], nonce: going.nonce });
      return going;
    },
    askCalls: async (request) => {
      const permission = await gate.askCalls(request);
      onAsk?.(request);
      return permission;
    },
  };
}
