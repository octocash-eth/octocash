import { type Address, encodeFunctionData, encodePacked, erc20Abi, type Hex, pad, parseAbi, zeroAddress } from "viem";
import { HOME_OMNIBRIDGE, USDC_ON_XDAI, USDC_TRANSMUTER } from "~/data/omnibridge-contracts";
import { OCTOCASH_FEE_WALLET, OCTOCASH_ROUTE_FEE_PPM, PPM, SETTLER_NATIVE } from "~/data/settler";
import { SWAP_VENUES } from "~/data/swap-venues";
import type { QuotedHop } from "./types";

// Action signatures from 0x-settler src/ISettlerActions.sol (release 2026-11-24).
const actionsAbi = parseAbi([
  "struct TokenPermissions { address token; uint256 amount; }",
  "struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }",
  "function TRANSFER_FROM(address recipient, PermitTransferFrom permit, bytes sig)",
  "function UNISWAPV2(address recipient, address sellToken, uint256 ppm, address pool, uint24 swapInfo, uint256 amountOutMin)",
  "function UNISWAPV3(address recipient, uint256 ppm, bytes path, uint256 amountOutMin)",
  "function UNISWAPV4(address recipient, address sellToken, uint256 ppm, uint8 forkId, bool feeOnTransfer, uint256 hashMul, uint256 hashMod, bytes fills, uint256 amountOutMin)",
  "function BASIC(address sellToken, uint256 ppm, address pool, uint256 offset, bytes data)",
]);
const settlerAbi = parseAbi([
  "struct AllowedSlippage { address recipient; address buyToken; uint256 minAmountOut; }",
  "function execute(AllowedSlippage slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
]);
const allowanceHolderAbi = parseAbi([
  "function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)",
]);
// Separate ABIs: viem cannot tell the two `exchange` overloads apart by bigint arguments.
const curveInt128Abi = parseAbi([
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy)",
  "function exchange_underlying(int128 i, int128 j, uint256 dx, uint256 min_dy)",
]);
const curveUint256Abi = parseAbi(["function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)"]);
const tokenMessengerAbi = parseAbi([
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
]);
const wrappedAbi = parseAbi(["function deposit()", "function withdraw(uint256 wad)"]);

// Pool swaps receive this as sqrtPriceLimitX96 verbatim, so it must be the extreme bound, never 0.
const SQRT_PRICE_LIMIT_ZERO_FOR_ONE = 4295128740n;
const SQRT_PRICE_LIMIT_ONE_FOR_ZERO = 1461446703485210103287273052203988822378723970341n;

const zeroForOne = (hop: QuotedHop) => hop.tokenIn.toLowerCase() < hop.tokenOut.toLowerCase();
const priceLimit = (zfo: boolean) => (zfo ? SQRT_PRICE_LIMIT_ZERO_FOR_ONE : SQRT_PRICE_LIMIT_ONE_FOR_ZERO);

export function transferFromAction(settler: Address, token: Address, amount: bigint, deadline: bigint): Hex {
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "TRANSFER_FROM",
    args: [settler, { permitted: { token, amount }, nonce: 0n, deadline }, "0x"],
  });
}

function v2Action(settler: Address, hop: QuotedHop, minOut: bigint): Hex {
  if (!hop.pool) throw new Error("V2 hop requires a pool");
  // swapInfo: fee in bps in the upper 16 bits (from bit 8), bit 1 sell-token-fee, bit 0 zeroForOne.
  const swapInfo = (hop.fee << 8) | (zeroForOne(hop) ? 1 : 0);
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "UNISWAPV2",
    args: [settler, hop.tokenIn, PPM, hop.pool, swapInfo, minOut],
  });
}

function v3Action(settler: Address, hop: QuotedHop, minOut: bigint): Hex {
  // path: tokenIn | u8 forkId | u24 fee | u160 sqrtPriceLimit | tokenOut
  const path = encodePacked(
    ["address", "uint8", "uint24", "uint160", "address"],
    [hop.tokenIn, hop.forkId ?? 0, hop.fee, priceLimit(zeroForOne(hop)), hop.tokenOut],
  );
  return encodeFunctionData({ abi: actionsAbi, functionName: "UNISWAPV3", args: [settler, PPM, path, minOut] });
}

// Same search as 0x-settler test/unit/core/UniswapV4UnitTest.t.sol `_getHash`: a perfect hash
// over the (at most 8) tokens touched by the fills.
const V4_MAX_TOKENS = 8n;
function v4Hash(a: Address, b: Address): [bigint, bigint] {
  if (a.toLowerCase() === b.toLowerCase()) throw new Error("V4 hop requires distinct tokens");
  const [x, y] = [BigInt(a), BigInt(b)];
  for (let hashMod = V4_MAX_TOKENS; ; hashMod++) {
    for (let hashMul = 1n; hashMul < hashMod << 1n; hashMul++) {
      if (((x * hashMul) % hashMod) % V4_MAX_TOKENS !== ((y * hashMul) % hashMod) % V4_MAX_TOKENS) {
        return [hashMul, hashMod];
      }
    }
  }
}

