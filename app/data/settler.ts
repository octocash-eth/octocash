import type { Address, Hex } from "viem";
import { arbitrum, base, gnosis, linea, mainnet, optimism, polygon, unichain } from "viem/chains";

/** 0x Settler registry; resolves the current Settler instance per chain and feature. */
export const SETTLER_REGISTRY: Address = "0x00000000000004533Fe15556B1E086BB1A72cEae";

/** Registry feature id of the taker-submitted Settler. */
export const SETTLER_FEATURE_TAKER_SUBMITTED = 2n;

/** 0x AllowanceHolder, deployed at the same address on every chain. */
export const ALLOWANCE_HOLDER: Address = "0x0000000000001fF3684f28c67538d4D072C22734";

/** Settler instances pinned to the 2026-11-24 release, per chain. */
export const PINNED_SETTLER: Record<number, Address> = {
  [mainnet.id]: "0xD2666EF1f105e504034cf87af517a121C59f46f4",
  [optimism.id]: "0x3E41fB68700E84F66Fb4Ee65367E45736CafC239",
  [arbitrum.id]: "0x2a5DB34853e857B488E9bAC92F01A42370d685E6",
  [base.id]: "0x7130a552999C7e2cae6B38F9336e90c457ABD47d",
  [polygon.id]: "0x43570b7D5BA5A452EF0FD9c232f5Ad13Ec656404",
  [unichain.id]: "0xFd8A0154DBB4169C3b77707854223cCFC2733Bd7",
  [linea.id]: "0xceaCa4a97C22bB41323c068c4bf0C5bAde2DCC48",
};

/**
 * Code hashes for chains whose Settler is not in the 0x registry (the Gnosis fork). The guard pins
 * the deployed bytecode instead of reading the registry. Filled in when the fork is deployed.
 */
export const PINNED_SETTLER_CODEHASH: Record<number, Hex> = {};

/**
 * Chains whose Settler must be pinned by code hash. On Gnosis the 0x registry still resolves to
 * 0x's abandoned basis-points Settler, so a registry check there would accept the wrong release.
 */
export const SETTLER_CODEHASH_REQUIRED: ReadonlySet<number> = new Set([gnosis.id]);

/** Native-coin sentinel used inside Settler. */
export const SETTLER_NATIVE: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

/** Proportions are expressed in parts per million. */
export const PPM = 1_000_000n;

/** Octocash fee on swap output: 1_000 ppm (0.1%). */
export const OCTOCASH_ROUTE_FEE_PPM = 1_000n;

export const OCTOCASH_FEE_WALLET: Address = "0x6b3CffBfBeba292b1E588DA438d5D172Ee89387D";

/** Chains where Octocash builds its own Settler routes. Gnosis uses our own Settler fork, pinned by code hash. */
export const SETTLER_ROUTE_CHAINS: readonly number[] = [
  mainnet.id,
  optimism.id,
  arbitrum.id,
  base.id,
  polygon.id,
  unichain.id,
  linea.id,
  gnosis.id,
];
