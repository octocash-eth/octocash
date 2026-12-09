import { isAddressEqual, zeroAddress } from "viem";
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

/**
 * Builds the `gasBudget(shape, races)` callback for `chooseGroupShape`, in
 * source-chain gas units. `atomicAccount` (Safe or atomic smart wallet) runs a mixed group's own
 * winners as one atomic route step, so they cost transfers instead of approvals.
 * Omnibridge legs never race, so there is no Omnibridge budget.
 */
export function routeShapeGasBudget(input: {
  bridge: "cctp" | "none";
  gasCostInOut: GasCostInOut;
  atomicAccount: boolean;
}): (shape: GroupShape, races: TokenRace[]) => bigint {
  const { bridge, gasCostInOut, atomicAccount } = input;
  const burns = bridge === "cctp";
  const sum = (races: TokenRace[], f: (r: TokenRace) => bigint) => races.reduce((s, r) => s + f(r), 0n);

  return (shape, races) => {
    switch (shape) {
      case "atomic":
        return (
          sum(races, (r) => ownGas(r) + (isErc20(r) ? ATOMIC_TRANSFER_GAS : 0n)) + (burns ? IN_ROUTE_BURN_GAS : 0n)
        );
      case "per-token-burn":
        return sum(races, (r) => approvals(r) + ownGas(r) + IN_ROUTE_BURN_GAS);
      case "swap-then-bridge":
        return sum(races, (r) => approvals(r) + ownGas(r)) + (bridge === "none" ? 0n : bridgeStepGas());
      case "mixed":
        return (
          sum(races, (r) => {
            if (stageOneWinner(r, gasCostInOut) === "delora") return approvals(r) + deloraGasUnits(r);
            return ownGas(r) + (atomicAccount ? (isErc20(r) ? ATOMIC_TRANSFER_GAS : 0n) : approvals(r));
          }) + (bridge === "none" ? 0n : bridgeStepGas())
        );
    }
  };
}

/**
 * Builds the `destinationGasBudget(shape, races)` callback for
 * `chooseGroupShape`: destination-chain gas units a shape costs beyond the one
 * CCTP message every bridging shape mints. Only per-token-burn sends more than
 * one message (one per token).
 */
export function routeShapeDestinationGas(bridge: "cctp" | "none"): (shape: GroupShape, races: TokenRace[]) => bigint {
  return (shape, races) =>
    bridge === "cctp" && shape === "per-token-burn"
      ? EXTRA_CCTP_MESSAGE_GAS * BigInt(Math.max(races.length - 1, 0))
      : 0n;
}
