import { formatUnits } from "viem";
import { type HistoryEntry, type HistoryStatus, STATUS_LABELS } from "./history-entry";
import { chainNameOf } from "./step-progress";
import { formatAdaptiveAmount, getChainName } from "./tokens";
import type { TokenAmount } from "./types";
import { formatAddress } from "./utils";

export interface HistoryFilters {
  query: string;
  kinds: string[];
  statuses: HistoryStatus[];
  symbols: string[];
  chainIds: number[];
  wallets: string[];
  /** Only runs finished within this many days. Null: any time. */
  days: 7 | 30 | 365 | null;
}

export const NO_FILTERS: HistoryFilters = {
  query: "",
  kinds: [],
  statuses: [],
  symbols: [],
  chainIds: [],
  wallets: [],
  days: null,
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Other names a person may type for a chain. */
const CHAIN_ALIASES: Record<number, string> = { 10: "optimism" };

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const tokensOf = (entry: HistoryEntry): TokenAmount[] => [...entry.sources, entry.result];

/** The chain's names, and the name a person may type for it. */
function chainWords(chainId: number): string[] {
  return [chainNameOf(chainId), getChainName(chainId), CHAIN_ALIASES[chainId] ?? ""];
}

/** A typed or shown number as whole part and decimals, without thousands commas and trailing zeros. */
function splitNumber(text: string): { whole: string; decimals: string } | undefined {
  if (!/^\d[\d,]*(\.\d*)?$/.test(text)) return undefined;
  const [whole, decimals = ""] = text.replace(/,/g, "").split(".");
  return { whole: whole.replace(/^0+(?=\d)/, ""), decimals: decimals.replace(/0+$/, "") };
}

/** The amount as plain decimal, and as the page shows it: people type what they saw. */
function amountForms(amount: bigint, decimals: number): { whole: string; decimals: string }[] {
  const plain = formatUnits(amount, decimals);
  const shown = formatAdaptiveAmount(Number(plain), 2).replace(/,/g, "");
  return [splitNumber(plain), splitNumber(shown)].filter((form) => form !== undefined);
}

/** What a word can match in one record. Each kind of text is matched in its own way. */
interface Searchable {
  amounts: { whole: string; decimals: string }[];
  symbols: string[];
  /** The words of names and labels, matched by their start. */
  nameWords: string[];
  /** Addresses, hashes and the id, matched by a part. */
  identifiers: string[];
}

const searchables = new WeakMap<HistoryEntry, Searchable>();

/** Worked out once for each entry: with every letter typed, all of them are searched. */
function searchableOf(entry: HistoryEntry): Searchable {
  let searchable = searchables.get(entry);
  if (!searchable) {
    searchable = makeSearchable(entry);
    searchables.set(entry, searchable);
  }
  return searchable;
}

function makeSearchable(entry: HistoryEntry): Searchable {
  const { state } = entry;
  const isUnpaid = entry.status === "not-sent" || entry.status === "unsure";
  const tokens = tokensOf(entry);
  const amounts = entry.sources.flatMap((token) => amountForms(token.amount, token.decimals));
  // A payment that wasn't sent, or that nobody can confirm, has no result: people remember what they wanted to pay.
  if (isUnpaid && state.payment) amounts.push(...amountForms(state.payment.amount, entry.result.decimals));
  else if (entry.resultCertainty === "exact") amounts.push(...amountForms(entry.result.amount, entry.result.decimals));

  const hashes = [entry.transactionHash];
  for (const step of state.plan ?? []) {
    hashes.push(step.transactionHash, state.results?.[step.id]?.transactionHash);
    hashes.push(
      ...(step.attempt?.sent ?? []).map(({ hash }) => hash),
      ...(step.attempt?.earlier ?? []).map(({ hash }) => hash),
      ...(step.earlierTries ?? []).flatMap((one) => one.hashes),
    );
  }
  for (const attempt of state.payment?.earlierTries ?? []) hashes.push(...attempt.hashes);
  const addresses = [
    entry.recipient,
    ...entry.wallets,
    ...tokens.flatMap((token) => [token.token, token.walletAddress]),
  ];

  return {
    amounts,
    symbols: tokens.map((token) => token.symbol.toLowerCase()),
    nameWords: [
      ...tokens.map((token) => token.name ?? ""),
      ...[...tokens.map((token) => token.chainId), ...entry.chainIds].flatMap(chainWords),
      STATUS_LABELS[entry.status],
      entry.kind,
      entry.owner === "external" ? "external" : "",
    ].flatMap((name) => name.toLowerCase().split(/[^a-z0-9]+/)),
    identifiers: [entry.id, ...hashes, ...addresses, ...addresses.map(formatAddress)]
      .filter((text) => text !== undefined)
      .map((text) => text.toLowerCase()),
  };
}

/** Whether a word is long enough, and not a short number, to be looked for inside an address, a hash or an id. */
function mayBeIdentifier(word: string): boolean {
  if (word.startsWith("0x")) return true;
  const isNumber = /^[\d,.]+$/.test(word);
  return word.length >= 4 && !(isNumber && word.replace(/\D/g, "").length < 6);
}

function matchesWord(searchable: Searchable, word: string): boolean {
  const typed = splitNumber(word);
  if (
    typed &&
    searchable.amounts.some(({ whole, decimals }) => whole === typed.whole && decimals.startsWith(typed.decimals))
  )
    return true;
  if (searchable.symbols.some((symbol) => symbol.includes(word))) return true;
  if (searchable.nameWords.some((part) => part.startsWith(word))) return true;
  return mayBeIdentifier(word) && searchable.identifiers.some((text) => text.includes(word));
}

function matchesQuery(entry: HistoryEntry, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const searchable = searchableOf(entry);
  return words.every((word) => matchesWord(searchable, word));
}

/** A choice within one filter is an alternative; the filters together all have to hold. */
export function filterHistory(entries: HistoryEntry[], filters: HistoryFilters, now: number): HistoryEntry[] {
  const since = filters.days === null ? undefined : now - filters.days * DAY_MS;
  return entries.filter((entry) => {
    const tokens = tokensOf(entry);
    return (
      (filters.kinds.length === 0 || filters.kinds.includes(entry.kind)) &&
      (filters.statuses.length === 0 || filters.statuses.includes(entry.status)) &&
      (filters.symbols.length === 0 || tokens.some((token) => filters.symbols.includes(token.symbol))) &&
      (filters.chainIds.length === 0 ||
        [...entry.chainIds, entry.result.chainId].some((chainId) => filters.chainIds.includes(chainId))) &&
      (filters.wallets.length === 0 ||
        [...entry.wallets, entry.recipient].some((address) =>
          filters.wallets.some((wallet) => sameAddress(wallet, address)),
        )) &&
      (since === undefined || entry.finishedAt >= since) &&
      matchesQuery(entry, filters.query)
    );
  });
}

/** The periods that leave out some entry. */
export function usefulPeriods(entries: HistoryEntry[], now: number): number[] {
  return [7, 30, 365].filter((days) => entries.some(({ finishedAt }) => finishedAt < now - days * DAY_MS));
}

const newestFirst = (a: HistoryEntry, b: HistoryEntry) => b.finishedAt - a.finishedAt;

/**
 * Runs that are going on or need the person first; the others by month, newest first. Months are in the person's
 * local time zone; only tests name another one.
 */
export function groupHistory(
  entries: HistoryEntry[],
  timeZone?: string,
): {
  attention: HistoryEntry[];
  months: { label: string; entries: HistoryEntry[] }[];
} {
  const monthLabel = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone });
  const sorted = [...entries].sort(newestFirst);
  const isAttention = (entry: HistoryEntry) => entry.needsAttention || entry.status === "running";
  const months: { label: string; entries: HistoryEntry[] }[] = [];
  for (const entry of sorted.filter((e) => !isAttention(e))) {
    // The sort puts a month's runs together, so only the last group can be the right one.
    const label = monthLabel.format(entry.finishedAt);
    const last = months[months.length - 1];
    if (last?.label === label) last.entries.push(entry);
    else months.push({ label, entries: [entry] });
  }
  return { attention: sorted.filter(isAttention), months };
}

