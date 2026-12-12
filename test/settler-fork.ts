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
  toHex,
  type TransactionReceipt,
  walletActions,
} from "viem";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gnosis } from "viem/chains";
import { PINNED_SETTLER, PINNED_SETTLER_CODEHASH } from "../app/data/settler";
import { SWAP_VENUES } from "../app/data/swap-venues";
import { __resetSettlerGuard, invalidateLiveSettler } from "../app/lib/routing/settler-guard";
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

// Vitest runs from the repo root (the integration project shares its config).
const GNOSIS_SETTLER_OUT = join(process.cwd(), "contracts/gnosis-settler/out");

/** The GnosisSettler Foundry artifact, found by contract name (run `forge build` in contracts/gnosis-settler). */
function gnosisSettlerArtifact(): { abi: unknown[]; bytecode: { object: Hex } } {
  let dirs: string[];
  try {
    dirs = readdirSync(GNOSIS_SETTLER_OUT);
  } catch {
    throw new Error(`no ${GNOSIS_SETTLER_OUT}: run \`forge build\` in contracts/gnosis-settler first`);
  }
  for (const dir of dirs) {
    try {
      return JSON.parse(readFileSync(join(GNOSIS_SETTLER_OUT, dir, "GnosisSettler.json"), "utf8"));
    } catch {
      // not in this source folder
    }
  }
  throw new Error("GnosisSettler artifact not found: run `forge build` in contracts/gnosis-settler first");
}

let savedGnosisPin: { settler?: Address; codeHash?: Hex } | undefined;

/**
 * Deploys the GnosisSettler artifact on the Gnosis fork (chain id 100, so the patched constructor
 * runs without the 0x registry) and pins it, address and runtime code hash, for this test process.
 * When `PINNED_SETTLER[100]` already has code on the fork (a real deployment), pins that instead.
 * Call `restoreGnosisSettlerPin` in `afterAll`.
 */
export async function deployGnosisSettler(): Promise<Address> {
  const c = forkClient(gnosis.id);
  savedGnosisPin ??= { settler: PINNED_SETTLER[gnosis.id], codeHash: PINNED_SETTLER_CODEHASH[gnosis.id] };
  let settler = PINNED_SETTLER[gnosis.id];
  const existing = settler ? await c.getCode({ address: settler }) : undefined;
  if (!settler || !existing || existing === "0x") {
    const { abi, bytecode } = gnosisSettlerArtifact();
    const deployer: Address = "0xde91000000000000000000000000000000000100";
    await fund(gnosis.id, deployer);
    const hash = await c.deployContract({
      abi,
      bytecode: bytecode.object,
      args: [toHex("octocash-fork-test".padEnd(20, "-").slice(0, 20))],
      account: deployer,
      chain: c.chain,
    });
    const receipt = await c.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("GnosisSettler deploy reverted");
    settler = receipt.contractAddress;
  }
  const code = await c.getCode({ address: settler });
  if (!code || code === "0x") throw new Error(`no code at the Gnosis Settler ${settler}`);
  PINNED_SETTLER[gnosis.id] = settler;
  PINNED_SETTLER_CODEHASH[gnosis.id] = keccak256(code);
  invalidateLiveSettler(gnosis.id);
  __resetSettlerGuard();
  return settler;
}

/** Puts back the Gnosis pin `deployGnosisSettler` replaced. */
export function restoreGnosisSettlerPin(): void {
  if (!savedGnosisPin) return;
  const { settler, codeHash } = savedGnosisPin;
  if (settler) PINNED_SETTLER[gnosis.id] = settler;
  else delete PINNED_SETTLER[gnosis.id];
  if (codeHash) PINNED_SETTLER_CODEHASH[gnosis.id] = codeHash;
  else delete PINNED_SETTLER_CODEHASH[gnosis.id];
  savedGnosisPin = undefined;
  invalidateLiveSettler(gnosis.id);
  __resetSettlerGuard();
}
