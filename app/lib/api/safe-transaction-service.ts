import { type Address, getAddress, type Hex } from "viem";
import { SAFE_TX_SERVICE_SLUG } from "~/data/safe-contracts";
import { type Permission, spendPermission } from "../send-permission";

/**
 * Hand-rolled client for the Safe Transaction Service REST API. The service is
 * deployed per network on `api.safe.global/tx-service/{slug}`; reads work
 * anonymously, and `VITE_SAFE_API_KEY` is attached when set to lift rate
 * limits. Chains without a hosted service (none of ours today) simply report
 * "no deployments" — callers must fail closed and never route a Safe through
 * a chain the service couldn't verify.
 */

export interface SafeInfo {
  address: Address;
  owners: Address[];
  threshold: number;
  nonce: number;
  version: string;
  /** Who can move money without the owners. Missing when the service doesn't say. */
  modules?: Address[];
  /** The zero address when it has none. Missing when the service doesn't say. */
  guard?: Address;
  moduleGuard?: Address;
  /** The code it runs. */
  masterCopy?: Address;
  /** The zero address when it has none. */
  fallbackHandler?: Address;
}

/** How a Safe was made, as the service says. It can be wrong: see `isAtItsAddress`. */
export interface SafeCreation {
  factoryAddress: Address;
  masterCopy: Address | null;
  setupData: Hex | null;
  saltNonce: string | null;
}

export interface SafeServiceConfirmation {
  owner: Address;
  signature: Hex;
  signatureType: string;
}

export interface SafeServiceTx {
  safeTxHash: Hex;
  nonce: number;
  to: Address;
  value: string;
  data: Hex | null;
  operation: 0 | 1;
  isExecuted: boolean;
  isSuccessful: boolean | null;
  /** On-chain execution tx hash, populated once someone executes the proposal. */
  transactionHash: Hex | null;
  confirmations: SafeServiceConfirmation[];
  confirmationsRequired: number;
}

/** A transaction as the service sends it: some deployments return numbers as strings. */
type RawSafeTx = Omit<SafeServiceTx, "nonce" | "confirmations"> & {
  nonce: number | string;
  confirmations: SafeServiceConfirmation[] | null;
};

const toServiceTx = (raw: RawSafeTx): SafeServiceTx => ({
  ...raw,
  nonce: Number(raw.nonce),
  confirmations: raw.confirmations ?? [],
});

/** Payload for proposing a multisig transaction, mirroring the POST body. */
export interface ProposeSafeTxPayload {
  to: Address;
  value: string;
  data: Hex;
  operation: 0 | 1;
  safeTxGas: string;
  baseGas: string;
  gasPrice: string;
  gasToken: Address;
  refundReceiver: Address;
  nonce: number;
  /** The safeTxHash — the service recomputes and rejects mismatches. */
  contractTransactionHash: Hex;
  /** Proposing owner (must have signed). */
  sender: Address;
  signature: Hex;
  origin?: string;
}

export function hasSafeTransactionService(chainId: number): boolean {
  return SAFE_TX_SERVICE_SLUG[chainId] !== undefined;
}

function serviceBase(chainId: number): string {
  const slug = SAFE_TX_SERVICE_SLUG[chainId];
  if (!slug) {
    throw new Error(`SafeServiceError: No Safe Transaction Service for chain ${chainId}`);
  }
  return `https://api.safe.global/tx-service/${slug}/api`;
}

