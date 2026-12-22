import type { GasZipChain } from "../app/lib/gas-zip";

export async function testGasChains(): Promise<Map<number, GasZipChain>> {
  return new Map(
    [1, 10, 137, 100, 8453, 42161].map((chain) => [
      chain,
      {
        chain,
        short: 1,
        price: chain === 137 ? 0.2 : 2000,
        decimals: 18,
        inbound: true,
        minInboundNative: 1n,
        maxInboundNative: 10n ** 24n,
        minOutboundNative: 1n,
        maxOutboundNative: 10n ** 24n,
      },
    ]),
  );
}
