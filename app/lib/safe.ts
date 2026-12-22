import {
  type Address,
  BaseError,
  type Call,
  type Chain,
  ContractFunctionZeroDataError,
  concatHex,
  decodeFunctionData,
  encodeFunctionData,
  encodePacked,
  getAddress,
  type Hex,
  type HttpTransport,
  hashTypedData,
  type Log,
  pad,
  parseAbi,
  parseEventLogs,
  size,
  type Account as ViemAccount,
  type WalletClient,
} from "viem";
import { multiSendCallOnlyFor } from "~/data/safe-contracts";
import { getPublicClient, retryOnRateLimit } from "~/lib/public-client";
import type { SafeProposalRecord } from "~/lib/types";
import { type Permission, spendPermission } from "./send-permission";
import { watchWalletRequest } from "./wallet-request";

/**
 * Minimal Gnosis Safe (>=1.3.0) transaction primitives, hand-rolled on viem —
 * no @safe-global SDKs, matching how CCTP and Omnibridge are integrated here.
 * Covers exactly what consolidation needs: batch a step's calls into one Safe
 * transaction (MultiSendCallOnly), hash/sign it (EIP-712), and encode
 * `execTransaction` for submission by the connected owner EOA.
 */

export interface SafeTxData {
  to: Address;
  value: bigint;
  data: Hex;
  /** 0 = CALL, 1 = DELEGATECALL (only ever the MultiSendCallOnly dispatch). */
  operation: 0 | 1;
  safeTxGas: bigint;
  baseGas: bigint;
  gasPrice: bigint;
  gasToken: Address;
  refundReceiver: Address;
  nonce: number;
}

export interface SafeOnChainInfo {
  address: Address;
  owners: Address[];
  threshold: number;
  nonce: number;
  version: string;
}

export class SafeNotOwnerError extends Error {
  constructor(owner: Address, safe: Address, chainId: number) {
    super(`SafeNotOwnerError: ${owner} is not an owner of Safe ${safe} on chain ${chainId}`);
    this.name = "SafeNotOwnerError";
  }
}

/** Not a failure: the run pauses until enough owners have signed, and a retry looks again. */
export class SafeConfirmationTimeoutError extends Error {
  constructor(
    public readonly safeTxHash: Hex,
    public readonly confirmed: number,
    public readonly threshold: number,
  ) {
    super(
      `SafeConfirmationTimeoutError: Safe transaction ${safeTxHash} has ${confirmed}/${threshold} confirmations; resume anytime once co-signers approve`,
    );
    this.name = "SafeConfirmationTimeoutError";
  }
}

/** The proposal's nonce was consumed by another Safe tx (rejection or competitor). */
export class SafeTxSupersededError extends Error {
  constructor(
    public readonly safeTxHash: Hex,
    reason: string,
  ) {
    super(`SafeTxSupersededError: Safe transaction ${safeTxHash} was superseded: ${reason}`);
    this.name = "SafeTxSupersededError";
  }
}

/** It isn't this transaction's turn in the Safe yet. Nothing was sent, and a retry goes on. Mapped by name. */
export class SafeQueueBlockedError extends Error {
  override name = "SafeQueueBlockedError";
  constructor(
    public readonly chainId: number,
    public readonly safe: Address,
  ) {
    super(`SafeQueueBlockedError: it isn't this transaction's turn in Safe ${safe} on chain ${chainId}`);
  }
}

/** The Safe refused the signatures of a request others have. Nothing was sent, and a retry tries the same one. Mapped by name. */
export class SafeSignatureRefusedError extends Error {
  override name = "SafeSignatureRefusedError";
  constructor(
    public readonly safeTxHash: Hex,
    public readonly safe: Address,
    options?: ErrorOptions,
  ) {
    super(`SafeSignatureRefusedError: Safe ${safe} didn't accept the signatures of ${safeTxHash}`, options);
  }
}

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

const SAFE_ABI = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function VERSION() view returns (string)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
]);

const MULTI_SEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);

/** EIP-712 SafeTx typed-data struct for Safe >=1.3.0 (domain includes chainId). */
const SAFE_TX_TYPES = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