/** Wallets to filter by. A recipient of unknown owner is in neither group. */
export function walletOptions(entries: HistoryEntry[]): { own: string[]; external: string[] } {
  const own: string[] = [];
  const external: string[] = [];
  const has = (list: string[], address: string) => list.some((other) => sameAddress(other, address));
  for (const entry of entries) {
    for (const wallet of entry.wallets) if (!has(own, wallet)) own.push(wallet);
    if (entry.owner === "own" && !has(own, entry.recipient)) own.push(entry.recipient);
  }
  for (const entry of entries) {
    if (entry.owner === "external" && !has(own, entry.recipient) && !has(external, entry.recipient))
      external.push(entry.recipient);
  }
  return { own, external };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "12 consolidations, 3 payments", or "4 of 15 results" when a search or filter hides some. */
export function countLine(all: HistoryEntry[], shown: HistoryEntry[]): string {
  if (shown.length !== all.length) return `${shown.length} of ${all.length} results`;
  const consolidations = all.filter((entry) => entry.kind === "consolidation").length;
  const payments = all.length - consolidations;
  return [
    consolidations > 0 ? plural(consolidations, "consolidation", "consolidations") : "",
    payments > 0 ? plural(payments, "payment", "payments") : "",
  ]
    .filter(Boolean)
    .join(", ");
}