/**
 * The tokens Settler's UNISWAPV4 action trades for a hop: a native-currency side is Settler's
 * native sentinel (its ETH balance; the PoolManager sees `address(0)`).
 */
function v4Currencies(hop: QuotedHop): { sell: Address; buy: Address } {
  return {
    sell: hop.native === "in" ? SETTLER_NATIVE : hop.tokenIn,
    buy: hop.native === "out" ? SETTLER_NATIVE : hop.tokenOut,
  };
}

// UNISWAPV4 encoding is derived from the source comments only; Task 6's fork test must confirm it.
function v4Action(settler: Address, hop: QuotedHop, minOut: bigint): Hex {
  if (hop.tickSpacing === undefined) throw new Error("V4 hop requires tickSpacing");
  const { sell, buy } = v4Currencies(hop);
  const [hashMul, hashMod] = v4Hash(sell, buy);
  // Settler's own rule (UniswapV4.sol `_setPoolKey`): selling native is zeroForOne, buying native
  // never is, otherwise the lower address is token0.
  const zfo = sell === SETTLER_NATIVE || (buy !== SETTLER_NATIVE && sell.toLowerCase() < buy.toLowerCase());
  // One fill: ppm(3) | sqrtPriceLimit(20) | packing key 1 (first fill: buy token only) | buyToken(20)
  //   | fee(3) | tickSpacing(3) | hooks(20) | hookDataLength(3)
  const fills = encodePacked(
    ["uint24", "uint160", "uint8", "address", "uint24", "uint24", "address", "uint24"],
    [Number(PPM), priceLimit(zfo), 1, buy, hop.fee, hop.tickSpacing, zeroAddress, 0],
  );
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "UNISWAPV4",
    args: [settler, sell, PPM, hop.forkId ?? 0, false, hashMul, hashMod, fills, minOut],
  });
}

function curveAction(hop: QuotedHop, minOut: bigint): Hex {
  if (!hop.pool || !hop.curve) throw new Error("Curve hop requires pool and curve indexes");
  const { i, j, indexType, underlying } = hop.curve;
  // dx is the third argument: selector(4) + i(32) + j(32) = byte 68, patched by Settler.
  const args = [BigInt(i), BigInt(j), 0n, minOut] as const;
  const data = underlying
    ? encodeFunctionData({ abi: curveInt128Abi, functionName: "exchange_underlying", args })
    : indexType === "uint256"
      ? encodeFunctionData({ abi: curveUint256Abi, functionName: "exchange", args })
      : encodeFunctionData({ abi: curveInt128Abi, functionName: "exchange", args });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [hop.tokenIn, PPM, hop.pool, 68n, data],
  });
}

export function hopAction(settler: Address, hop: QuotedHop, minOut: bigint, chainId?: number): Hex {
  switch (hop.venue) {
    case "uniswap-v2":
      return v2Action(settler, hop, minOut);
    case "uniswap-v3":
    case "pancake-v3":
    case "sushi-v3":
      return v3Action(settler, hop, minOut);
    case "uniswap-v4":
      return v4Action(settler, hop, minOut);
    case "curve":
      return curveAction(hop, minOut);
    case "transmuter":
      return transmuterHopAction(hop, chainId);
  }
}

export function feeAction(token: Address): Hex {
  // transfer(feeWallet, amount): amount after selector(4) + to(32) = byte 36
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [OCTOCASH_FEE_WALLET, 0n] });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [token, OCTOCASH_ROUTE_FEE_PPM, token, 36n, data],
  });
}

/**
 * Returns Settler's spendable balance of `token` (all but the wei Settler keeps) to `recipient`.
 * Appended after tick-walking hops, which can stop at the price bound before selling everything.
 * Usually the balance is 0 and this is a zero-value `transfer`, which ERC-20s accept; a token that
 * rejects one reverts the route, and the planning and pre-flight simulations catch that.
 */
export function sweepAction(token: Address, recipient: Address): Hex {
  // transfer(recipient, amount): amount after selector(4) + to(32) = byte 36
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [recipient, 0n] });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [token, PPM, token, 36n, data],
  });
}

export function burnAction(
  tokenMessenger: Address,
  usdc: Address,
  destinationDomain: number,
  mintRecipient: Hex,
  destinationCaller: Hex,
  maxFee: bigint,
  minFinalityThreshold: number,
): Hex {
  // amount is the first argument: byte 4
  const data = encodeFunctionData({
    abi: tokenMessengerAbi,
    functionName: "depositForBurn",
    args: [0n, destinationDomain, mintRecipient, usdc, destinationCaller, maxFee, minFinalityThreshold],
  });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [usdc, PPM, tokenMessenger, 4n, data],
  });
}