const safeTxTypedData = (chainId: number, safe: Address, tx: SafeTxData) =>
  ({
    domain: { chainId: BigInt(chainId), verifyingContract: safe },
    types: SAFE_TX_TYPES,
    primaryType: "SafeTx" as const,
    message: {
      to: tx.to,
      value: tx.value,
      data: tx.data,
      operation: tx.operation,
      safeTxGas: tx.safeTxGas,
      baseGas: tx.baseGas,
      gasPrice: tx.gasPrice,
      gasToken: tx.gasToken,
      refundReceiver: tx.refundReceiver,
      nonce: BigInt(tx.nonce),
    },
  }) as const;

/**
 * Packs calls into MultiSend's byte encoding: for each call
 * `uint8 operation (always 0) | address to | uint256 value | uint256 dataLength | bytes data`.
 */
export function encodeMultiSendTransactions(calls: Call[]): Hex {
  return concatHex(
    calls.map((call) => {
      const data = call.data ?? "0x";
      return encodePacked(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [0, call.to as Address, call.value ?? 0n, BigInt(size(data)), data],
      );
    }),
  );
}

/**
 * Wraps a step's calls into one Safe transaction: a single call goes out as a
 * direct CALL; multiple calls batch through MultiSendCallOnly (delegatecall
 * dispatch, inner calls are plain CALLs and revert atomically).
 *
 * `safeTxGas = 0` + `gasPrice = 0` deliberately: with no gas refund in play
 * the Safe requires the inner call(s) to succeed (GS013 on failure), so a
 * failed swap can never be "successfully executed" as a no-op — the whole
 * execTransaction reverts and the step fails loudly.
 */
export function buildSafeTx(calls: Call[], nonce: number, safeVersion: string): SafeTxData {
  if (calls.length === 0) {
    throw new Error("buildSafeTx requires at least one call");
  }
  const base = {
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: ZERO_ADDRESS,
    refundReceiver: ZERO_ADDRESS,
    nonce,
  };
  if (calls.length === 1) {
    const [call] = calls;
    return { to: call.to as Address, value: call.value ?? 0n, data: call.data ?? "0x", operation: 0, ...base };
  }
  return {
    to: multiSendCallOnlyFor(safeVersion),
    value: 0n,
    data: encodeFunctionData({
      abi: MULTI_SEND_ABI,
      functionName: "multiSend",
      args: [encodeMultiSendTransactions(calls)],
    }),
    operation: 1,
    ...base,
  };
}

/** The calls a transaction of {@link buildSafeTx} was built from. */
export function callsInSafeTx({ to, value, data, operation }: Pick<SafeTxData, "to" | "value" | "data" | "operation">) {
  if (operation === 0) return [{ to, value, data }];
  const { args } = decodeFunctionData({ abi: MULTI_SEND_ABI, data });
  const packed = args[0].slice(2);
  const calls: { to: Address; value: bigint; data: Hex }[] = [];
  // Per call, in hex digits: operation 2, to 40, value 64, length 64, then the data.
  for (let at = 0; at < packed.length; ) {
    const end = at + 170 + Number(BigInt(`0x${packed.slice(at + 106, at + 170)}`)) * 2;
    calls.push({
      to: `0x${packed.slice(at + 2, at + 42)}`,
      value: BigInt(`0x${packed.slice(at + 42, at + 106)}`),
      data: `0x${packed.slice(at + 170, end)}`,
    });
    at = end;
  }
  return calls;
}

/** The safeTxHash: EIP-712 hash owners sign and the Transaction Service keys by. */
export function hashSafeTx(chainId: number, safe: Address, tx: SafeTxData): Hex {
  return hashTypedData(safeTxTypedData(chainId, safe, tx));
}

/**
 * EIP-712 signature over the SafeTx, requested from `owner` — which the
 * connector may expose alongside other accounts (the same multi-account
 * assumption eoaSend's `from` forwarding relies on), so the signer need not
 * be the wallet's active account. `permission` comes from the gate (send-gate.ts).
 */
