import {
  type Address,
  type Call,
  createTestClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  parseEther,
  publicActions,
  stringToHex,
  type TransactionReceipt,
  walletActions,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { SWAP_VENUES } from "../app/data/swap-venues";
import { getTestClients } from "./integration-global-setup";

/** Fork helpers shared by the Settler integration files: wallets, token balances, one-block batches. */

const wethAbi = parseAbi(["function deposit() payable"]);

export const forkClient = (chainId: number) => {
  const { testClient } = getTestClients(chainId);
  return createTestClient({
    chain: testClient.chain,
    mode: "anvil",
    transport: http(testClient.transport.url, { timeout: 300_000 }),
  })
    .extend(publicActions)
    .extend(walletActions);
};

export const balanceOf = (chainId: number, token: Address, who: Address, blockNumber?: bigint) =>
  forkClient(chainId).readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber });

/**
 * An address nobody uses, the same in every run: with a random one, no balance or allowance that is read is in anvil's
 * cache. The files share the forks, so `name` has to be unique among them.
 */
export const unusedAddress = (name: string): Address =>
  privateKeyToAccount(keccak256(stringToHex(`octocash integration test: ${name}`))).address;

/** Funds `wallet` (impersonated: autoImpersonate is on) with native gas money. */
export async function fund(chainId: number, wallet: Address, value = parseEther("10")): Promise<void> {
  await forkClient(chainId).setBalance({ address: wallet, value });
}

// Balance mapping slot per token, found once by probing (Solidity and Vyper key orders).
const balanceSlots = new Map<string, (holder: Address) => Hex>();

function slotCandidates(slot: number): ((holder: Address) => Hex)[] {
  const s = BigInt(slot);
  return [
    (holder) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder, s])),
    (holder) => keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }], [s, holder])),
  ];
}

/** Gives `to` exactly `amount` of `token`: a storage write, or `deposit()` for wrapped native. */
export async function deal(chainId: number, token: Address, to: Address, amount: bigint): Promise<void> {
  const c = forkClient(chainId);
  if (token.toLowerCase() === SWAP_VENUES[chainId].wrappedNative.toLowerCase()) {
    const data = encodeFunctionData({ abi: wethAbi, functionName: "deposit" });
    const hash = await c.sendTransaction({ account: to, to: token, data, value: amount, chain: c.chain });
    const receipt = await c.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`deposit of ${token} reverted`);
    return;
  }
  const key = `${chainId}:${token.toLowerCase()}`;
  const known = balanceSlots.get(key);
  const candidates = known ? [known] : Array.from({ length: 64 }, (_, i) => slotCandidates(i)).flat();
  for (const slotOf of candidates) {
    const index = slotOf(to);
    const old = await c.getStorageAt({ address: token, slot: index });
    await c.setStorageAt({ address: token, index, value: pad(numberToHex(amount)) });
    if ((await balanceOf(chainId, token, to)) === amount) {
      balanceSlots.set(key, slotOf);
      return;
    }
    await c.setStorageAt({ address: token, index, value: old ?? pad("0x0") });
  }
  throw new Error(`no balance slot found for ${token} on chain ${chainId}`);
}

const ONE_BLOCK_GAS = 3_000_000n;

/**
 * Sends `calls` from `from` as consecutive transactions mined together in ONE block, as a Safe
 * MultiSend or an atomic wallet batch would run them: nothing else can run between them, so no
 * token rests in Settler past the block. Every receipt must succeed.
 */
export async function sendInOneBlock(chainId: number, from: Address, calls: Call[]): Promise<TransactionReceipt[]> {
  const c = forkClient(chainId);
  const nonce = await c.getTransactionCount({ address: from, blockTag: "pending" });
  const block = await c.getBlock();
  const maxFeePerGas = (block.baseFeePerGas ?? 0n) * 2n + parseEther("0.000000002");
  await c.setAutomine(false);
  let hashes: Hex[];
  try {
    hashes = [];
    for (const [i, call] of calls.entries()) {
      hashes.push(
        await c.sendTransaction({
          account: from,
          chain: c.chain,
          to: call.to,
          data: call.data,
          value: call.value ?? 0n,
          nonce: nonce + i,
          // Later calls depend on earlier ones, so gas can't be estimated before the block.
          gas: ONE_BLOCK_GAS,
          maxFeePerGas,
          maxPriorityFeePerGas: 0n,
        }),
      );
    }
    await c.mine({ blocks: 1 });
  } finally {
    await c.setAutomine(true);
  }
  const receipts = await Promise.all(hashes.map((hash) => c.waitForTransactionReceipt({ hash })));
  const blocks = new Set(receipts.map((r) => r.blockNumber));
  if (blocks.size !== 1) throw new Error(`batch spread over blocks ${[...blocks].join(", ")}`);
  const failed = receipts.findIndex((r) => r.status !== "success");
  if (failed >= 0) throw new Error(`call ${failed} of the one-block batch reverted`);
  return receipts;
}
