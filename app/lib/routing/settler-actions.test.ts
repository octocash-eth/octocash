import {
  type Address,
  decodeFunctionData,
  encodePacked,
  erc20Abi,
  type Hex,
  maxUint256,
  pad,
  parseAbi,
  slice,
  toHex,
} from "viem";
import { describe, expect, test } from "vitest";
import { HOME_OMNIBRIDGE, USDC_ON_XDAI, USDC_TRANSMUTER } from "~/data/omnibridge-contracts";
import { OCTOCASH_FEE_WALLET, PPM, SETTLER_NATIVE } from "~/data/settler";
import {
  allowanceHolderExecCalldata,
  balancerV2Action,
  burnAction,
  executeCalldata,
  feeAction,
  hopAction,
  omnibridgeRelayAction,
  omnibridgeUsdcAction,
  sweepAction,
  transferFromAction,
  transmuterWithdrawAction,
  unwrapAction,
  wrapAction,
} from "./settler-actions";
import type { QuotedHop } from "./types";

const actionsAbi = parseAbi([
  "struct TokenPermissions { address token; uint256 amount; }",
  "struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }",
  "function TRANSFER_FROM(address recipient, PermitTransferFrom permit, bytes sig)",
  "function UNISWAPV2(address recipient, address sellToken, uint256 ppm, address pool, uint24 swapInfo, uint256 amountOutMin)",
  "function UNISWAPV3(address recipient, uint256 ppm, bytes path, uint256 amountOutMin)",
  "function UNISWAPV4(address recipient, address sellToken, uint256 ppm, uint8 forkId, bool feeOnTransfer, uint256 hashMul, uint256 hashMod, bytes fills, uint256 amountOutMin)",
  "function BASIC(address sellToken, uint256 ppm, address pool, uint256 offset, bytes data)",
]);
const curveAbi = parseAbi([
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy)",
  "function exchange_underlying(int128 i, int128 j, uint256 dx, uint256 min_dy)",
]);
const curveUintAbi = parseAbi(["function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)"]);
const balancerSwapAbi = parseAbi([
  "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline)",
]);
const tmAbi = parseAbi([
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
]);
const wethAbi = parseAbi(["function withdraw(uint256 wad)"]);

const SETTLER: Address = "0x7130a552999C7e2cae6B38F9336e90c457ABD47d";
const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const POOL: Address = "0x00000000000000000000000000000000000000cc";
const MESSENGER: Address = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const MIN_LIMIT = 4295128740n;
const MAX_LIMIT = 1461446703485210103287273052203988822378723970341n;

const hop = (over: Partial<QuotedHop>): QuotedHop => ({
  venue: "uniswap-v3",
  tokenIn: WETH,
  tokenOut: USDC,
  fee: 500,
  forkId: 0,
  amountIn: 1n,
  amountOut: 1n,
  gasUnits: 1n,
  ...over,
});

const decodeBasic = (data: Hex) => {
  const d = decodeFunctionData({ abi: actionsAbi, data });
  expect(d.functionName).toBe("BASIC");
  return d.args as [Address, bigint, Address, bigint, Hex];
};
const decodeV3Path = (data: Hex) => {
  const d = decodeFunctionData({ abi: actionsAbi, data });
  expect(d.functionName).toBe("UNISWAPV3");
  return d.args as [Address, bigint, Hex, bigint];
};