function requestHeaders(json = false): HeadersInit {
  const headers: Record<string, string> = {};
  if (json) headers["Content-Type"] = "application/json";
  const apiKey = import.meta.env.VITE_SAFE_API_KEY;
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** Read retries on 429 — the anonymous tier throttles bursts hard. */
const MAX_THROTTLE_RETRIES = 3;

/** For one answer, with everything that has to be waited for. */
const READ_LIMIT_MS = 20_000;

/** For posting a request. After this it may still have arrived. */
const POST_LIMIT_MS = 30_000;

/** Null for what the service doesn't know. Throws when it fails, or doesn't answer in time. */
async function getJson<T>(url: string): Promise<T | null> {
  const controller = new AbortController();
  const until = Date.now() + READ_LIMIT_MS;
  const timer = setTimeout(
    () => controller.abort(new Error(`ExternalAPIError: Safe Transaction Service didn't answer in time for ${url}`)),
    READ_LIMIT_MS,
  );
  try {
    return await readJson<T>(url, controller.signal, until);
  } catch (error) {
    // The browser can give its own error for an answer that was cut off.
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(timer);
  }
}

async function readJson<T>(url: string, signal: AbortSignal, until: number): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { headers: requestHeaders(), signal });
    if (response.status === 404) return null;
    if (response.status === 429 && attempt < MAX_THROTTLE_RETRIES) {
      const retryAfter = Number(response.headers.get("Retry-After"));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
      if (Date.now() + delayMs < until) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
    }
    if (!response.ok) {
      // "ExternalAPIError:" prefix maps to the retryable EXTERNAL_API_ERROR code.
      throw new Error(`ExternalAPIError: Safe Transaction Service returned ${response.status} for ${url}`);
    }
    return (await response.json()) as T;
  }
}

/** Addresses of Safes on `chainId` that list `owner` among their owners. */
export async function getSafesByOwner(chainId: number, owner: Address): Promise<Address[]> {
  // The service 422s on non-checksummed addresses — normalize to EIP-55.
  const result = await getJson<{ safes: Address[] }>(`${serviceBase(chainId)}/v1/owners/${getAddress(owner)}/safes/`);
  return result?.safes ?? [];
}

/**
 * Current on-service state of a Safe on `chainId`, or null when the service
 * doesn't know the address there (not deployed, or not yet indexed).
 */
export async function getSafeInfo(chainId: number, safe: Address): Promise<SafeInfo | null> {
  const result = await getJson<{
    address: Address;
    owners: Address[];
    threshold: number;
    nonce: number | string;
    version: string | null;
    modules?: Address[] | null;
    guard?: Address | null;
    moduleGuard?: Address | null;
    masterCopy?: Address | null;
    fallbackHandler?: Address | null;
  }>(`${serviceBase(chainId)}/v1/safes/${getAddress(safe)}/`);
  if (!result) return null;
  return {
    address: result.address,
    owners: result.owners,
    threshold: result.threshold,
    // The service returns nonce as a string on some deployments.
    nonce: Number(result.nonce),
    version: result.version ?? "unknown",
    modules: result.modules ?? undefined,
    guard: result.guard ?? undefined,
    moduleGuard: result.moduleGuard ?? undefined,
    masterCopy: result.masterCopy ?? undefined,
    fallbackHandler: result.fallbackHandler ?? undefined,
  };
}

/** How a Safe was made on `chainId`, or null when the service doesn't know. */
export async function getSafeCreation(chainId: number, safe: Address): Promise<SafeCreation | null> {
  const result = await getJson<SafeCreation>(`${serviceBase(chainId)}/v1/safes/${getAddress(safe)}/creation/`);
  if (!result) return null;
  const { factoryAddress, masterCopy, setupData, saltNonce } = result;
  return { factoryAddress, masterCopy, setupData, saltNonce };
}

/**
 * Proposes a multisig transaction so co-signers see it in their Safe queue.
 * Idempotent in practice: re-proposing the same payload yields the same
 * safeTxHash, and the service's "already exists" rejection is treated as
 * success so a crash between POST and local persistence is harmless.
 * `permission` comes from the gate (send-gate.ts).
 */
