import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { type Address, formatUnits, getAddress, isAddress, isAddressEqual, parseUnits, zeroAddress } from "viem";
import { normalize } from "viem/ens";
import { useDashboardForm } from "~/context/run-provider";
import { usePriceMap, useRegisterPrices } from "~/context/token-price-provider";
import { chains, supportedChains } from "~/data/supported-chains";
import { USDC } from "~/data/token-contracts";
import { checkAmount, defaultChain, MAINNET, withSelection } from "~/hooks/use-consolidation-form";
import { useConsolidationRecords } from "~/hooks/use-consolidation-records";
import type { SafeCheck } from "~/hooks/use-enabled-safe-accounts";
import { type AccountsMap, accountFor, controlledChainIds, controlledOn, type SafeAccount } from "~/lib/accounts";
import { chooseHoldingWallet, formatPaymentAmount } from "~/lib/payment";
import {
  covers,
  feeReserve,
  maxPayment,
  min,
  needs,
  type Pick,
  type PickerTarget,
  type PickerToken,
  paymentFee,
  pickTokens,
  toPickerTokens,
} from "~/lib/payment-picker";
import { MAX_SOURCE_TOKENS } from "~/lib/planning";
import { getPublicClient } from "~/lib/public-client";
import { isRailgunAddress } from "~/lib/railgun";
import {
  type DashboardForm,
  EMPTY_FORM,
  type PaymentFormState,
  type RunRequest,
  type TokenOption,
} from "~/lib/run-record";
import type { RunScope } from "~/lib/run-scope";
import { type SellRequest, SPARE, sellQuote } from "~/lib/sell-quote";
import { getTokenId } from "~/lib/tokens";
import type { ConsolidationState, SourceToken, TokenAmount } from "~/lib/types";

export { formatExactAmount, formatPaymentAmount } from "~/lib/payment";
export type { TokenOption } from "~/lib/run-record";

/** How often the fee reserve is read while the form is on screen. */
export const FEE_REFRESH_MS = 60_000;
/** For how long what a token sells for counts. The review asks again anyway. */
const SELL_FRESH_MS = 60_000;
/** Below this share of its market price, the fees don't explain what a token sells for: there is too little to trade with. */
const LOW_LIQUIDITY = 0.985;
/** Comes after every token that sells well. */
const LOW_LIQUIDITY_RANK = 10;

export interface PaymentFields {
  recipient: string;
  amount: string;
  chainId: number;
  token: TokenOption;
}

export interface RecipientNote {
  kind: "own" | "paid-before" | "new" | "error";
  text: string;
}

export interface PaymentForm {
  fields: PaymentFields;
  set(patch: Partial<PaymentFields>): void;
  /** Where can be paid: everywhere, but a Safe only pays and gets money where the person controls it. */
  chainIds: number[];
  recipientNote: RecipientNote | null;
  /** The address that would be paid: typed, or what the name resolved to. Null while unknown or not allowed. */
  recipientAddress: Address | null;
  /** The ENS name that was typed, when there is one. */
  recipientName: string | null;
  /** An ENS name is being looked up. */
  isResolving: boolean;
  /** Why the amount can't be paid as typed; null when it can (or is empty). */
  amountError: string | null;
  /** The amount in token units; null when empty or not valid. */
  amountRaw: bigint | null;
  /** The selected tokens that can pay, by id (see `getTokenId`), as the picker counts them. */
  candidates: ReadonlyMap<string, Candidate>;
  /** How much of each selected token the payment uses: only what it needs. */
  pick: Pick;
  /** The tokens it uses, in that order, with what each pays as a share of the target (for display). */
  rows: PaymentRow[];
  /** The selected tokens that it doesn't use. Empty until there is an amount. */
  unused: { id: string; token: TokenAmount; why: string }[];
  /** What the selected tokens really sell for is being looked up. */
  isChecking: boolean;
  /** Looks up again what couldn't be; null when nothing failed. */
  retryChecks: (() => void) | null;
  /** USD value of a token amount, as the dashboard has it. */
  usdOf: (token: TokenAmount) => number | undefined;
  /** What the amount is worth in USD; undefined without an amount or a price. */
  amountUsd: number | undefined;
  /** Selects the tokens that cover what is missing; null when nothing is, or there are none. */
  pickForMe: (() => void) | null;
  /** Gather `by` more than the amount, in its units (after a review found the pick short). The amount stays. */
  raiseBy(by: bigint): void;
  holding: Address | null;
  /** What stays in the holding wallet after the payment, before fees, in the token's units. */
  staysEstimate: bigint;
  message: string | null;
  /** The selected tokens fall short, but others can help: the token list should be open. */
  isShort: boolean;
  request: RunRequest | null;
  /** Why there is no request, in the order the person would fix it; null when there is one. */
  blockedReason: string | null;
  /** Reads the fees again and builds the request from what they leave. Null when that isn't possible (any more). */
  review(): Promise<RunRequest | null>;
}

export interface PaymentRow {
  id: string;
  token: TokenAmount;
  amount: bigint;
  share: number;
  /** What it sells for, as far as it is known. */
  usd: number;
  isLowLiquidity: boolean;
}

