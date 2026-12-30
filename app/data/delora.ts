import { OCTOCASH_ROUTE_FEE_PPM, PPM } from "./settler";

/**
 * Fraction of the first swap input taken as our integrator fee (0.002 = 0.2%).
 * Sent as the `fee` query param on `/v1/quotes`, which requires the
 * `integrator` param. The fee recipient wallet
 * (0x6b3CffBfBeba292b1E588DA438d5D172Ee89387D) is configured in the Delora
 * Partner Portal (https://portal.delora.build), not in the request; on EVM
 * chains fees accrue in Delora's Fee Pool contract and are claimed manually.
 * See https://docs.delora.build/protocol/fee-configuration.
 */
export const OCTOCASH_SWAP_FEE = Number(OCTOCASH_ROUTE_FEE_PPM) / Number(PPM);

/** What Delora itself takes of the input of each swap (0.0015 = 0.15%). Not in its docs or its quotes: it was measured. */
export const DELORA_PROTOCOL_FEE = 0.0015;

/** Integrator identifier registered in the Delora Partner Portal. */
export const DELORA_INTEGRATOR: string = import.meta.env.VITE_DELORA_INTEGRATOR || "octocash";