export async function signSafeTx(
  client: WalletClient<HttpTransport, Chain, ViemAccount>,
  chainId: number,
  safe: Address,
  tx: SafeTxData,
  owner: Address,
  permission: Permission,
): Promise<Hex> {
  const safeTxHash = hashSafeTx(chainId, safe, tx);
  spendPermission(permission, { kind: "sign", chainId, wallet: owner, safe, number: tx.nonce, safeTxHash });
  const request = client.signTypedData({ account: owner, ...safeTxTypedData(chainId, safe, tx) });
  watchWalletRequest(request);
  return request;
}

/**
 * Safe "approved hash" sentinel signature (v = 1): valid without any prior
 * approveHash tx when `msg.sender == owner` during execTransaction. This is
 * the 1/1 fast path — the executing owner needs no signature popup at all.
 */
export function approvedHashSignature(owner: Address): Hex {
  return concatHex([pad(owner, { size: 32 }), pad("0x00", { size: 32 }), "0x01"]);
}

/**
 * Whether others may have this request, or one it replaces, and can execute it.
 * A record of an earlier version has no mark. Only a lone sentinel proves that
 * it wasn't posted, because what is posted carries a real signature. The
 * threshold proves nothing: it can change after the post.
 */
export function mayBePosted(record: SafeProposalRecord): boolean {
  if (record.posted !== undefined) return record.posted;
  if (record.replacedTxHashes?.length) return true;
  const [only, ...others] = record.confirmations ?? [];
  const isSentinel = only?.signature.toLowerCase() === (only && approvedHashSignature(only.owner).toLowerCase());
  return !only || others.length > 0 || !isSentinel;
}

/**
 * The Safe's mark for "approved on chain": v is 1 and r the owner. The middle part says nothing, so a service may fill
 * it in differently.
 */
export function isApprovalMark(owner: Address, signature: Hex): boolean {
  const mark = signature.toLowerCase();
  return mark.length === 132 && mark.endsWith("01") && mark.slice(26, 66) === owner.slice(2).toLowerCase();
}

/**
 * Whether the execTransaction of this request is also valid at a later number. A real signature is for the request's
 * hash, which has the number in it: once that is used, it can never be executed. But the sentinel of whoever sends it is
 * accepted for any hash. The Safe only checks as many signatures as it needs then, so one such sentinel is enough. Also
 * true when that holds for an earlier one at the same nonce of the wallet.
 */
export function isValidAtAnyNumber({ confirmations, executor, sentBefore }: SafeProposalRecord): boolean {
  if (sentBefore?.isAnyNumber) return true;
  return confirmations.some(
    ({ owner, signature }) => owner.toLowerCase() === executor.toLowerCase() && isApprovalMark(owner, signature),
  );
}

/** Whether `input` makes a Safe execute exactly the calls in `tx`. */
export function isExecutionOf(tx: SafeProposalRecord["tx"], input: Hex): boolean {
  try {
    const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: input });
    if (functionName !== "execTransaction") return false;
    const [to, value, data, operation] = args;
    return (
      to.toLowerCase() === tx.to.toLowerCase() &&
      value === BigInt(tx.value) &&
      data.toLowerCase() === tx.data.toLowerCase() &&
      operation === tx.operation
    );
  } catch {
    return false;
  }
}

/**
 * Encodes `execTransaction` calldata from the signed SafeTx. The Safe requires
 * signatures concatenated in ascending order of recovered owner address, so
 * confirmations are sorted here — callers pass them in any order.
 */
export function encodeExecTransaction(tx: SafeTxData, confirmations: { owner: Address; signature: Hex }[]): Hex {
  const signatures = concatHex(
    [...confirmations]
      .sort((a, b) => (BigInt(a.owner) < BigInt(b.owner) ? -1 : 1))
      .map((confirmation) => confirmation.signature),
  );
  return encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [
      tx.to,
      tx.value,
      tx.data,
      tx.operation,
      tx.safeTxGas,
      tx.baseGas,
      tx.gasPrice,
      tx.gasToken,
      tx.refundReceiver,
      signatures,
    ],
  });
}

