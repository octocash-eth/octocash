import type { Address, Hex } from "viem";
import type { GasRefuelQuote } from "./gas-refuel";

const GASZIP_API_BASE = "https://backend.gas.zip/v2";

/**
 * Gas.zip "Direct Deposit v2" contract — the same address on every chain it
 * supports (verified on Ethereum, Optimism, Arbitrum, Base and others). A
 * refuel is a plain native transfer to this address whose calldata encodes the
 * outbound chain(s) and recipient; Gas.zip's relayers deliver native on the
 * destination, typically within seconds.
 * https://dev.gas.zip/gas/code-examples/eoa/directDeposit
 */
export const GASZIP_DIRECT_DEPOSIT: Address = "0x391E7C679d29bD940d63be94AD22A25d25b5A604";

// Reviewed Gas.zip v2 short chain IDs. Never take the transfer target from quote calldata.
const SHORT: Record<number, number> = { 1: 255, 10: 55, 100: 16, 130: 362, 137: 17, 8453: 54, 42161: 57, 59144: 59 };
export interface GasZipChain {
  chain: number;
  short: number;
  price: number;
  decimals: number;
  inbound: boolean;
  minInboundNative: bigint;
  maxInboundNative: bigint;
  minOutboundNative: bigint;
  maxOutboundNative: bigint;
}
export interface QuoteOptions {
  chains?: Map<number, GasZipChain>;
  maxDepositWei?: bigint;
}
function fail(reason: string): never {
  throw new Error(`GasZipError: ${reason}`);
}
// The API sends unquoted wei. Use the original JSON integer even above 2^53.
async function get<T>(path: string): Promise<T> {
  const response = await fetch(GASZIP_API_BASE + path, { signal: AbortSignal.timeout(6000), cache: "no-store" });
  if (!response.ok) fail(`Quote failed (${response.status})`);
  return JSON.parse(await response.text(), (key, value, context?: { source?: string }) => {
    if (!["expected", "minInboundNative", "minOutboundNative", "maxInboundNative", "maxOutboundNative"].includes(key))
      return value;
    const raw =
      typeof value === "string" ? value : (context?.source ?? (Number.isSafeInteger(value) ? String(value) : ""));
    return /^\d{1,78}$/.test(raw) ? BigInt(raw) : undefined;
  });
}
export async function getGasZipChains(): Promise<Map<number, GasZipChain>> {
  const { chains } = await get<{ chains: GasZipChain[] }>("/chains");
  const result = new Map<number, GasZipChain>();
  for (const c of chains) {
    if (!SHORT[c.chain] || SHORT[c.chain] !== c.short || c.decimals !== 18 || !Number.isFinite(c.price) || c.price <= 0)
      continue;
    if (
      ![c.minInboundNative, c.maxInboundNative, c.minOutboundNative, c.maxOutboundNative].every(
        (v) => typeof v === "bigint" && v >= 0n,
      )
    )
      continue;
    result.set(c.chain, c);
  }
  return result;
}
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const price = (chain: GasZipChain) => BigInt(Math.round(chain.price * 1e9));
// All supported native currencies have 18 decimals.
export function depositRange(source: GasZipChain, dest: GasZipChain, target: bigint) {
  if (source.inbound !== true || target <= 0n || target > dest.maxOutboundNative || !price(source) || !price(dest))
    fail("Outside route limits");
  const output = target < dest.minOutboundNative ? dest.minOutboundNative : target;
  const converted = ceil(output * price(dest), price(source));
  let initial = converted;
  if (initial < source.minInboundNative) initial = source.minInboundNative;
  return { initial, output, minimumApplied: output > target || initial > converted };
}
interface ResponseBody {
  error?: string;
  quotes?: { chain: number; expected?: bigint; error?: string }[];
  calldata?: Hex;
  expires?: number;
}

export async function getGasZipRefuelQuote(
  fromChainId: number,
  toChainId: number,
  targetOutputWei: bigint,
  from: Address,
  to: Address,
  options: QuoteOptions = {},
): Promise<GasRefuelQuote> {
  const chains = options.chains ?? (await getGasZipChains());
  const source = chains.get(fromChainId),
    dest = chains.get(toChainId);
  if (!source || !dest || !SHORT[toChainId]) fail("Unsupported chain or missing price");
  const { initial, output, minimumApplied } = depositRange(source, dest, targetOutputWei);
  const cap =
    options.maxDepositWei !== undefined && options.maxDepositWei < source.maxInboundNative
      ? options.maxDepositWei
      : source.maxInboundNative;
  if (cap < source.minInboundNative || cap <= 0n) fail("Below route minimum at deposit cap");
  const recipient = from.toLowerCase() === to.toLowerCase() ? "01" : `02${to.slice(2).toLowerCase()}`;
  const calldata: Hex = `0x${recipient}${SHORT[toChainId].toString(16).padStart(4, "0")}`;
  const bounded = (value: bigint) => (value > cap ? cap : value);
  let deposit = bounded(initial);
  for (let attempt = 0; attempt < 3; attempt++) {
    const body = await get<ResponseBody>(
      `/quotes/${fromChainId}/${deposit}/${toChainId}?${new URLSearchParams({ from, to })}`,
    );
    const entry = body.quotes?.length === 1 ? body.quotes[0] : undefined;
    if (body.error || entry?.error) fail(entry?.error ?? body.error ?? "Route unavailable");
    if (
      entry?.chain !== toChainId ||
      typeof entry.expected !== "bigint" ||
      entry.expected <= 0n ||
      entry.expected > dest.maxOutboundNative ||
      body.calldata?.toLowerCase() !== calldata
    )
      fail("Invalid deposit quote");
    if (typeof body.expires !== "number" || !Number.isSafeInteger(body.expires) || body.expires * 1000 <= Date.now())
      fail("Expired quote");
    if (entry.expected >= output)
      return {
        provider: "gaszip",
        fromChainId,
        toChainId,
        depositWei: deposit,
        expectedWei: entry.expected,
        minDeliveredWei: targetOutputWei,
        expiresAtMs: body.expires * 1000,
        minimumApplied,
        tx: { to: GASZIP_DIRECT_DEPOSIT, data: calldata, value: deposit },
      };
    if (deposit === cap) fail("Insufficient output at deposit cap");
    const next = ceil(deposit * output, entry.expected);
    deposit = bounded(next);
  }
  return fail("Insufficient quoted output");
}
