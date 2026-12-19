import { useAccount } from "wagmi";

const NONE: readonly `0x${string}`[] = [];

export function useConnectedAddresses() {
  const { addresses, isConnected } = useAccount();
  return isConnected && addresses ? addresses : NONE;
}
