import type { Address, Hex } from "viem";
import { arbitrum, base, gnosis, linea, mainnet, optimism, polygon, unichain } from "viem/chains";

import { USDC_ON_XDAI } from "./omnibridge-contracts";
import { USDC } from "./token-contracts";

export interface CurvePool {
  address: Address;
  coins: Address[];
  indexType: "int128" | "uint256";
  label: string;
  /**
   * When true, `coins` lists the underlying tokens and the swap must call
   * `exchange_underlying(i, j, dx, min_dy)` (quote with `get_dy_underlying`).
   */
  underlying?: boolean;
}

export interface BalancerV2Pool {
  poolId: Hex;
  tokens: Address[];
  label: string;
}

export interface ChainVenues {
  wrappedNative: Address;
  /** Intermediate tokens tried when searching multi-hop paths. */
  baseTokens: Address[];
  uniswapV2?: { factory: Address; feeBps: number };
  uniswapV3?: { factory: Address; quoter: Address; forkId: number; feeTiers: number[] };
  pancakeV3?: { factory: Address; quoter: Address; forkId: number; feeTiers: number[] };
  sushiV3?: { factory: Address; quoter: Address; forkId: number; feeTiers: number[] };
  uniswapV4?: {
    poolManager: Address;
    quoter: Address;
    forkId: number;
    pools: [fee: number, tickSpacing: number][];
  };
  curvePools: CurvePool[];
  balancerV2?: { vault: Address; pools: BalancerV2Pool[] };
}

// Settler fork ids, from 0x-settler `src/core/univ3forks` and `src/core/univ4forks`.
const UNISWAP_V3_FORK_ID = 0;
const PANCAKE_V3_FORK_ID = 1;
const SUSHI_V3_FORK_ID = 2;
const UNISWAP_V4_FORK_ID = 0;

const UNISWAP_V2_FEE_BPS = 30;
const UNISWAP_V3_FEE_TIERS = [100, 500, 3000, 10000];
const PANCAKE_V3_FEE_TIERS = [100, 500, 2500, 10000];
const UNISWAP_V4_POOLS: [number, number][] = [
  [100, 1],
  [500, 10],
  [3000, 60],
  [10000, 200],
];

// PancakeSwap V3 is deployed with the same addresses on every chain it supports. `factory` is the
// real PancakeV3Factory (for `getPool`); Settler derives pool addresses from the pool deployer
// 0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9 instead.
const PANCAKE_V3_FACTORY: Address = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";
const PANCAKE_V3_QUOTER: Address = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
const pancakeV3 = {
  factory: PANCAKE_V3_FACTORY,
  quoter: PANCAKE_V3_QUOTER,
  forkId: PANCAKE_V3_FORK_ID,
  feeTiers: PANCAKE_V3_FEE_TIERS,
};

