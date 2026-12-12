import { type Address, isAddressEqual, zeroAddress } from "viem";
import { USDC_ON_XDAI } from "~/data/omnibridge-contracts";
import { GAS_BUDGETS } from "./gas-estimation";
import { SETTLER_BURN_OVERHEAD_GAS, SETTLER_OVERHEAD_GAS } from "./routing/search";
import { deloraGasUnits, type GasCostInOut, type GroupShape, stageOneWinner, type TokenRace } from "./swap-race";

/**
 * Planning-time gas budgets for comparing a (chain, wallet) group's shapes in
 * `chooseGroupShape`. They only rank shapes against each other; the plan's
 * shown gas comes from `attachGasEstimates`.
 */

/** One ERC-20 `approve` (AllowanceHolder or Delora router). */
export const APPROVAL_GAS = 65_000n;
/** One ERC-20 `transfer` into Settler inside an atomic batch. */
export const ATOMIC_TRANSFER_GAS = 65_000n;
/**
 * CCTP `depositForBurn` run inside the Settler route, on top of the route's own gas. A route's gas
 * already carries the payout overhead, so a burn ending adds the difference to the measured burn
 * overhead.
 */
export const IN_ROUTE_BURN_GAS = SETTLER_BURN_OVERHEAD_GAS - SETTLER_OVERHEAD_GAS;
/**
 * Each extra CCTP message costs one more `receiveMessage` in the destination
 * chain's claim, so it is destination gas ({@link routeShapeDestinationGas}),
 * priced at the destination's gas price.
 */
export const EXTRA_CCTP_MESSAGE_GAS = 100_000n;

const isErc20 = (r: TokenRace) => !isAddressEqual(r.group[0].token, zeroAddress);
const approvals = (r: TokenRace) => (isErc20(r) ? APPROVAL_GAS : 0n);
const ownGas = (r: TokenRace) => r.own?.gasUnits ?? 0n;
/** The plain `bridge` step's approve + burn. */
const bridgeStepGas = () => GAS_BUDGETS["cctp-approval"] + GAS_BUDGETS["cctp-burn"];
/** Omnibridge relay calls: the USDC route withdraws through the transmuter before relaying. */
const omnibridgeRelayGas = (bridgedToken: Address | undefined) =>
  GAS_BUDGETS["omnibridge-relay"] * (bridgedToken && isAddressEqual(bridgedToken, USDC_ON_XDAI) ? 2n : 1n);

/**
 * Builds the `gasBudget(shape, races)` callback for `chooseGroupShape`, in
 * source-chain gas units. `atomicAccount` (Safe or atomic smart wallet) runs a mixed or
 * swap-then-bridge group's own winners as one atomic route step, so they cost transfers instead of
 * approvals. On an Omnibridge
 * leg the relaying shapes relay inside the route, and the others pay the `gnosis-bridge` step's
 * approval and relays; `bridgedToken` is the token the Omnibridge carries.
 */
export function routeShapeGasBudget(input: {
  bridge: "cctp" | "none" | "omnibridge";
  bridgedToken?: Address;
  gasCostInOut: GasCostInOut;
  atomicAccount: boolean;
}): (shape: GroupShape, races: TokenRace[]) => bigint {
  const { bridge, bridgedToken, gasCostInOut, atomicAccount } = input;
  const sum = (races: TokenRace[], f: (r: TokenRace) => bigint) => races.reduce((s, r) => s + f(r), 0n);
  const inRouteBridge = () =>
    bridge === "cctp" ? IN_ROUTE_BURN_GAS : bridge === "omnibridge" ? omnibridgeRelayGas(bridgedToken) : 0n;
  const bridgeStep = () =>
    bridge === "cctp"
      ? bridgeStepGas()
      : bridge === "omnibridge"
        ? GAS_BUDGETS["erc20-approval"] + omnibridgeRelayGas(bridgedToken)
        : 0n;

  return (shape, races) => {
    switch (shape) {
      case "atomic":
        return sum(races, (r) => ownGas(r) + (isErc20(r) ? ATOMIC_TRANSFER_GAS : 0n)) + inRouteBridge();
      case "per-token-burn":
        return sum(races, (r) => approvals(r) + ownGas(r) + inRouteBridge());
      case "swap-then-bridge":
        return (
          sum(races, (r) => ownGas(r) + (atomicAccount ? (isErc20(r) ? ATOMIC_TRANSFER_GAS : 0n) : approvals(r))) +
          bridgeStep()
        );
      case "mixed":
        return (
          sum(races, (r) => {
            if (stageOneWinner(r, gasCostInOut) === "delora") return approvals(r) + deloraGasUnits(r);
            return ownGas(r) + (atomicAccount ? (isErc20(r) ? ATOMIC_TRANSFER_GAS : 0n) : approvals(r));
          }) + bridgeStep()
        );
    }
  };
}

/**
 * Builds the `destinationGasBudget(shape, races)` callback for
 * `chooseGroupShape`: destination-chain gas units a shape costs beyond the one
 * CCTP message every bridging shape mints. Only per-token-burn sends more than
 * one message (one per token). An Omnibridge leg sends one message per wallet in every shape.
 */
export function routeShapeDestinationGas(
  bridge: "cctp" | "none" | "omnibridge",
): (shape: GroupShape, races: TokenRace[]) => bigint {
  return (shape, races) =>
    bridge === "cctp" && shape === "per-token-burn"
      ? EXTRA_CCTP_MESSAGE_GAS * BigInt(Math.max(races.length - 1, 0))
      : 0n;
}