const transmuterAbi = parseAbi(["function withdraw(uint256 amount)", "function deposit(uint256 amount)"]);
const erc677Abi = parseAbi(["function transferAndCall(address to, uint256 value, bytes data) returns (bool)"]);
const homeMediatorAbi = parseAbi(["function relayTokens(address token, address receiver, uint256 value)"]);

function transmuterAction(sellToken: Address, functionName: "withdraw" | "deposit"): Hex {
  // amount is the first argument: byte 4. Basic.sol approves the transmuter for it.
  const data = encodeFunctionData({ abi: transmuterAbi, functionName, args: [0n] });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [sellToken, PPM, USDC_TRANSMUTER, 4n, data],
  });
}

/** Unwraps Settler's USDC.e into the bridge's legacy "USD//C on xDai" through the USDC transmuter (Gnosis). */
export function transmuterWithdrawAction(usdcE: Address): Hex {
  return transmuterAction(usdcE, "withdraw");
}

/** Turns Settler's legacy "USD//C on xDai" into USDC.e through the USDC transmuter (Gnosis). */
export function transmuterDepositAction(usdc: Address): Hex {
  return transmuterAction(usdc, "deposit");
}

/**
 * A transmuter swap hop: exactly 1:1 by contract, so it carries no minimum of its own (the next hop's
 * minimum, or the route's payout minimum, covers the leg). Only the chain's configured transmuter
 * and its two tokens are accepted.
 */
function transmuterHopAction(hop: QuotedHop, chainId?: number): Hex {
  const t = chainId === undefined ? undefined : SWAP_VENUES[chainId]?.transmuter;
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  if (!t || !hop.pool || !same(hop.pool, t.address) || !same(t.address, USDC_TRANSMUTER)) {
    throw new Error("Transmuter hop requires the chain's USDC transmuter");
  }
  if (same(hop.tokenIn, t.usdcE) && same(hop.tokenOut, t.usdc)) return transmuterWithdrawAction(t.usdcE);
  if (same(hop.tokenIn, t.usdc) && same(hop.tokenOut, t.usdcE)) return transmuterDepositAction(t.usdc);
  throw new Error(`Transmuter cannot swap ${hop.tokenIn} for ${hop.tokenOut}`);
}

/**
 * Sends Settler's legacy USDC into the home Omnibridge with `transferAndCall`, so `receiver` gets
 * native USDC on Ethereum. The token is its own target, so Basic.sol approves nothing. The bridge
 * reads the receiver from the first 20 bytes of the data, so it goes in raw, not ABI-padded.
 */
export function omnibridgeUsdcAction(receiver: Address): Hex {
  // transferAndCall(to, value, data): value after selector(4) + to(32) = byte 36
  const data = encodeFunctionData({
    abi: erc677Abi,
    functionName: "transferAndCall",
    // Lowercased: viem copies `bytes` verbatim, so a checksummed address would leave mixed-case hex.
    args: [HOME_OMNIBRIDGE, 0n, receiver.toLowerCase() as Hex],
  });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [USDC_ON_XDAI, PPM, USDC_ON_XDAI, 36n, data],
  });
}

/** Relays Settler's `token` to `receiver` on Ethereum through the home Omnibridge (approved by Basic.sol). */
export function omnibridgeRelayAction(token: Address, receiver: Address): Hex {
  // relayTokens(token, receiver, value): value after selector(4) + token(32) + receiver(32) = byte 68
  const data = encodeFunctionData({
    abi: homeMediatorAbi,
    functionName: "relayTokens",
    args: [token, receiver, 0n],
  });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [token, PPM, HOME_OMNIBRIDGE, 68n, data],
  });
}

export function wrapAction(wrapped: Address): Hex {
  // Basic.sol's native branch only accepts empty data with offset 0 (`pool.call{value}("")`), so
  // this relies on the wrapped token's receive/fallback depositing.
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [SETTLER_NATIVE, PPM, wrapped, 0n, "0x"],
  });
}

export function unwrapAction(wrapped: Address): Hex {
  const data = encodeFunctionData({ abi: wrappedAbi, functionName: "withdraw", args: [0n] });
  return encodeFunctionData({
    abi: actionsAbi,
    functionName: "BASIC",
    args: [wrapped, PPM, wrapped, 4n, data],
  });
}

export function executeCalldata(
  actions: Hex[],
  slippage: { recipient: Address; buyToken: Address; minAmountOut: bigint },
): Hex {
  return encodeFunctionData({
    abi: settlerAbi,
    functionName: "execute",
    args: [slippage, actions, pad("0x00")],
  });
}

export function allowanceHolderExecCalldata(
  settler: Address,
  token: Address,
  amount: bigint,
  settlerCalldata: Hex,
): Hex {
  return encodeFunctionData({
    abi: allowanceHolderAbi,
    functionName: "exec",
    args: [settler, token, amount, settler, settlerCalldata],
  });
}
