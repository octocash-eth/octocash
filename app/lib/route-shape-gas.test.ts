// @vitest-environment node
import { type Address, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import { routeShapeDestinationGas, routeShapeGasBudget } from "./route-shape-gas";
import { SETTLER_BURN_OVERHEAD_GAS, SETTLER_OVERHEAD_GAS } from "./routing/search";
import type { TokenRace } from "./swap-race";

const W = "0x00000000000000000000000000000000000000aa" as Address;
const ERC20 = "0x00000000000000000000000000000000000000bb" as Address;
const out = (amount: bigint) => ({ token: W, amount, chainId: 8453, walletAddress: W, symbol: "USDC", decimals: 6 });
const race = (token: Address, ownGas: bigint | null, deloraGas: bigint | null, own = 10n, delora = 5n): TokenRace =>
  ({
    group: [{ ...out(1n), token }],
    own: ownGas === null ? null : { output: out(own), gasUnits: ownGas },
    delora: deloraGas === null ? null : { output: out(delora), legs: [{ gasLimitHint: deloraGas }] },
  }) as unknown as TokenRace;

const free = () => 0n;

describe("routeShapeGasBudget", () => {
  const cctp = routeShapeGasBudget({ bridge: "cctp", gasCostInOut: free, atomicAccount: false });
  const local = routeShapeGasBudget({ bridge: "none", gasCostInOut: free, atomicAccount: false });
  const races = [race(ERC20, 150_000n, 300_000n), race(zeroAddress, 120_000n, 300_000n)];

  // Own gas carries the payout overhead (80k); a burn ending costs the measured 175k instead.
  const burnExtra = 95_000n;

  it("prices a burn ending at the measured burn overhead", () => {
    expect(SETTLER_BURN_OVERHEAD_GAS).toBe(175_000n);
    expect(SETTLER_BURN_OVERHEAD_GAS - SETTLER_OVERHEAD_GAS).toBe(burnExtra);
  });

  it("atomic: own gas, one transfer per ERC-20, one in-route burn", () => {
    expect(cctp("atomic", races)).toBe(150_000n + 65_000n + 120_000n + burnExtra);
    expect(local("atomic", races)).toBe(150_000n + 65_000n + 120_000n);
  });

  it("per-token-burn: approvals, own gas, a burn per route (its extra mints are destination gas)", () => {
    expect(cctp("per-token-burn", races)).toBe(65_000n + 150_000n + burnExtra + 120_000n + burnExtra);
  });

  it("swap-then-bridge: approvals and own gas, plus the bridge step's approve and burn", () => {
    expect(cctp("swap-then-bridge", races)).toBe(65_000n + 150_000n + 120_000n + 65_000n + 200_000n);
    expect(local("swap-then-bridge", races)).toBe(65_000n + 150_000n + 120_000n);
  });

  it("mixed: each token on its stage-1 winner's gas", () => {
    // Delora wins the ERC-20 (higher output), our route wins the native.
    const mixed = [race(ERC20, 150_000n, 300_000n, 10n, 20n), race(zeroAddress, 120_000n, 300_000n)];
    expect(cctp("mixed", mixed)).toBe(65_000n + 300_000n + 120_000n + 65_000n + 200_000n);
  });

  it("mixed on an atomic account: own winners in one atomic step pay transfers, not approvals", () => {
    const atomic = routeShapeGasBudget({ bridge: "cctp", gasCostInOut: free, atomicAccount: true });
    const mixed = [race(ERC20, 150_000n, 300_000n), race(zeroAddress, 120_000n, 300_000n), race(ERC20, null, 300_000n)];
    // Own ERC-20: gas + transfer; own native: gas; Delora ERC-20: approval + gas; bridge step.
    expect(atomic("mixed", mixed)).toBe(150_000n + 65_000n + 120_000n + 65_000n + 300_000n + 65_000n + 200_000n);
  });
});

describe("routeShapeDestinationGas", () => {
  const races = [race(ERC20, 150_000n, 300_000n), race(zeroAddress, 120_000n, 300_000n), race(ERC20, 1n, 1n)];

  it("per-token-burn mints one more CCTP message per token beyond the first", () => {
    expect(routeShapeDestinationGas("cctp")("per-token-burn", races)).toBe(2n * 100_000n);
    expect(routeShapeDestinationGas("cctp")("per-token-burn", races.slice(0, 1))).toBe(0n);
  });

  it("every other shape mints a single message, and a local group mints none", () => {
    for (const shape of ["atomic", "swap-then-bridge", "mixed"] as const) {
      expect(routeShapeDestinationGas("cctp")(shape, races)).toBe(0n);
    }
    expect(routeShapeDestinationGas("none")("per-token-burn", races)).toBe(0n);
  });
});
