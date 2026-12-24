import { arbitrum, base, gnosis, linea, mainnet, optimism, polygon, unichain } from "viem/chains";

export const USDC: Record<number, `0x${string}`> = {
  [mainnet.id]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  [optimism.id]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  [arbitrum.id]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  [base.id]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  [polygon.id]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  [unichain.id]: "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
  [linea.id]: "0x176211869cA2b568f2A7D4EE941E073a821EE1ff",
  // USDC.e — canonical bridged USDC on Gnosis (no native Circle USDC there).
  [gnosis.id]: "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0",
};

/** On Arbitrum, Polygon and Unichain this is USDT0, the USDT that Tether bridges there. */
export const USDT: Record<number, `0x${string}`> = {
  [mainnet.id]: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  [optimism.id]: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
  [arbitrum.id]: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  [base.id]: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
  [polygon.id]: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
  [unichain.id]: "0x9151434b16b9763660705744891fA906F660EcC5",
  [linea.id]: "0xA219439258ca9da29E9Cc4cE5596924745e12B93",
  [gnosis.id]: "0x4ECaBa5870353805a9F068101A40E0f32ed605C6",
};

/**
 * Not on Unichain: so little of it is there that $1,000 bought $649 of it in December 2026. On Gnosis, DAI is the native
 * coin, xDAI.
 */
export const DAI: Record<number, `0x${string}`> = {
  [mainnet.id]: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  [optimism.id]: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
  [arbitrum.id]: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
  [base.id]: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
  [polygon.id]: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
  [linea.id]: "0x4AF15ec2A0BD43Db75dd04E62FAA3B8EF36b00d5",
};

/** Not on Optimism and Unichain, where only a few hundred dollars of it exist, nor where it was never issued. */
export const USDS: Record<number, `0x${string}`> = {
  [mainnet.id]: "0xdC035D45d973E3EC169d2276DDab16f1e407384F",
  [arbitrum.id]: "0x6491c05A82219b8D1479057361ff1654749b876b",
  [base.id]: "0x820C137fa70C8691f0e44Dc420a5e53c168921Dc",
};

export const WBTC: Record<number, `0x${string}`> = {
  [mainnet.id]: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
  [optimism.id]: "0x68f180fcCe6836688e9084f035309E29Bf0A2095",
  [arbitrum.id]: "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f",
  [base.id]: "0x0555e30da8f98308edb960aa94c0db47230d2b9c",
  [polygon.id]: "0x1bfd67037b42cf73acf2047067bd4f2c47d9bfd6",
  [unichain.id]: "0x927B51f251480a681271180DA4de28D44EC4AfB8",
  [linea.id]: "0x3aab2285ddcddad8edf438c1bab47e1a9d05a9b4",
};

export const ETH: Record<number, `0x${string}`> = {
  [mainnet.id]: "0x0000000000000000000000000000000000000000",
  [optimism.id]: "0x0000000000000000000000000000000000000000",
  [arbitrum.id]: "0x0000000000000000000000000000000000000000",
  [base.id]: "0x0000000000000000000000000000000000000000",
  [polygon.id]: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
  [unichain.id]: "0x0000000000000000000000000000000000000000",
  [linea.id]: "0x0000000000000000000000000000000000000000",
};

export const POL: Record<number, `0x${string}`> = {
  [polygon.id]: "0x0000000000000000000000000000000000000000",
};

/** Polygon's native coin seen as an ERC20. Its balance is the POL balance, but some lists have it as MATIC too. */
const POLYGON_NATIVE_ERC20 = "0x0000000000000000000000000000000000001010";

/** Whether `address` is the chain's native coin under a second address. We only use the zero address for it. */
export const isNativeAlias = (chainId: number, address: string): boolean =>
  chainId === polygon.id && address.toLowerCase() === POLYGON_NATIVE_ERC20;

export const XDAI: Record<number, `0x${string}`> = {
  [gnosis.id]: "0x0000000000000000000000000000000000000000",
};

/**
 * Canonical Wrapped Ether (ERC20) per chain. Unlike the `ETH` map above —
 * which points at the native zero-address on most chains — these are always
 * ERC20 contracts, usable wherever a real token contract is required
 * (e.g. Railgun shielding only accepts ERC20s).
 */
export const WETH: Record<number, `0x${string}`> = {
  [mainnet.id]: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  [arbitrum.id]: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
  [polygon.id]: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
};