/**
 * EIP-712 signer for the Transaction Service's proposal DeleteRequest
 * (domain name "Safe Transaction Service"; totp = unix hour).
 */
export function makeDeleteRequestSigner(
  client: WalletClient<HttpTransport, Chain, ViemAccount>,
  chainId: number,
  safe: Address,
): (safeTxHash: Hex, totp: number) => Promise<Hex> {
  return (safeTxHash, totp) =>
    client.signTypedData({
      account: client.account,
      domain: { name: "Safe Transaction Service", version: "1.0", chainId: BigInt(chainId), verifyingContract: safe },
      types: {
        DeleteRequest: [
          { name: "safeTxHash", type: "bytes32" },
          { name: "totp", type: "uint256" },
        ],
      },
      primaryType: "DeleteRequest",
      message: { safeTxHash, totp: BigInt(totp) },
    });
}

/**
 * Reads the Safe's live configuration straight from the chain — the source of
 * truth at execution time (the Transaction Service is used for discovery and
 * co-signer coordination, but owners/threshold/nonce are verified on-chain
 * before signing or executing).
 */
export async function readSafeInfo(chainId: number, safe: Address): Promise<SafeOnChainInfo> {
  const publicClient = getPublicClient(chainId);
  const contract = { address: safe, abi: SAFE_ABI } as const;
  const [owners, threshold, nonce, version] = await retryOnRateLimit(() =>
    publicClient.multicall({
      contracts: [
        { ...contract, functionName: "getOwners" },
        { ...contract, functionName: "getThreshold" },
        { ...contract, functionName: "nonce" },
        { ...contract, functionName: "VERSION" },
      ],
      allowFailure: false,
    }),
  );
  return {
    address: safe,
    owners: owners.map((owner) => getAddress(owner)),
    threshold: Number(threshold),
    nonce: Number(nonce),
    version,
  };
}

// Both share a topic per name: `txHash` is indexed since 1.4.1 and part of the data before that.
const EXECUTION_EVENTS = parseAbi([
  "event ExecutionSuccess(bytes32 txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 txHash, uint256 payment)",
]);
const EXECUTION_EVENTS_INDEXED = parseAbi([
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 indexed txHash, uint256 payment)",
]);

/** The Safe transactions `logs` show as executed by `safe`, and whether their calls succeeded. */
export function safeExecutionsIn(logs: Log[], safe: Address): { safeTxHash: Hex; success: boolean; hash: Hex }[] {
  const own = logs.filter((log) => log.address.toLowerCase() === safe.toLowerCase());
  return parseEventLogs({ abi: [...EXECUTION_EVENTS, ...EXECUTION_EVENTS_INDEXED], logs: own }).map((log) => ({
    safeTxHash: log.args.txHash,
    success: log.eventName === "ExecutionSuccess",
    hash: log.transactionHash as Hex,
  }));
}

/**
 * The logs of one request, without those of other requests that the same transaction executed. A Safe ends each with
 * its event, so what came since the event before belongs to it. All of them when none of `hashes` is there.
 */
export function logsOfRequest<T extends Pick<Log, "address">>(logs: T[], safe: Address, hashes: Hex[]): T[] {
  let start = 0;
  for (const [index, log] of logs.entries()) {
    const [execution] = safeExecutionsIn([log as unknown as Log], safe);
    if (!execution) continue;
    if (hasRequest(hashes, execution.safeTxHash)) return logs.slice(start, index + 1);
    start = index + 1;
  }
  return logs;
}

/** A request with the earlier versions that it replaced: one of them can be executed instead. */
export const versionsOf = (record: Pick<SafeProposalRecord, "safeTxHash" | "replacedTxHashes">): Hex[] => [
  record.safeTxHash,
  ...(record.replacedTxHashes ?? []),
];
export const hasRequest = (hashes: Hex[], one: Hex): boolean =>
  hashes.some((hash) => hash.toLowerCase() === one.toLowerCase());

/** `executed`: all the requests of this Safe that the transaction executed, with `safeTxHash` as ours. */
export type SafeExecution =
  | { kind: "success" | "failure"; hash: Hex; safeTxHash?: Hex; executed?: Hex[] }
  | { kind: "none" };