export async function proposeSafeTx(
  chainId: number,
  safe: Address,
  payload: ProposeSafeTxPayload,
  permission: Permission,
): Promise<void> {
  const { sender, nonce, contractTransactionHash: safeTxHash } = payload;
  spendPermission(permission, { kind: "post", chainId, wallet: sender, safe, number: nonce, safeTxHash });
  const url = `${serviceBase(chainId)}/v1/safes/${safe}/multisig-transactions/`;
  const controller = new AbortController();
  const late = new Error("ExternalAPIError: Safe Transaction Service didn't answer in time");
  const timer = setTimeout(() => controller.abort(late), POST_LIMIT_MS);
  let response: Response;
  let body = "";
  try {
    response = await fetch(url, {
      method: "POST",
      headers: requestHeaders(true),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (response.ok) return;
    body = await response.text().catch(() => "");
  } catch (error) {
    // The browser can give its own error for an answer that was cut off.
    throw controller.signal.aborted ? late : error;
  } finally {
    clearTimeout(timer);
  }
  // 422 with a "already exists"/"duplicated" style message means the exact
  // proposal (same safeTxHash) is already on the service.
  if (response.status === 422 && /exist|duplicate/i.test(body)) return;
  throw new Error(`SafeServiceError: Proposing Safe transaction failed (${response.status}): ${body.slice(0, 300)}`);
}

/** Fetches a proposed/executed multisig transaction by its safeTxHash. */
export async function getSafeTx(chainId: number, safeTxHash: Hex): Promise<SafeServiceTx | null> {
  const result = await getJson<RawSafeTx>(`${serviceBase(chainId)}/v1/multisig-transactions/${safeTxHash}/`);
  return result && toServiceTx(result);
}

/**
 * Every transaction that waits in a Safe's queue at `fromNonce` or later, by
 * number. Throws when the service can't tell, when it doesn't know the Safe, and
 * on a number that can't be right, because a new request is signed after it.
 * Only trusted ones: what nobody verified must not move our number or block a Safe.
 */
export async function getPendingSafeTxs(chainId: number, safe: Address, fromNonce: number): Promise<SafeServiceTx[]> {
  const found = new Map<Hex, SafeServiceTx>();
  for (let from = fromNonce; ; ) {
    const url = `${serviceBase(chainId)}/v1/safes/${getAddress(safe)}/multisig-transactions/?executed=false&trusted=true&nonce__gte=${from}&ordering=nonce&limit=100`;
    const page = await getJson<{ next: string | null; results: RawSafeTx[] }>(url);
    if (!page) throw new Error(`ExternalAPIError: Safe Transaction Service doesn't know Safe ${safe}`);
    const txs = page.results.map(toServiceTx);
    const isWrong = ({ nonce }: RawSafeTx) =>
      !/^\d+$/.test(String(nonce)) || Number(nonce) < from || !Number.isSafeInteger(Number(nonce) + 1);
    if (page.results.some(isWrong)) {
      throw new Error(`ExternalAPIError: Safe Transaction Service returned a wrong nonce for Safe ${safe}`);
    }
    for (const tx of txs) found.set(tx.safeTxHash, tx);
    const last = txs.at(-1);
    if (!page.next || !last) return [...found.values()];
    // Reads on from the last number, not from an offset: that would skip some when the queue moves meanwhile.
    from = Math.max(last.nonce, from + 1);
  }
}

/**
 * All proposals sitting at one Safe nonce — used to detect a rejection tx or a
 * competing proposal that will consume (or has consumed) our nonce.
 */
export async function getSafeTxsAtNonce(chainId: number, safe: Address, nonce: number): Promise<SafeServiceTx[]> {
  const result = await getJson<{ results: RawSafeTx[] }>(
    `${serviceBase(chainId)}/v1/safes/${safe}/multisig-transactions/?nonce=${nonce}`,
  );
  return (result?.results ?? []).map(toServiceTx);
}

/**
 * Best-effort removal of a superseded proposal from co-signers' queues (e.g.
 * after re-proposing with fresh swap calldata at the same nonce). Requires an
 * EIP-712 DeleteRequest signature from the proposer; failures are swallowed —
 * the replacement proposal is what matters, a stale queue entry is cosmetic.
 */
export async function deleteSafeProposal(
  chainId: number,
  safeTxHash: Hex,
  signDeleteRequest: (safeTxHash: Hex, totp: number) => Promise<Hex>,
): Promise<boolean> {
  try {
    const totp = Math.floor(Date.now() / 3600 / 1000);
    const signature = await signDeleteRequest(safeTxHash, totp);
    const response = await fetch(`${serviceBase(chainId)}/v1/multisig-transactions/${safeTxHash}/`, {
      method: "DELETE",
      headers: requestHeaders(true),
      body: JSON.stringify({ safeTxHash, signature }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