interface Options {
  /** Whose money pays. A Safe pays from itself and gathers the money in itself; accounts never use a Safe. */
  scope: RunScope;
  tokens: TokenAmount[];
  connected: readonly Address[];
  accounts?: AccountsMap;
  /** How far each enabled Safe in `accounts` got, by lowercase address. */
  safeChecks?: ReadonlyMap<string, SafeCheck>;
  usdOf: (token: TokenAmount) => number | undefined;
  /** Off while the form isn't on screen: then nothing is looked up or read again. */
  isActive?: boolean;
}

export function defaultPayment(chainId = MAINNET): PaymentFormState {
  return { recipient: "", amount: "", chainId, token: defaultToken(chainId) };
}

/** USDC on that chain, or its native coin. */
export function defaultToken(chainId: number): TokenOption {
  const usdc = USDC[chainId];
  if (usdc) return { address: usdc, decimals: 6, symbol: chainId === 100 ? "USDC.e" : "USDC" };
  const native = chains[chainId as keyof typeof chains]?.nativeCurrency;
  return { address: zeroAddress, decimals: native?.decimals ?? 18, symbol: native?.symbol ?? "ETH" };
}

/** The form with the payment's pick raised by `by` (token units). For a review that found it short. */
export function withPaymentRaised(form: DashboardForm, by: bigint): DashboardForm {
  const payment = form.payment ?? defaultPayment();
  const extra = BigInt(payment.extra ?? "0") + by;
  return { ...form, mode: "payment", payment: { ...payment, extra: extra.toString() } };
}

/** The request with `more` added to what it uses, and the form raised by the `missing` amount that this is for. */
export function withMore(request: RunRequest, more: readonly TokenAmount[], missing: bigint): RunRequest {
  const sourceTokens = [...request.sourceTokens];
  for (const added of more) {
    const { amount, chainId, token, walletAddress, symbol, decimals, name } = added;
    const id = getTokenId(added);
    const index = sourceTokens.findIndex((source) => getTokenId(source) === id);
    if (index >= 0) sourceTokens[index] = { ...sourceTokens[index], amount: sourceTokens[index].amount + amount };
    else sourceTokens.push({ amount, chainId, token, walletAddress, symbol, decimals, name });
  }
  const form = request.form ?? EMPTY_FORM;
  const selection = [...new Set([...form.selection, ...more.map(getTokenId)])];
  return { ...request, sourceTokens, form: withPaymentRaised({ ...form, selection }, missing) };
}

