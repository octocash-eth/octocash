import {
  type Address,
  concatHex,
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  getContractAddress,
  type Hex,
  keccak256,
  pad,
  parseAbi,
  zeroAddress,
} from "viem";
import { SAFE_RELEASES, type SafeRelease } from "~/data/safe-releases";
import type { SafeCreation, SafeInfo } from "./api/safe-transaction-service";
import { formatAddress } from "./utils";

const SETUP_ABI = parseAbi([
  "function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
]);
const L2_SETUP_ABI = parseAbi(["function setupToL2(address l2Singleton)"]);

const isSame = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

function releaseOf(
  address: Address | undefined,
  ...kinds: ("implementations" | "l2Implementations" | "fallbackHandlers" | "factories")[]
): SafeRelease | undefined {
  return SAFE_RELEASES.find((release) => kinds.some((kind) => release[kind].some((one) => isSame(address, one))));
}

/** The Safe calls its handler for anybody who asks, so with an unknown one anybody could move its money. */
const isSafeHandler = (handler: Address | undefined) =>
  isSame(handler, zeroAddress) || releaseOf(handler, "fallbackHandlers") !== undefined;

/** It runs Safe's own code, and nothing but its owners decides. What the service doesn't tell counts as no. */
export function isPlainSafe({ modules, guard, moduleGuard, masterCopy, fallbackHandler }: SafeInfo): boolean {
  return (
    modules?.length === 0 &&
    isSame(guard, zeroAddress) &&
    isSame(moduleGuard, zeroAddress) &&
    releaseOf(masterCopy, "implementations", "l2Implementations") !== undefined &&
    isSafeHandler(fallbackHandler)
  );
}

/**
 * Whether this creation really made this Safe. The service can be made to show the data of another one, but the
 * address follows from the factory, the implementation, the setup call and the number.
 */
export function isAtItsAddress(safe: Address, creation: SafeCreation): boolean {
  const { factoryAddress, masterCopy, setupData, saltNonce } = creation;
  const factory = releaseOf(factoryAddress, "factories");
  if (!factory || !masterCopy || !setupData || !saltNonce) return false;
  const address = getContractAddress({
    opcode: "CREATE2",
    from: factoryAddress,
    salt: keccak256(encodePacked(["bytes32", "uint256"], [keccak256(setupData), BigInt(saltNonce)])),
    bytecode: concatHex([factory.proxyCreationCode, pad(masterCopy)]),
  });
  return isSame(address, safe);
}

/** The setup ran no code of others: none at all, or only Safe's own helper that puts its L2 implementation in place. */
function hasPlainSetup(implementation: SafeRelease, to: Address, data: Hex): boolean {
  if (isSame(to, zeroAddress)) return true;
  if (!implementation.l2Setup || !isSame(to, implementation.l2Setup)) return false;
  return implementation.l2Implementations.some((l2) =>
    isSame(data, encodeFunctionData({ abi: L2_SETUP_ABI, functionName: "setupToL2", args: [l2] })),
  );
}

/**
 * The Safe was made with `owner` as its only owner, by Safe's own contracts, and nobody could leave anything behind.
 * Who sent the creation doesn't matter. What can't be read counts as no.
 */
export function wasMadeForOnly(owner: Address, safe: Address, creation: SafeCreation | null): boolean {
  try {
    if (!creation?.setupData || !isAtItsAddress(safe, creation)) return false;
    const implementation = releaseOf(creation.masterCopy ?? undefined, "implementations", "l2Implementations");
    if (!implementation) return false;
    const { args } = decodeFunctionData({ abi: SETUP_ABI, data: creation.setupData });
    // Written in another way, the Safe could have read something else in it.
    if (!isSame(creation.setupData, encodeFunctionData({ abi: SETUP_ABI, functionName: "setup", args }))) return false;
    const [owners, threshold, to, data, handler, , payment] = args;
    return (
      owners.length === 1 &&
      isSame(owners[0], owner) &&
      threshold === 1n &&
      hasPlainSetup(implementation, to, data) &&
      isSafeHandler(handler) &&
      // A payment calls a contract that whoever made the Safe picked.
      payment === 0n
    );
  } catch {
    return false;
  }
}

/** The lowercase addresses that look the same as another one when they are shortened, whatever their case. */
export function lookalikes(addresses: readonly string[]): ReadonlySet<string> {
  const all = [...new Set(addresses.map((address) => address.toLowerCase()))];
  return new Set(
    all.filter((one) => all.some((other) => other !== one && formatAddress(other) === formatAddress(one))),
  );
}