/** First step back when looking for the block that used a Safe nonce; each next step is four times larger. */
const NONCE_SEARCH_START = 1_000n;

/**
 * What became of a Safe transaction whose nonce was used, read from the chain:
 * `none` means another transaction took the nonce. Throws whenever the chain
 * doesn't show it for certain, because the caller may build a replacement.
 *
 * Only one block can hold the answer, the one where the Safe's nonce passed
 * ours. It is looked up by nonce rather than by time, so neither a wrong clock
 * nor an RPC's limit on log ranges can hide the event.
 */
export async function findSafeExecution(
  tx: Pick<SafeProposalRecord, "chainId" | "safeAddress" | "safeTxHash" | "safeNonce" | "replacedTxHashes">,
): Promise<SafeExecution> {
  const client = getPublicClient(tx.chainId);
  const nonceAt = (blockNumber: bigint): Promise<bigint> =>
    retryOnRateLimit(() =>
      client.readContract({ address: tx.safeAddress, abi: SAFE_ABI, functionName: "nonce", blockNumber }),
    );
  const usedAt = async (blockNumber: bigint): Promise<boolean> => {
    try {
      return (await nonceAt(blockNumber)) > BigInt(tx.safeNonce);
    } catch (error) {
      // No code at that block: the Safe didn't exist yet, or the RPC dropped state that old (checked below).
      if (error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionZeroDataError)) return false;
      throw error;
    }
  };

  let used = await client.getBlockNumber({ cacheTime: 0 });
  if (!(await usedAt(used))) throw new Error(`Safe ${tx.safeAddress}: the node is behind, nonce not used yet`);
  let unused = -1n;
  for (let step = NONCE_SEARCH_START; used - step > 0n; step *= 4n) {
    const block = used - step;
    if (!(await usedAt(block))) {
      unused = block;
      break;
    }
    used = block;
  }
  while (used - unused > 1n) {
    const middle = (used + unused) / 2n;
    if (await usedAt(middle)) used = middle;
    else unused = middle;
  }

  // Our nonce was still free right before this block. Anything else means the search went wrong.
  const before = used === 0n ? undefined : await nonceAt(used - 1n);
  if (before === undefined || before > BigInt(tx.safeNonce)) {
    throw new Error(`Safe ${tx.safeAddress}: can't read when nonce ${tx.safeNonce} was used`);
  }

  const logs = await retryOnRateLimit(() =>
    client.getLogs({ address: tx.safeAddress, events: EXECUTION_EVENTS, fromBlock: used, toBlock: used }),
  );
  const executions = safeExecutionsIn(logs as Log[], tx.safeAddress);
  const ours = executions.find(({ safeTxHash }) => hasRequest(versionsOf(tx), safeTxHash));
  if (!ours) {
    // Every nonce used in this block leaves an event, so fewer means that the logs are incomplete.
    const count = (await nonceAt(used)) - before;
    if (BigInt(executions.length) < count) {
      throw new Error(`Safe ${tx.safeAddress}: not every execution event in block ${used}`);
    }
    return { kind: "none" };
  }
  const { hash, safeTxHash, success } = ours;
  const executed = executions.filter((one) => one.hash === hash).map((one) => one.safeTxHash);
  return { kind: success ? "success" : "failure", hash, safeTxHash, executed };
}

/** Whether the Safe had used `number` by that block. Throws when the node can't tell. */
export async function isNumberUsedAt(
  chainId: number,
  safe: Address,
  number: number,
  blockNumber: bigint,
): Promise<boolean> {
  const nonce = await retryOnRateLimit(() =>
    getPublicClient(chainId).readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce", blockNumber }),
  );
  return nonce > BigInt(number);
}

/** True when `owner` (case-insensitive) is among the Safe's owners. */
export function isOwnerOf(info: { owners: Address[] }, owner: Address): boolean {
  const target = owner.toLowerCase();
  return info.owners.some((candidate) => candidate.toLowerCase() === target);
}