export const SWAP_VENUES: Record<number, ChainVenues> = {
  [mainnet.id]: {
    wrappedNative: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    baseTokens: [
      "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      USDC[mainnet.id],
      "0xdAC17F958D2ee523a2206206994597C13D831ec7",
      "0x6B175474E89094C44Da98b954EedeAC495271d0F",
      "0xdC035D45d973E3EC169d2276DDab16f1e407384F",
    ],
    uniswapV2: { factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    pancakeV3,
    uniswapV4: {
      poolManager: "0x000000000004444c5dc75cB358380D2e3dE08A90",
      quoter: "0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1",
      forkId: UNISWAP_V4_FORK_ID,
      pools: UNISWAP_V4_POOLS,
    },
    curvePools: [
      {
        address: "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7",
        coins: [
          "0x6B175474E89094C44Da98b954EedeAC495271d0F",
          USDC[mainnet.id],
          "0xdAC17F958D2ee523a2206206994597C13D831ec7",
        ],
        indexType: "int128",
        label: "3pool (DAI/USDC/USDT)",
      },
      {
        address: "0x4f493B7dE8aAC7d55F71853688b1F7C8F0243C85",
        coins: [USDC[mainnet.id], "0xdAC17F958D2ee523a2206206994597C13D831ec7"],
        indexType: "int128",
        label: "USDC/USDT",
      },
      {
        address: "0x383E6b4437b59fff47B619CBA855CA29342A8559",
        coins: ["0x6c3ea9036406852006290770BEdFcAbA0e23A0e8", USDC[mainnet.id]],
        indexType: "int128",
        label: "PYUSD/USDC",
      },
      {
        address: "0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E",
        coins: [USDC[mainnet.id], "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
        indexType: "int128",
        label: "USDC/crvUSD",
      },
      {
        address: "0x625E92624Bc2D88619ACCc1788365A69767f6200",
        coins: ["0x6c3ea9036406852006290770BEdFcAbA0e23A0e8", "0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E"],
        indexType: "int128",
        label: "PYUSD/crvUSD",
      },
      {
        address: "0x2C7C98A3b1582D83c43987202aEFf638312478aE",
        coins: ["0xdC035D45d973E3EC169d2276DDab16f1e407384F", "0x99CD4Ec3f88A45940936F469E4bB72A2A701EEB9"],
        indexType: "int128",
        label: "USDS/stUSDS",
      },
    ],
  },
  [optimism.id]: {
    wrappedNative: "0x4200000000000000000000000000000000000006",
    baseTokens: [
      "0x4200000000000000000000000000000000000006",
      USDC[optimism.id],
      "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
      "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
    ],
    uniswapV2: { factory: "0x0c3c1c532F1e39EdF36BE9Fe0bE1410313E074Bf", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    uniswapV4: {
      poolManager: "0x9a13F98Cb987694C9F086b1F5eB990EeA8264Ec3",
      quoter: "0xd673F731EDFe5AaF1bDa7FD43D13Bbb5150B87Ca",
      forkId: UNISWAP_V4_FORK_ID,
      pools: UNISWAP_V4_POOLS,
    },
    // No Curve pool on Optimism is above $1M TVL.
    curvePools: [],
  },
  [arbitrum.id]: {
    wrappedNative: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    baseTokens: [
      "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
      USDC[arbitrum.id],
      "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
      "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
      "0x6491c05A82219b8D1479057361ff1654749b876b",
    ],
    uniswapV2: { factory: "0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    pancakeV3,
    uniswapV4: {
      poolManager: "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32",
      quoter: "0x8928074CA1b241D8Ec02815881c1Af11E8bC5219",
      forkId: UNISWAP_V4_FORK_ID,
      pools: UNISWAP_V4_POOLS,
    },
    curvePools: [
      {
        address: "0xa7CF5543a27BaDC3a74d51EA0A02E84799140E4E",
        coins: ["0x0B2b2B2076d95dda7817e785989fE353fe955ef9", USDC[arbitrum.id]],
        indexType: "int128",
        label: "sUSDai/USDC",
      },
    ],
  },
  [base.id]: {
    wrappedNative: "0x4200000000000000000000000000000000000006",
    baseTokens: [
      "0x4200000000000000000000000000000000000006",
      USDC[base.id],
      "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
      "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
      "0x820C137fa70C8691f0e44Dc420a5e53c168921Dc",
    ],
    uniswapV2: { factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
      quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    pancakeV3,
    uniswapV4: {
      poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
      quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
      forkId: UNISWAP_V4_FORK_ID,
      pools: UNISWAP_V4_POOLS,
    },
    curvePools: [
      {
        address: "0xf6C5F01C7F3148891ad0e19DF78743D31E390D1f",
        coins: [
          USDC[base.id],
          "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA",
          "0xEB466342C4d449BC9f53A865D5Cb90586f405215",
          "0x417Ac0e078398C154EdFadD9Ef675d30Be60Af93",
        ],
        indexType: "int128",
        label: "4pool (USDC/USDbC/axlUSDC/crvUSD)",
      },
    ],
  },
  [polygon.id]: {
    wrappedNative: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    baseTokens: [
      "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
      USDC[polygon.id],
      "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
      "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
    ],
    uniswapV2: { factory: "0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
      quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    uniswapV4: {
      poolManager: "0x67366782805870060151383F4BbFF9daB53e5cD6",
      quoter: "0x31AB0Dea31FC0ad5A54F03cD59C896eCD067447B",
      forkId: UNISWAP_V4_FORK_ID,
      pools: UNISWAP_V4_POOLS,
    },
    // The Curve Aave pool (DAI/USDC.e/USDT through `exchange_underlying`) was dropped: it deposits
    // into Aave v2, whose Polygon reserves are frozen, so every swap reverts (fork test, block 98733252).
    curvePools: [],
  },
  [unichain.id]: {
    wrappedNative: "0x4200000000000000000000000000000000000006",
    baseTokens: [
      "0x4200000000000000000000000000000000000006",
      USDC[unichain.id],
      "0x9151434b16b9763660705744891fA906F660EcC5",
    ],
    uniswapV2: { factory: "0x1F98400000000000000000000000000000000002", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x1F98400000000000000000000000000000000003",
      quoter: "0x385A5cf5F83e99f7BB2852b6A19C3538b9FA7658",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    uniswapV4: {
      poolManager: "0x1F98400000000000000000000000000000000004",
      quoter: "0xF885781cB68A0BE66AA2AC7eDa5Fe72Bde7dA907",
      forkId: UNISWAP_V4_FORK_ID,
      pools: UNISWAP_V4_POOLS,
    },
    curvePools: [],
  },
  // Settler's Linea build has no Uniswap V4 action, so `uniswapV4` is omitted here.
  [linea.id]: {
    wrappedNative: "0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f",
    baseTokens: [
      "0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f",
      USDC[linea.id],
      "0xA219439258ca9da29E9Cc4cE5596924745e12B93",
      "0x4AF15ec2A0BD43Db75dd04E62FAA3B8EF36b00d5",
    ],
    uniswapV2: { factory: "0x114A43DF6C5f54EBB8A9d70Cd1951D3dD68004c7", feeBps: UNISWAP_V2_FEE_BPS },
    uniswapV3: {
      factory: "0x31FAfd4889FA1269F7a13A66eE0fB458f27D72A9",
      quoter: "0x42bE4D6527829FeFA1493e1fb9F3676d2425C3C1",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    pancakeV3,
    curvePools: [],
  },
  // Gnosis runs our own Settler fork (see docs/superpowers/specs/2026-12-11-gnosis-settler-design.md).
  // Uniswap V3 there is an unofficial third-party deployment with the canonical init code hash.
  [gnosis.id]: {
    wrappedNative: "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d",
    baseTokens: [
      "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d",
      USDC[gnosis.id],
      USDC_ON_XDAI,
      "0xaf204776c7245bF4147c2612BF6e5972Ee483701",
      "0x6A023CCd1ff6F2045C3309768eAd9E68F978f6e1",
      "0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb",
    ],
    uniswapV3: {
      factory: "0xe32F7dD7e3f098D518ff19A22d5f028e076489B1",
      quoter: "0x7E9cB3499A6cee3baBe5c8a3D328EA7FD36578f4",
      forkId: UNISWAP_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    sushiV3: {
      factory: "0xf78031CBCA409F2FB6876BDFDBc1b2df24cF9bEf",
      quoter: "0xb1E835Dc2785b52265711e17fCCb0fd018226a6e",
      forkId: SUSHI_V3_FORK_ID,
      feeTiers: UNISWAP_V3_FEE_TIERS,
    },
    curvePools: [
      {
        address: "0x7f90122BF0700F9E7e1F688fe926940E8839F353",
        coins: [
          "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d",
          USDC_ON_XDAI,
          "0x4ECaBa5870353805a9F068101A40E0f32ed605C6",
        ],
        indexType: "int128",
        label: "Curve x3 (WXDAI/USDC/USDT)",
      },
      {
        address: "0x4a053d86BccCdFB6f85c46B38C5873129212dc1F",
        coins: [USDC[gnosis.id], "0xaf204776c7245bF4147c2612BF6e5972Ee483701"],
        indexType: "int128",
        label: "Curve USDC.e/sDAI",
      },
    ],
    balancerV2: {
      vault: "0xBA12222222228d8Ba445958a75a0704d566BF2C8",
      pools: [
        {
          poolId: "0x8189c4c96826d016a99986394103dfa9ae41e7ee0002000000000000000000aa",
          tokens: ["0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb", "0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d"],
          label: "Balancer GNO/WXDAI",
        },
        {
          poolId: "0x5dd5b1f3efb9da90281a54af08c0eee1f1d7b500000200000000000000000573",
          tokens: [USDC[gnosis.id], "0xaf204776c7245bF4147c2612BF6e5972Ee483701"],
          label: "Balancer USDC.e/sDAI",
        },
        {
          poolId: "0x4d7adc5e362a97b5ba1b02bc0447249ac81e76ad00010000000000000000003e",
          tokens: [
            "0x4D7aDC5e362A97B5bA1B02Bc0447249ac81E76ad",
            "0x6A023CCd1ff6F2045C3309768eAd9E68F978f6e1",
            "0x8e5bBbb09Ed1ebdE8674Cda39A0c169401db4252",
            USDC_ON_XDAI,
          ],
          label: "Balancer WETH/WBTC/USDC",
        },
      ],
    },
  },
};