describe("settler actions", () => {
  test("transfer from builds a Permit2-style permit to the settler", () => {
    const d = decodeFunctionData({ abi: actionsAbi, data: transferFromAction(SETTLER, USDC, 5n, 99n) });
    expect(d.functionName).toBe("TRANSFER_FROM");
    expect(d.args).toEqual([SETTLER, { permitted: { token: USDC, amount: 5n }, nonce: 0n, deadline: 99n }, "0x"]);
  });

  test("fee action takes 1000 ppm and writes the amount at byte 36", () => {
    const [sell, ppm, pool, offset, inner] = decodeBasic(feeAction(USDC));
    expect([sell, ppm, pool, offset]).toEqual([USDC, 1000n, USDC, 36n]);
    const t = decodeFunctionData({ abi: erc20Abi, data: inner });
    expect(t.functionName).toBe("transfer");
    expect(t.args).toEqual([OCTOCASH_FEE_WALLET, 0n]);
  });

  test("sweep action transfers Settler's whole spendable balance of a token to the recipient", () => {
    const wallet: Address = "0x00000000000000000000000000000000000A11cE";
    const [sell, ppm, pool, offset, inner] = decodeBasic(sweepAction(WETH, wallet));
    expect([sell, ppm, pool, offset]).toEqual([WETH, PPM, WETH, 36n]);
    const t = decodeFunctionData({ abi: erc20Abi, data: inner });
    expect(t.functionName).toBe("transfer");
    expect(t.args).toEqual([wallet, 0n]);
  });

  test("burn action writes the amount at byte 4 and keeps destinationCaller", () => {
    const caller = pad("0x1234");
    const [sell, ppm, pool, offset, inner] = decodeBasic(
      burnAction(MESSENGER, USDC, 3, pad("0xdead"), caller, 7n, 2000),
    );
    expect([sell, ppm, pool, offset]).toEqual([USDC, PPM, MESSENGER, 4n]);
    const d = decodeFunctionData({ abi: tmAbi, data: inner });
    expect(d.args).toEqual([0n, 3, pad("0xdead"), USDC, caller, 7n, 2000]);
  });

  test("V3 path uses the extreme price limit for each direction", () => {
    const [, , path] = decodeV3Path(hopAction(SETTLER, hop({}), 10n));
    expect(path).toBe(
      encodePacked(["address", "uint8", "uint24", "uint160", "address"], [WETH, 0, 500, MIN_LIMIT, USDC]),
    );
    const [, , back] = decodeV3Path(hopAction(SETTLER, hop({ tokenIn: USDC, tokenOut: WETH }), 10n));
    expect(back).toBe(
      encodePacked(["address", "uint8", "uint24", "uint160", "address"], [USDC, 0, 500, MAX_LIMIT, WETH]),
    );
    expect(MIN_LIMIT).toBe(4295128740n);
  });

  test("V3 path carries the venue forkId", () => {
    const [recipient, ppm, path, min] = decodeV3Path(hopAction(SETTLER, hop({ venue: "pancake-v3", forkId: 1 }), 77n));
    expect(slice(path, 20, 21)).toBe("0x01");
    expect([recipient, ppm, min]).toEqual([SETTLER, PPM, 77n]);
  });

  test("V2 swapInfo packs the fee in basis points", () => {
    const d = decodeFunctionData({
      abi: actionsAbi,
      data: hopAction(SETTLER, hop({ venue: "uniswap-v2", fee: 30, pool: POOL }), 5n),
    });
    expect(d.functionName).toBe("UNISWAPV2");
    // WETH(0x42..06) < USDC(0x83..) so zeroForOne bit is set
    expect(d.args).toEqual([SETTLER, WETH, PPM, POOL, (30 << 8) | 1, 5n]);
    const r = decodeFunctionData({
      abi: actionsAbi,
      data: hopAction(SETTLER, hop({ venue: "uniswap-v2", fee: 30, pool: POOL, tokenIn: USDC, tokenOut: WETH }), 5n),
    });
    expect(r.args?.[4]).toBe(30 << 8);
  });

  test("curve BASIC writes dx at byte 68 and uses uint256 indexes when indexType is uint256", () => {
    const base = { venue: "curve", pool: POOL, tokenIn: USDC, tokenOut: WETH } as const;
    const [sell, ppm, pool, offset, inner] = decodeBasic(
      hopAction(SETTLER, hop({ ...base, curve: { i: 0, j: 1, indexType: "int128" } }), 9n),
    );
    expect([sell, ppm, pool, offset]).toEqual([USDC, PPM, POOL, 68n]);
    const d = decodeFunctionData({ abi: curveAbi, data: inner });
    expect(d.args).toEqual([0n, 1n, 0n, 9n]);
    expect(slice(inner, 0, 4)).toBe("0x3df02124"); // exchange(int128,int128,uint256,uint256)

    const u = decodeBasic(hopAction(SETTLER, hop({ ...base, curve: { i: 2, j: 0, indexType: "uint256" } }), 9n))[4];
    expect(slice(u, 0, 4)).toBe("0x5b41b908"); // exchange(uint256,uint256,uint256,uint256)
    expect(decodeFunctionData({ abi: curveUintAbi, data: u }).args).toEqual([2n, 0n, 0n, 9n]);
  });

  test("curve underlying pools call exchange_underlying with dx still at byte 68", () => {
    const [, , , offset, inner] = decodeBasic(
      hopAction(
        SETTLER,
        hop({
          venue: "curve",
          pool: POOL,
          tokenIn: USDC,
          tokenOut: WETH,
          curve: { i: 1, j: 2, indexType: "int128", underlying: true },
        }),
        4n,
      ),
    );
    expect(offset).toBe(68n);
    const d = decodeFunctionData({ abi: curveAbi, data: inner });
    expect(d.functionName).toBe("exchange_underlying");
    expect(d.args).toEqual([1n, 2n, 0n, 4n]);
  });

  test("V4 encodes a single fill with a perfect hash", () => {
    const d = decodeFunctionData({
      abi: actionsAbi,
      data: hopAction(SETTLER, hop({ venue: "uniswap-v4", fee: 500, tickSpacing: 10, forkId: 0 }), 6n),
    });
    expect(d.functionName).toBe("UNISWAPV4");
    const [recipient, sell, ppm, forkId, fot, hashMul, hashMod, fills, min] = d.args as [
      Address,
      Address,
      bigint,
      number,
      boolean,
      bigint,
      bigint,
      Hex,
      bigint,
    ];
    expect([recipient, sell, ppm, forkId, fot, min]).toEqual([SETTLER, WETH, PPM, 0, false, 6n]);
    expect(hashMul).toBeGreaterThan(0n);
    expect(((BigInt(WETH) * hashMul) % hashMod) % 8n).not.toBe(((BigInt(USDC) * hashMul) % hashMod) % 8n);
    expect(fills).toBe(
      encodePacked(
        ["uint24", "uint160", "uint8", "address", "uint24", "uint24", "address", "uint24"],
        [1_000_000, MIN_LIMIT, 1, USDC, 500, 10, "0x0000000000000000000000000000000000000000", 0],
      ),
    );
  });

  describe("V4 pools whose currency is native ETH", () => {
    const decodeV4 = (data: Hex) => {
      const d = decodeFunctionData({ abi: actionsAbi, data });
      expect(d.functionName).toBe("UNISWAPV4");
      const [, sell, , , , hashMul, hashMod, fills] = d.args as [
        Address,
        Address,
        bigint,
        number,
        boolean,
        bigint,
        bigint,
        Hex,
        bigint,
      ];
      return { sell, hashMul, hashMod, limit: BigInt(slice(fills, 3, 23)), buy: slice(fills, 24, 44) };
    };
    const LOW: Address = "0x0000000000000000000000000000000000000001"; // sorts below WETH

    test("selling the native side sells Settler's ETH (the sentinel) and is always zeroForOne", () => {
      const { sell, buy, limit, hashMul, hashMod } = decodeV4(
        hopAction(SETTLER, hop({ venue: "uniswap-v4", tickSpacing: 10, native: "in" }), 1n),
      );
      expect(sell).toBe(SETTLER_NATIVE);
      expect(buy.toLowerCase()).toBe(USDC.toLowerCase());
      expect(limit).toBe(MIN_LIMIT);
      expect(((BigInt(SETTLER_NATIVE) * hashMul) % hashMod) % 8n).not.toBe(((BigInt(USDC) * hashMul) % hashMod) % 8n);
    });

    test("buying the native side buys the sentinel and is never zeroForOne, whatever the wrapped address order", () => {
      const { sell, buy, limit } = decodeV4(
        hopAction(
          SETTLER,
          hop({ venue: "uniswap-v4", tickSpacing: 10, native: "out", tokenIn: LOW, tokenOut: WETH }),
          1n,
        ),
      );
      expect(sell).toBe(LOW);
      expect(buy.toLowerCase()).toBe(SETTLER_NATIVE.toLowerCase());
      // LOW < WETH would read as zeroForOne for a WETH pool; ETH (address 0) is currency0 here.
      expect(limit).toBe(MAX_LIMIT);
    });
  });

  test("wrap action sells the native sentinel with empty offset", () => {
    const [sell, ppm, pool, offset, inner] = decodeBasic(wrapAction(WETH));
    expect([sell, ppm, pool, offset]).toEqual([SETTLER_NATIVE, PPM, WETH, 0n]);
    expect(inner).toBe("0x");
  });

  test("V4 rejects identical tokens instead of looping", () => {
    expect(() => hopAction(SETTLER, hop({ venue: "uniswap-v4", tickSpacing: 10, tokenOut: WETH }), 1n)).toThrow();
  });

  test("unwrap action writes the amount at byte 4", () => {
    const [sell, , pool, offset, inner] = decodeBasic(unwrapAction(WETH));
    expect([sell, pool, offset]).toEqual([WETH, WETH, 4n]);
    expect(decodeFunctionData({ abi: wethAbi, data: inner }).args).toEqual([0n]);
  });

  test("execute and AllowanceHolder wrappers round-trip", () => {
    const a = feeAction(USDC);
    const settlerCalldata = executeCalldata([a], { recipient: SETTLER, buyToken: USDC, minAmountOut: 3n });
    const exec = decodeFunctionData({
      abi: parseAbi([
        "struct AllowedSlippage { address recipient; address buyToken; uint256 minAmountOut; }",
        "function execute(AllowedSlippage slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
      ]),
      data: settlerCalldata,
    });
    expect(exec.args).toEqual([{ recipient: SETTLER, buyToken: USDC, minAmountOut: 3n }, [a], pad("0x00")]);
    const ah = decodeFunctionData({
      abi: parseAbi([
        "function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)",
      ]),
      data: allowanceHolderExecCalldata(SETTLER, USDC, maxUint256, settlerCalldata),
    });
    expect(ah.args).toEqual([SETTLER, USDC, maxUint256, SETTLER, settlerCalldata]);
  });

  test("balancerV2Action patches the amount into SingleSwap.amount", () => {
    const VAULT: Address = "0x00000000000000000000000000000000000000B1";
    const poolId = `0x${"ab".repeat(32)}` as const;
    const h = hop({ venue: "balancer-v2", poolId, pool: VAULT, tokenIn: USDC, tokenOut: WETH });
    const [sell, ppm, pool, offset, inner] = decodeBasic(balancerV2Action(SETTLER, h, 7n, VAULT));
    expect([sell, ppm, pool]).toEqual([USDC, PPM, VAULT]);
    const d = decodeFunctionData({ abi: balancerSwapAbi, data: inner });
    expect(d.args).toEqual([
      { poolId, kind: 0, assetIn: USDC, assetOut: WETH, amount: 0n, userData: "0x" },
      { sender: SETTLER, fromInternalBalance: false, recipient: SETTLER, toInternalBalance: false },
      7n,
      maxUint256,
    ]);
    // Basic.sol: mstore(data + offset + 32) writes at calldata byte `offset` (selector included).
    const sentinel = 0xdeadbeefn;
    const start = Number(offset);
    const patched = `${inner.slice(0, 2 + start * 2)}${pad(toHex(sentinel), { size: 32 }).slice(2)}${inner.slice(2 + (start + 32) * 2)}`;
    const p = decodeFunctionData({ abi: balancerSwapAbi, data: patched as Hex });
    expect((p.args as unknown as readonly [{ amount: bigint }])[0].amount).toBe(sentinel);
  });

  test("hopAction requires the chain's Balancer vault for balancer-v2 hops", () => {
    expect(() => hopAction(SETTLER, hop({ venue: "balancer-v2" }), 1n)).toThrow();
  });

  describe("Omnibridge egress actions (Gnosis)", () => {
    const USDC_E: Address = "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0";
    const GNO: Address = "0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb";
    const RECEIVER: Address = "0x00000000000000000000000000000000000B0b00";
    const transmuterAbi = parseAbi(["function withdraw(uint256 amount)"]);
    const erc677Abi = parseAbi(["function transferAndCall(address to, uint256 value, bytes data) returns (bool)"]);
    const mediatorAbi = parseAbi(["function relayTokens(address token, address receiver, uint256 value)"]);
    const SENTINEL = 0xdeadbeefn;
    /** Writes the sentinel where Basic.sol does: `mstore(data + offset + 32)` = calldata byte `offset`. */
    const patch = (inner: Hex, offset: bigint): Hex => {
      const start = Number(offset);
      return `${inner.slice(0, 2 + start * 2)}${pad(toHex(SENTINEL), { size: 32 }).slice(2)}${inner.slice(2 + (start + 32) * 2)}` as Hex;
    };

    test("transmuterWithdrawAction sells USDC.e into the transmuter and patches withdraw's amount", () => {
      const [sell, ppm, pool, offset, inner] = decodeBasic(transmuterWithdrawAction(USDC_E));
      expect([sell, ppm, pool, offset]).toEqual([USDC_E, PPM, USDC_TRANSMUTER, 4n]);
      expect(decodeFunctionData({ abi: transmuterAbi, data: inner }).args).toEqual([0n]);
      expect(decodeFunctionData({ abi: transmuterAbi, data: patch(inner, offset) }).args).toEqual([SENTINEL]);
    });

    test("omnibridgeUsdcAction calls transferAndCall on the token itself (no approval) with the raw 20-byte receiver", () => {
      const [sell, ppm, pool, offset, inner] = decodeBasic(omnibridgeUsdcAction(RECEIVER));
      expect([sell, ppm, pool]).toEqual([USDC_ON_XDAI, PPM, USDC_ON_XDAI]);
      const d = decodeFunctionData({ abi: erc677Abi, data: inner });
      expect(d.args).toEqual([HOME_OMNIBRIDGE, 0n, RECEIVER.toLowerCase()]);
      const p = decodeFunctionData({ abi: erc677Abi, data: patch(inner, offset) });
      expect(p.args).toEqual([HOME_OMNIBRIDGE, SENTINEL, RECEIVER.toLowerCase()]);
      expect(offset).toBe(36n);
    });

    test("omnibridgeRelayAction approves the home mediator and patches relayTokens' value", () => {
      const [sell, ppm, pool, offset, inner] = decodeBasic(omnibridgeRelayAction(GNO, RECEIVER));
      expect([sell, ppm, pool]).toEqual([GNO, PPM, HOME_OMNIBRIDGE]);
      expect(decodeFunctionData({ abi: mediatorAbi, data: inner }).args).toEqual([GNO, RECEIVER, 0n]);
      expect(decodeFunctionData({ abi: mediatorAbi, data: patch(inner, offset) }).args).toEqual([
        GNO,
        RECEIVER,
        SENTINEL,
      ]);
      expect(offset).toBe(68n);
    });
  });
});
