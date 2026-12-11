import { getAddress, isAddress } from "viem";
import { describe, expect, it } from "vitest";

import { USDC_ON_XDAI } from "./omnibridge-contracts";
import * as settler from "./settler";
import { SWAP_VENUES } from "./swap-venues";
import { USDC } from "./token-contracts";

/** Recursively collect every string that looks like an address. */
function collectAddresses(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (isAddress(value, { strict: false })) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectAddresses(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectAddresses(item, out);
  }
  return out;
}

describe("settler and swap venue data", () => {
  it("covers exactly the Settler route chains", () => {
    const venueChains = Object.keys(SWAP_VENUES)
      .map(Number)
      .sort((a, b) => a - b);
    expect(venueChains).toEqual([...settler.SETTLER_ROUTE_CHAINS].sort((a, b) => a - b));
    expect(settler.SETTLER_ROUTE_CHAINS).toContain(100);
  });

  it("every address is checksummed", () => {
    const addresses = [...collectAddresses(settler), ...collectAddresses(SWAP_VENUES)];
    expect(addresses.length).toBeGreaterThan(50);
    for (const address of addresses) expect(getAddress(address)).toBe(address);
  });

  it("curve pools list at least two coins and the right index type", () => {
    for (const venues of Object.values(SWAP_VENUES)) {
      for (const pool of venues.curvePools) {
        expect(pool.coins.length).toBeGreaterThanOrEqual(2);
        expect(["int128", "uint256"]).toContain(pool.indexType);
        expect(pool.label).not.toBe("");
      }
    }
  });

  it("does not list the Polygon Curve Aave pool, whose Aave v2 reserves are frozen", () => {
    const aave = SWAP_VENUES[137].curvePools.find(
      (pool) => pool.address === "0x445FE580eF8d70FF569aB36e80c647af338db351",
    );
    expect(aave).toBeUndefined();
  });

  it("PINNED_SETTLER has an entry for every route chain except Gnosis (pinned later)", () => {
    for (const chainId of settler.SETTLER_ROUTE_CHAINS) {
      if (chainId === 100) continue;
      expect(settler.PINNED_SETTLER[chainId]).toBeDefined();
    }
  });

  it("gnosis venues", () => {
    const v = SWAP_VENUES[100];
    expect(v.wrappedNative).toBe("0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d");
    expect(v.baseTokens).toContain(USDC[100]);
    expect(v.baseTokens).toContain(USDC_ON_XDAI);
    expect(v.uniswapV2).toBeUndefined();
    expect(v.uniswapV3?.forkId).toBe(0);
    expect(v.sushiV3?.forkId).toBe(2);
    expect(v.sushiV3?.feeTiers).toEqual([100, 500, 3000, 10000]);
    expect(v.balancerV2?.vault).toBe("0xBA12222222228d8Ba445958a75a0704d566BF2C8");
    expect(v.balancerV2?.pools).toHaveLength(3);
    expect(v.curvePools).toHaveLength(2);
    for (const address of collectAddresses(v)) expect(getAddress(address)).toBe(address);
  });

  it("expresses the Octocash fee consistently in ppm", () => {
    expect(settler.OCTOCASH_ROUTE_FEE_PPM * 1000n).toBe(settler.PPM);
  });
});