/** Which form the sidebar shows. Switching keeps both. */
export function usePaymentMode(
  scope: RunScope,
): ["consolidate" | "payment", (mode: "consolidate" | "payment") => void] {
  const [form, updateForm] = useDashboardForm(scope);
  const setMode = React.useCallback(
    (mode: "consolidate" | "payment") => updateForm((f) => (f.mode === mode ? f : { ...f, mode })),
    [updateForm],
  );
  return [form.mode ?? "consolidate", setMode];
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure parts

type Recipient =
  | { kind: "empty" }
  | { kind: "bad"; text: string }
  | { kind: "address"; address: Address }
  | { kind: "name"; name: string; normalized: string };

export const RECIPIENT_TEXT = {
  invalid: "Enter a full address or an ENS name.",
  checksum: "Check this address: its capital letters don't match. Copy it again.",
  railgun: "Payments to a Railgun address aren't available yet.",
  zero: "This is the zero address. Anything sent there is lost.",
  contract: (symbol: string) => `This is the ${symbol} contract, not a wallet. Anything sent there is lost.`,
  notFound: (name: string) => `No address found for ${name}.`,
  lookupFailed: (name: string) => `Couldn't look up ${name}. Try again.`,
  own: "This is one of your own wallets.",
  ownSafe: "This is one of your Safes.",
  paidBefore: (date: string) => `You last sent here on ${date}.`,
  new: "You haven't sent to this address before. Check every character.",
  newName: "You haven't sent to this address before. Check the name.",
} as const;

export const ONLY_WALLET = "Choose a different recipient. This is already your wallet.";
export const SAME_SAFE = "Choose a different recipient. The money is already in this Safe.";

function parseRecipient(text: string): Recipient {
  const value = text.trim();
  if (value === "") return { kind: "empty" };
  if (value.startsWith("0zk") || isRailgunAddress(value)) return { kind: "bad", text: RECIPIENT_TEXT.railgun };
  if (isAddress(value)) return { kind: "address", address: getAddress(value) };
  if (isAddress(value, { strict: false })) return { kind: "bad", text: RECIPIENT_TEXT.checksum };
  if (/\.[a-z]{2,}$/i.test(value)) {
    try {
      return { kind: "name", name: value, normalized: normalize(value) };
    } catch {
      return { kind: "bad", text: RECIPIENT_TEXT.invalid };
    }
  }
  return { kind: "bad", text: RECIPIENT_TEXT.invalid };
}

/** The amount in token units, or why it can't be paid. Commas between thousands are allowed. */
export function parsePaymentAmount(text: string, token: TokenOption): { raw: bigint | null; error: string | null } {
  let value = text.trim();
  if (value === "") return { raw: null, error: null };
  // Commas between thousands only where they can't be decimals: with a dot part, or more than one group.
  if (/^\d{1,3}(,\d{3})+\.\d*$/.test(value) || /^\d{1,3}(,\d{3}){2,}$/.test(value)) value = value.replaceAll(",", "");
  if (/^\d*,\d*$/.test(value) && value !== ",") return { raw: null, error: "Use a dot for decimals, like 1.5" };
  if (!/^\d*\.?\d*$/.test(value) || value === ".") return { raw: null, error: "Enter a number" };
  const decimals = value.split(".")[1]?.length ?? 0;
  if (decimals > token.decimals) {
    return {
      raw: null,
      error:
        token.decimals === 0
          ? `${token.symbol} has no decimals`
          : `${token.symbol} has at most ${token.decimals} decimals`,
    };
  }
  const raw = parseUnits(value, token.decimals);
  if (raw === 0n) return { raw: null, error: "Enter an amount above 0" };
  return { raw, error: null };
}

function shortDate(at: number): string {
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/** When this address was last paid; only payments that went out count. */
export function lastPaidAt(records: readonly ConsolidationState[], address: Address): number | null {
  let last: number | null = null;
  for (const record of records) {
    if (record.kind !== "payment" || record.payment?.outcome !== "paid") continue;
    if (!isAddressEqual(record.payment.recipient, address)) continue;
    if (last === null || record.updatedAt > last) last = record.updatedAt;
  }
  return last;
}

interface PickContext {
  /** Tokens that may pay: of the scope, not in the recipient's wallet. */
  sources: TokenAmount[];
  target: { token: Address; chainId: number; decimals: number; price: number | undefined; hasCosigners: boolean };
  usdOf: (token: TokenAmount) => number | undefined;
  reserveOf: (chainId: number) => bigint | undefined;
}

interface Candidate {
  token: TokenAmount;
  picker: PickerToken;
}

/** What a token sells for: USD per whole token, for up to `amount` of it. Or nobody buys it, or that isn't known. */
type Sells = { price: number; amount: bigint } | "nothing" | "failed" | undefined;

interface Picked {
  candidates: Map<string, Candidate>;
  target: PickerTarget;
  pick: Pick;
}

/** The tokens that can pay, at market prices. */
function candidatesOf(ctx: PickContext): Map<string, Candidate> {
  const candidates = new Map<string, Candidate>();
  for (const token of ctx.sources) {
    const [picker] = toPickerTokens([token], ctx.target, ctx.usdOf, ctx.reserveOf);
    if (!picker) continue;
    // Without a price for what is paid, only that token itself can pay.
    if (ctx.target.price === undefined && picker.rank !== 0) continue;
    const id = getTokenId(token);
    candidates.set(id, { token, picker: { ...picker, id } });
  }
  return candidates;
}

/** Only the selected ones, up to the amounts entered for them, and worth what they really sell for. */
function selectedOf(ctx: PickContext, limits: ReadonlyMap<string, bigint>, sells: ReadonlyMap<string, Sells>) {
  const candidates = new Map<string, Candidate>();
  for (const [id, { token, picker }] of candidatesOf(ctx)) {
    const limit = limits.get(id);
    if (limit === undefined || limit <= 0n) continue;
    const found = sells.get(id);
    let spendable = min(picker.spendable, limit);
    let { price, rank } = picker;
    if (found === "nothing" || found === "failed") spendable = 0n;
    else if (found) {
      // Nothing is known of a larger amount.
      spendable = min(spendable, found.amount);
      if (isLow(found.price, price)) rank += LOW_LIQUIDITY_RANK;
      price = Math.min(price, found.price);
    }
    candidates.set(id, { token, picker: { ...picker, spendable, price, rank } });
  }
  return candidates;
}

const isLow = (price: number, market: number) => price < market * LOW_LIQUIDITY;

const targetOf = (ctx: PickContext, raw: bigint): PickerTarget => ({
  raw,
  decimals: ctx.target.decimals,
  price: ctx.target.price ?? 1,
});

function pickWith(
  ctx: PickContext,
  limits: ReadonlyMap<string, bigint>,
  sells: ReadonlyMap<string, Sells>,
  raw: bigint,
): Picked {
  const candidates = selectedOf(ctx, limits, sells);
  const target = targetOf(ctx, raw);
  // The person chose them, so all of them may be used.
  const pick = pickTokens(
    [...candidates.values()].map((c) => c.picker),
    target,
    candidates.size,
  );
  return { candidates, target, pick };
}

/** Rounded up to two digits, so that a small move of a price asks for nothing new. */
function roundUp(raw: bigint): bigint {
  const digits = raw.toString().length;
  if (digits <= 2) return raw;
  const unit = 10n ** BigInt(digits - 2);
  return ((raw + unit - 1n) / unit) * unit;
}

/**
 * What to ask to know what a token sells for: into what is paid when it is on that network, and into USDC, to bridge,
 * elsewhere. Null when it isn't sold at all.
 */
function sellRequestOf(ctx: PickContext, { token, picker }: Candidate, limit: bigint, raw: bigint): SellRequest | null {
  if (picker.rank === 0 || raw <= 0n || limit <= 0n) return null;
  const isOnTarget = token.chainId === ctx.target.chainId;
  const usdc = USDC[token.chainId];
  if (!isOnTarget && (!usdc || isAddressEqual(usdc, token.token))) return null;
  const out = isOnTarget ? { token: ctx.target.token, decimals: ctx.target.decimals } : { token: usdc, decimals: 6 };
  const needed = needs(picker, raw, targetOf(ctx, raw));
  return {
    chainId: token.chainId,
    token: token.token,
    decimals: token.decimals,
    out,
    amount: roundUp((needed * BigInt(Math.round((1 + SPARE) * 100))) / 100n),
    max: limit,
    price: picker.price / (isOnTarget ? (ctx.target.price ?? 1) : 1),
  };
}

const sellKey = (r: SellRequest) =>
  [
    "sell-quote",
    r.chainId,
    r.token.toLowerCase(),
    r.out.token.toLowerCase(),
    min(r.amount, r.max).toString(),
    r.max.toString(),
  ] as const;

/** What `raw` of a picked token is worth in target units, without the margin. */
function worth(t: PickerToken, raw: bigint, target: PickerTarget): bigint {
  return t.rank === 0 ? raw : (covers(t, raw, target) * 101n) / 100n;
}

// ---------------------------------------------------------------------------------------------------------------------

function resolveName(name: string): Promise<Address | null> {
  return getPublicClient(1).getEnsAddress({ name });
}

const feeQuery = (chainId: number) => ({
  queryKey: ["fee-reserve", chainId] as const,
  queryFn: () => feeReserve(chainId),
});

/** What sending a payment in the native coin costs: gathered on top of the amount. */
const paymentFeeQuery = (chainId: number) => ({
  queryKey: ["payment-fee", chainId] as const,
  queryFn: () => paymentFee(chainId),
});

const CHECKING_FEES = "Checking network fees…";
const CHECKING_SELLS = "Checking what your tokens sell for…";

/**
 * The "Send exact amount" form: recipient, amount, token and chain, and the request for the run page. It is paid with
 * the tokens selected on the dashboard, the same as for a consolidation, up to the amounts entered there. Only what the
 * payment needs of them is used, counted at what they really sell for. It lives in the form that the tab has for this
 * scope, so it is still there after "Back" from the review.
 */
export function usePaymentForm({
  scope,
  tokens,
  connected,
  accounts,
  safeChecks,
  usdOf,
  isActive = true,
}: Options): PaymentForm {
  const [form, updateForm] = useDashboardForm(scope);
  const safe = scope.kind === "safe" ? getAddress(scope.safe) : null;
  const safeAccount = safe ? safeOf(accounts, safe) : undefined;
  // Of a Safe that isn't read yet nothing is known, so Ethereum has to do.
  const firstChain = safeAccount ? defaultChain(controlledChainIds(safeAccount)) : undefined;
  const initial = React.useMemo(() => defaultPayment(firstChain), [firstChain]);
  const state = form.payment ?? initial;
  const { consolidations } = useConsolidationRecords();
  const queryClient = useQueryClient();
  const fields: PaymentFields = React.useMemo(
    () => ({ recipient: state.recipient, amount: state.amount, chainId: state.chainId, token: state.token }),
    [state.recipient, state.amount, state.chainId, state.token],
  );

  const updatePayment = React.useCallback(
    (change: (p: PaymentFormState) => PaymentFormState) =>
      updateForm((f) => ({ ...f, payment: change(f.payment ?? initial) })),
    [updateForm, initial],
  );

  // Recipient
  const recipient = parseRecipient(state.recipient);
  const ens = useQuery({
    queryKey: ["ens-address", recipient.kind === "name" ? recipient.normalized : ""],
    queryFn: () => resolveName(recipient.kind === "name" ? recipient.normalized : ""),
    enabled: isActive && recipient.kind === "name",
    // What is shown is what is paid: a name is looked up once, not again behind the person's back.
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });
  let resolved: Address | null = null;
  let recipientError: string | null = null;
  let isResolving = false;
  if (recipient.kind === "bad") recipientError = recipient.text;
  else if (recipient.kind === "address") resolved = recipient.address;
  else if (recipient.kind === "name") {
    if (ens.data) resolved = getAddress(ens.data);
    else if (ens.isError) recipientError = RECIPIENT_TEXT.lookupFailed(recipient.name);
    else if (ens.data === null) recipientError = RECIPIENT_TEXT.notFound(recipient.name);
    else isResolving = true;
  }
  if (resolved && isAddressEqual(resolved, zeroAddress)) recipientError = RECIPIENT_TEXT.zero;
  else if (resolved && isAddressEqual(resolved, state.token.address) && state.token.address !== zeroAddress) {
    recipientError = RECIPIENT_TEXT.contract(state.token.symbol);
  }
  const recipientAddress = recipientError ? null : resolved;

  const isOwnAddress = (address: Address) =>
    connected.some((w) => isAddressEqual(w, address)) ||
    [...(accounts?.keys() ?? [])].some((w) => isAddress(w) && isAddressEqual(w, address));
  let recipientNote: RecipientNote | null = null;
  if (recipientError) recipientNote = { kind: "error", text: recipientError };
  else if (recipientAddress) {
    const paidAt = lastPaidAt(consolidations, recipientAddress);
    recipientNote = isOwnAddress(recipientAddress)
      ? {
          kind: "own",
          text: safeOf(accounts, recipientAddress) ? RECIPIENT_TEXT.ownSafe : RECIPIENT_TEXT.own,
        }
      : paidAt !== null
        ? { kind: "paid-before", text: RECIPIENT_TEXT.paidBefore(shortDate(paidAt)) }
        : { kind: "new", text: RECIPIENT_TEXT.new };
  }

  // Amount
  const { raw: amountRaw, error: amountError } = parsePaymentAmount(state.amount, state.token);
  const extra = BigInt(state.extra ?? "0");

  // What can pay: the person's own wallets and never a Safe, or this Safe and nothing else.
  const own = React.useMemo(
    () =>
      tokens.filter(({ amount, walletAddress, chainId }) => {
        if (amount <= 0n) return false;
        const account = accountFor(accounts, walletAddress);
        if (safe)
          return account.kind === "safe" && isAddressEqual(walletAddress, safe) && controlledOn(account, chainId);
        return account.kind !== "safe" && connected.some((w) => isAddressEqual(w, walletAddress));
      }),
    [tokens, accounts, connected, safe],
  );

  // Native coin kept for fees, from the network's fees of now. A Safe's owner pays the fees, so it keeps nothing.
  const paysFees = safe === null;
  const nativeChains = React.useMemo(
    () =>
      paysFees
        ? [...new Set(own.filter((t) => t.token === zeroAddress).map((t) => t.chainId))].sort((a, b) => a - b)
        : [],
    [own, paysFees],
  );
  const reserveQueries = useQueries({
    queries: nativeChains.map((chainId) => ({
      ...feeQuery(chainId),
      enabled: isActive,
      refetchInterval: isActive ? FEE_REFRESH_MS : (false as const),
      staleTime: FEE_REFRESH_MS / 2,
    })),
  });
  const reserveKey = reserveQueries.map((q) => String(q.data)).join(",");
  const reserves = React.useMemo(
    () => new Map(nativeChains.map((chainId, i) => [chainId, reserveQueries[i]?.data])),
    [nativeChains, reserveKey],
  );

  // A payment in the native coin also pays for its own sending out of what is gathered.
  const isNativeTarget = paysFees && state.token.address === zeroAddress;
  const feeOfPayment = useQuery({
    ...paymentFeeQuery(state.chainId),
    enabled: isActive && isNativeTarget,
    refetchInterval: isActive && isNativeTarget ? FEE_REFRESH_MS : false,
    staleTime: FEE_REFRESH_MS / 2,
  });
  /** Null while it isn't known (only for a native coin). */
  const sendFee: bigint | null = isNativeTarget ? (feeOfPayment.data ?? null) : 0n;

  // Asked for only while the form is on screen.
  const targetIdentity = React.useMemo(
    () => (isActive ? [{ chainId: state.chainId, token: state.token.address }] : []),
    [isActive, state.chainId, state.token.address],
  );
  useRegisterPrices(targetIdentity);
  const { priceFor } = usePriceMap();
  const targetPrice = isActive ? priceFor({ chainId: state.chainId, token: state.token.address }) : undefined;

  const nativeOf = React.useCallback(
    (wallet: Address) =>
      own
        .filter(
          (t) => t.chainId === state.chainId && t.token === zeroAddress && isAddressEqual(t.walletAddress, wallet),
        )
        .reduce((sum, t) => sum + t.amount, 0n),
    [own, state.chainId],
  );
  const holdingFor = (recipientOrZero: Address) => {
    if (safe) {
      const canHold = safeAccount !== undefined && controlledOn(safeAccount, state.chainId);
      return canHold && !isAddressEqual(safe, recipientOrZero) ? safe : null;
    }
    return chooseHoldingWallet({
      tokens: own,
      connected,
      accounts,
      token: state.token.address,
      chainId: state.chainId,
      recipient: recipientOrZero,
      nativeOf,
    });
  };
  const holding = holdingFor(recipientAddress ?? zeroAddress);
  const isOnlyWallet = holding === null && recipientAddress !== null && holdingFor(zeroAddress) !== null;

  // Money for a Safe of the person is only theirs where they control it.
  const receiver = recipientAddress ? safeOf(accounts, recipientAddress) : undefined;
  const ends = [safeAccount, receiver].filter((account) => account !== undefined);
  const chainIds = supportedChains
    .map(({ id }) => id as number)
    .filter((chainId) => ends.every((account) => controlledOn(account, chainId)));
  const blockingSafe = ends.find((account) => !controlledOn(account, state.chainId));
  let chainMessage: string | null = null;
  if (blockingSafe) {
    const isThis = blockingSafe === safeAccount;
    const name = chainName(state.chainId);
    const isUnchecked = safeChecks?.get(blockingSafe.address.toLowerCase())?.failedChainIds.includes(state.chainId);
    // It can be there with other owners: then it is there, but not the person's.
    const isThere = blockingSafe.deployments[state.chainId] !== undefined;
    chainMessage = isUnchecked
      ? `We couldn't check ${isThis ? "this" : "that"} Safe on ${name}. Try again, or choose another chain.`
      : isThere
        ? `You can't sign for ${isThis ? "this" : "that"} Safe on ${name}. Choose another chain.`
        : isThis
          ? `This Safe can't send on ${name}. Choose another chain.`
          : `That Safe isn't on ${name}. Choose another chain.`;
  } else if (recipientAddress && !receiver) {
    // One of the person's Safes, but where it is isn't known.
    const status = safeChecks?.get(recipientAddress.toLowerCase())?.status;
    if (status === "loading") chainMessage = "Checking that Safe…";
    if (status === "unread") chainMessage = "We couldn't check that Safe. Try again later.";
  }

  const hasCosigners =
    safeAccount !== undefined &&
    Object.values(safeAccount.deployments).some(({ controlled, threshold }) => controlled && threshold > 1);

  const ctx: PickContext = React.useMemo(
    () => ({
      sources: own.filter((t) => !recipientAddress || !isAddressEqual(t.walletAddress, recipientAddress)),
      target: {
        token: state.token.address,
        chainId: state.chainId,
        decimals: state.token.decimals,
        price: targetPrice,
        hasCosigners,
      },
      usdOf,
      reserveOf: (chainId: number) => (paysFees ? reserves.get(chainId) : 0n),
    }),
    [own, recipientAddress, state.token, state.chainId, targetPrice, hasCosigners, usdOf, reserves, paysFees],
  );
  const targetRaw = (amountRaw ?? 0n) + extra + (sendFee ?? 0n);

  // What is selected, with the most that may be used of it.
  const selected = React.useMemo(() => {
    const byId = new Map(tokens.map((token) => [getTokenId(token), token]));
    return form.selection.flatMap((id) => byId.get(id) ?? []);
  }, [tokens, form.selection]);
  const hasLimitError = selected.some((token) => checkAmount(form.amounts[getTokenId(token)] ?? "", token) !== null);
  const limits = React.useMemo(() => {
    const out = new Map<string, bigint>();
    for (const token of selected) {
      const id = getTokenId(token);
      const text = form.amounts[id]?.trim();
      if (text === undefined) out.set(id, token.amount);
      else out.set(id, text === "" || checkAmount(text, token) !== null ? 0n : parseUnits(text, token.decimals));
    }
    return out;
  }, [selected, form.amounts]);

  // What they sell for. Only a token that the payment would use is asked for: when it sells for less than its price
  // says, the next one is, too.
  const everything = React.useMemo(() => candidatesOf(ctx), [ctx]);
  const checks = React.useMemo(() => {
    const out: { id: string; key: string; request: SellRequest }[] = [];
    if (amountRaw === null) return out;
    for (const [id, limit] of limits) {
      const candidate = everything.get(id);
      const request = candidate && sellRequestOf(ctx, candidate, limit, targetRaw);
      if (request) out.push({ id, key: sellKey(request).join(), request });
    }
    return out;
  }, [ctx, everything, limits, targetRaw, amountRaw]);
  const [asked, setAsked] = React.useState<ReadonlySet<string>>(new Set());
  const sellQueries = useQueries({
    queries: checks.map(({ key, request }) => ({
      queryKey: sellKey(request),
      queryFn: () => sellQuote(request),
      enabled: isActive && asked.has(key),
      staleTime: SELL_FRESH_MS,
      retry: 1,
    })),
  });
  const sellsKey = sellQueries
    .map(({ data, isError }) => (data ? `${data.amountIn}/${data.amountOut}` : data === null ? "none" : isError))
    .join();
  const sells = React.useMemo(() => {
    const out = new Map<string, Sells>();
    checks.forEach(({ id, request }, i) => {
      const { data, isError } = sellQueries[i];
      if (data) {
        const outPrice = request.out.token === ctx.target.token ? (ctx.target.price ?? 1) : 1;
        const perToken =
          Number(formatUnits(data.amountOut, request.out.decimals)) /
          Number(formatUnits(data.amountIn, request.decimals));
        out.set(id, { price: perToken * outPrice, amount: data.amountIn });
      } else if (data === null) out.set(id, "nothing");
      else if (isError) out.set(id, "failed");
    });
    return out;
  }, [checks, sellsKey, ctx.target]);

  const picked = React.useMemo(() => pickWith(ctx, limits, sells, targetRaw), [ctx, limits, sells, targetRaw]);
  const { pick } = picked;
  const unknown = checks.filter(({ id }) => pick.amounts.has(id) && !sells.has(id)).map(({ key }) => key);
  const isChecking = unknown.length > 0;
  const unknownKey = unknown.join(" ");
  React.useEffect(() => {
    if (unknownKey) setAsked((before) => new Set([...before, ...unknownKey.split(" ")]));
  }, [unknownKey]);
  const failed = sellQueries.filter(({ isError, data }) => isError && data === undefined);
  const retryChecks = failed.length > 0 ? () => failed.forEach((query) => void query.refetch()) : null;

  const latest = React.useRef({ ctx, targetRaw, limits, sells, sendFee });
  latest.current = { ctx, targetRaw, limits, sells, sendFee };

  const rows = React.useMemo(() => {
    const out: PaymentRow[] = [];
    for (const [id, amount] of pick.amounts) {
      const c = picked.candidates.get(id);
      if (!c || amount <= 0n) continue;
      const pays = covers(c.picker, amount, picked.target);
      const share = picked.target.raw > 0n ? Number((pays * 10_000n) / picked.target.raw) / 10_000 : 0;
      const usd = Number(formatUnits(amount, c.token.decimals)) * c.picker.price;
      const market = everything.get(id)?.picker.price ?? c.picker.price;
      out.push({ id, token: c.token, amount, share, usd, isLowLiquidity: isLow(c.picker.price, market) });
    }
    return out;
  }, [pick, picked, everything]);

  const unused = React.useMemo(() => {
    if (amountRaw === null) return [];
    return selected.flatMap((token) => {
      const id = getTokenId(token);
      if (pick.amounts.has(id)) return [];
      const found = sells.get(id);
      const candidate = everything.get(id);
      const isTheirs = recipientAddress !== null && isAddressEqual(token.walletAddress, recipientAddress);
      const why = isTheirs
        ? "Already theirs"
        : found === "nothing"
          ? "Can't be sold"
          : found === "failed"
            ? "Couldn't be checked"
            : !candidate
              ? usdOf(token) === undefined
                ? "No price"
                : "Can't be used"
              : pick.missing === 0n || candidate.picker.spendable > 0n
                ? "Not needed"
                : ctx.reserveOf(token.chainId) === undefined
                  ? "Checking network fees"
                  : "Kept for network fees";
      return [{ id, token, why }];
    });
  }, [amountRaw, selected, pick, sells, everything, recipientAddress, usdOf, ctx]);

  // What isn't selected yet and covers the rest.
  const more = React.useMemo(() => {
    if (amountRaw === null || pick.missing === 0n) return [];
    const others = [...everything.values()].flatMap(({ picker }) => (limits.has(picker.id) ? [] : [picker]));
    const found = pickTokens(others, targetOf(ctx, pick.missing));
    const ids = [...found.amounts.keys()];
    return found.missing === 0n && selected.length + ids.length <= MAX_SOURCE_TOKENS ? ids : [];
  }, [amountRaw, pick, everything, limits, ctx, selected.length]);
  const pickForMe =
    more.length > 0 && !isChecking
      ? () => updateForm((f) => withSelection(f, [...selected.map(getTokenId), ...more]))
      : null;

  const hasAmount = amountRaw !== null;
  // Without the fee, what is missing isn't known yet.
  const isFeeKnown = sendFee !== null;
  const isMissing = hasAmount && isFeeKnown && !isChecking && pick.missing > 0n;
  // Everything there is, with what is known of what it sells for.
  const max = React.useMemo(() => {
    const known = selectedOf(ctx, limits, sells);
    const all = [...everything].map(([id, { picker }]) => {
      const found = known.get(id)?.picker;
      return found && sells.has(id)
        ? { ...picker, price: found.price, spendable: sells.get(id) === "nothing" ? 0n : picker.spendable }
        : picker;
    });
    return maxPayment(all, targetOf(ctx, targetRaw));
  }, [ctx, limits, sells, everything, targetRaw]);
  const isBeyondAll = isMissing && targetRaw > max;
  const isShort = isMissing && !isBeyondAll;
  let message: string | null = null;
  if (chainMessage) message = chainMessage;
  else if (hasAmount && isOnlyWallet) message = safe ? SAME_SAFE : ONLY_WALLET;
  else if (isBeyondAll) {
    const besides = extra + (sendFee ?? 0n);
    const most = max > besides ? max - besides : 0n;
    message = `You can send up to about ${formatPaymentAmount(most, state.token.decimals, targetPrice, "down")} ${state.token.symbol}.`;
  } else if (isShort && retryChecks) {
    message = "We couldn't check what some of your tokens sell for.";
  } else if (isShort && selected.length === 0) {
    message = "Select the tokens to pay with.";
  } else if (isShort) {
    message = `You need ${formatPaymentAmount(pick.missing, state.token.decimals, targetPrice, "up")} ${state.token.symbol} more.`;
  }

  let staysEstimate = 0n;
  if (hasAmount && pick.missing === 0n) {
    for (const [id, raw] of pick.amounts) {
      const c = picked.candidates.get(id);
      if (c) staysEstimate += worth(c.picker, raw, picked.target);
    }
    // The fee for sending a native payment doesn't stay.
    const leaves = amountRaw + (sendFee ?? 0n);
    staysEstimate = staysEstimate > leaves ? staysEstimate - leaves : 0n;
  }

  const build = (p: Picked, payee: Address | null, owner: Address | null): RunRequest | null => {
    if (!payee || !owner || amountRaw === null || p.pick.missing > 0n || p.pick.amounts.size === 0) return null;
    const sourceTokens: SourceToken[] = [];
    for (const [id, amount] of p.pick.amounts) {
      const c = p.candidates.get(id);
      if (!c || amount <= 0n) continue;
      const { token } = c;
      sourceTokens.push({
        amount,
        chainId: token.chainId,
        token: token.token,
        walletAddress: token.walletAddress,
        symbol: token.symbol,
        decimals: token.decimals,
        name: token.name,
      });
    }
    return {
      id: `payment-${Date.now()}`,
      kind: "payment",
      scope,
      sourceTokens,
      destinationToken: {
        token: state.token.address,
        chainId: state.chainId,
        walletAddress: owner,
        symbol: state.token.symbol,
        decimals: state.token.decimals,
      },
      accounts,
      form,
      payment: {
        recipient: payee,
        amount: amountRaw,
        ...(recipient.kind === "name" ? { recipientName: recipient.name } : {}),
      },
    };
  };
  const request =
    isResolving || isOnlyWallet || chainMessage || !isFeeKnown || isChecking || hasLimitError
      ? null
      : build(picked, recipientAddress, holding);
  const latestBuild = React.useRef(build);
  latestBuild.current = build;
  const isRefused = isOnlyWallet || chainMessage !== null;
  const latestRecipient = React.useRef({ recipientAddress, holding, isResolving, isRefused });
  latestRecipient.current = { recipientAddress, holding, isResolving, isRefused };
  const latestState = React.useRef(state);
  latestState.current = state;

  let blockedReason: string | null = null;
  if (!request) {
    if (recipient.kind === "empty") blockedReason = "Enter who to pay.";
    else if (recipientError) blockedReason = recipientError;
    else if (isResolving) blockedReason = `Looking up ${recipient.kind === "name" ? recipient.name : "the name"}…`;
    else if (amountError) blockedReason = amountError;
    else if (amountRaw === null) blockedReason = "Enter the amount they receive.";
    else if (hasLimitError) blockedReason = "Fix the amounts marked in red.";
    else if (message) blockedReason = message;
    else if (!isFeeKnown) blockedReason = CHECKING_FEES;
    else if (isChecking) blockedReason = CHECKING_SELLS;
    else if (!holding) blockedReason = `None of your wallets can send on ${chainName(state.chainId)}.`;
    else blockedReason = "Nothing to pay with yet.";
  }

  const review = React.useCallback(async (): Promise<RunRequest | null> => {
    const { ctx: before, targetRaw: raw, limits: most, sells: found, sendFee: feeBefore } = latest.current;
    const { chainId: payChain } = latestState.current;
    const fresh = new Map<number, bigint | undefined>();
    const readFee = async (): Promise<bigint | null> => {
      if (!isNativeTarget) return 0n;
      try {
        return await queryClient.fetchQuery({ ...paymentFeeQuery(payChain), staleTime: 0 });
      } catch {
        // A failed read keeps the fee read before; without one, nothing is built.
        return feeBefore;
      }
    };
    const [fee] = await Promise.all([
      readFee(),
      ...nativeChains.map(async (chainId) => {
        try {
          fresh.set(chainId, await queryClient.fetchQuery({ ...feeQuery(chainId), staleTime: 0 }));
        } catch {
          // A failed read keeps the reserve read before; without one, the coin isn't used by itself.
          fresh.set(chainId, undefined);
        }
      }),
    ]);
    if (fee === null) return null;
    const now = { ...before, reserveOf: (chainId: number) => fresh.get(chainId) ?? before.reserveOf(chainId) };
    const {
      recipientAddress: payee,
      holding: owner,
      isResolving: resolving,
      isRefused: refused,
    } = latestRecipient.current;
    if (resolving || refused) return null;
    // The target with the fee of now in place of the one it was picked with.
    const target = raw - (feeBefore ?? 0n) + fee;
    return latestBuild.current(pickWith(now, most, found, target), payee, owner);
  }, [nativeChains, isNativeTarget, queryClient]);

  // Changes by the person
  const set = React.useCallback(
    (patch: Partial<PaymentFields>) =>
      updatePayment((p) => {
        const next = { ...p, ...patch };
        if (patch.chainId !== undefined && patch.chainId !== p.chainId && !patch.token) {
          next.token = defaultToken(patch.chainId);
        }
        const targetChanged = next.chainId !== p.chainId || !isAddressEqual(next.token.address, p.token.address);
        // A reformatted amount ("2000" → "2,000.00") is the same amount.
        if (
          targetChanged ||
          parsePaymentAmount(next.amount, next.token).raw !== parsePaymentAmount(p.amount, p.token).raw
        ) {
          delete next.extra;
        }
        return next;
      }),
    [updatePayment],
  );

  const raiseBy = React.useCallback((by: bigint) => updateForm((f) => withPaymentRaised(f, by)), [updateForm]);

  return {
    fields,
    set,
    chainIds,
    recipientNote,
    recipientAddress,
    recipientName: recipient.kind === "name" ? recipient.name : null,
    isResolving,
    amountError,
    amountRaw,
    candidates: picked.candidates,
    pick,
    rows,
    unused,
    isChecking,
    retryChecks,
    pickForMe,
    usdOf,
    amountUsd:
      amountRaw !== null && targetPrice !== undefined
        ? Number(formatUnits(amountRaw, state.token.decimals)) * targetPrice
        : undefined,
    raiseBy,
    holding,
    staysEstimate,
    message,
    isShort,
    request,
    blockedReason,
    review,
  };
}

function safeOf(accounts: AccountsMap | undefined, address: Address): SafeAccount | undefined {
  const account = accountFor(accounts, address);
  return account.kind === "safe" ? account : undefined;
}

function chainName(chainId: number): string {
  return supportedChains.find((chain) => chain.id === chainId)?.name ?? `Chain ${chainId}`;
}
