import { type Address, formatUnits, getAddress, zeroAddress } from "viem";
import { chains } from "~/data/supported-chains";
import { type AccountsMap, accountFor, deployedOn, SMART_EXEC_BASE_GAS } from "./accounts";
import { fetchDeloraPrices } from "./api/delora";
import { getNativeBalance } from "./gas";
import { convertNative, getDeloraRefuelQuote } from "./gas-delora";
import { estimateFundingGas, fetchMaxFeePerGas, GAS_BUDGETS, type GasContext } from "./gas-estimation";
import { type GasRefuelQuote, getGasRefuelQuote } from "./gas-refuel";
import { depositRange, type GasZipChain, getGasZipChains } from "./gas-zip";
import type { StepGasEstimate, TransactionStep } from "./types";
import { formatAddress } from "./utils";

type Gap = { chainId: number; walletAddress: Address; deficitWei: bigint };
interface GasFundingInput {
  gaps: Map<string, Gap>;
  connectedWallets: readonly Address[];
  accounts?: AccountsMap;
  gasCtx: GasContext;
  units: Map<string, bigint>;
  gasOnly: Map<string, bigint>;
  requirements: Map<string, bigint>;
  firm: Map<string, bigint>;
}
type Source = { chainId: number; address: Address; key: string; available: bigint; overhead: bigint };
type Offer = {
  source: Source;
  cost: bigint;
  gas: StepGasEstimate;
  quote?: GasRefuelQuote;
  providerUsd: number;
  totalUsd: number;
};
const compareWei = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const chainFor = (id: number) => chains[id as keyof typeof chains];
const usd = (wei: bigint, chain: { price: number }) => (Number(wei) / 1e18) * chain.price;

async function sourcesOn(chainId: number, input: GasFundingInput) {
  const addresses = [...new Set(input.connectedWallets.map((a) => getAddress(a)))];
  const candidates = await Promise.all(
    addresses.map(async (address) => {
      const account = accountFor(input.accounts, address);
      const key = `${chainId}:${address}`;
      if (account.kind === "safe" || !deployedOn(account, chainId) || input.gaps.has(key)) return;
      const balance = await getNativeBalance(chainFor(chainId), address).catch(() => 0n);
      const available = balance - (input.firm.get(key) ?? 0n);
      if (available > 0n)
        return { chainId, address, key, available, overhead: account.kind === "smart" ? SMART_EXEC_BASE_GAS : 0n };
    }),
  );
  return candidates.filter((s): s is Source => !!s).sort((a, b) => compareWei(b.available, a.available));
}
async function fundingGas(source: Source, call: GasRefuelQuote["tx"], fee: bigint) {
  const gas = await estimateFundingGas(source.chainId, source.address, call, fee);
  return {
    ...gas,
    gasUnits: gas.gasUnits + source.overhead,
    gasCostWei: gas.gasCostWei + source.overhead * gas.maxFeePerGas,
  };
}

/** A fifth more than what is missing, so that a small rise of the fees doesn't stop it again. Two digits, rounded up. */
function amountToAdd(deficitWei: bigint, decimals: number) {
  const wei = (deficitWei * 12n + 9n) / 10n;
  const unit = 10n ** BigInt(Math.max(0, String(wei).length - 2));
  return formatUnits(((wei + unit - 1n) / unit) * unit, decimals);
}

/** `isRefused`: Gas.zip turned down, or didn't answer, a wallet that could pay, and Delora didn't help. */
function cannotFund(gap: Gap, isRefused: boolean) {
  const { name, nativeCurrency } = chainFor(gap.chainId);
  const reason = isRefused
    ? `We can't get ${nativeCurrency.symbol} for gas to ${name} right now.`
    : `Not enough gas on ${name}.`;
  const amount = amountToAdd(gap.deficitWei, nativeCurrency.decimals);
  return new Error(
    `PlanningError: ${reason} Add about ${amount} ${nativeCurrency.symbol} to ${formatAddress(gap.walletAddress)} there and try again.`,
  );
}

export async function planGasFunding(input: GasFundingInput): Promise<TransactionStep[]> {
  const steps: TransactionStep[] = [];
  const pools = new Map<number, Source[]>();
  const fees = new Map<number, Promise<bigint>>();
  const feeFor = (id: number) => {
    let fee = fees.get(id);
    if (!fee) {
      fee = input.gasCtx.maxFeePerGas[id] ? Promise.resolve(input.gasCtx.maxFeePerGas[id]) : fetchMaxFeePerGas(id);
      fees.set(id, fee);
    }
    return fee;
  };
  function allocate(key: string, gap: Gap, { source, cost, gas, quote, providerUsd }: Offer) {
    source.available -= cost + gas.gasCostWei;
    const id = `step-gas-topup-${steps.length + 1}`;
    const currency = chainFor(source.chainId).nativeCurrency;
    const token = {
      chainId: source.chainId,
      walletAddress: source.address,
      token: zeroAddress,
      symbol: currency.symbol,
      decimals: currency.decimals,
      amount: cost,
    };
    const outputToken = { ...token, provenance: id };
    const gasTopUpDestinations = [
      { chainId: gap.chainId, address: gap.walletAddress, amountWei: String(gap.deficitWei) },
    ];
    const required = input.requirements.get(key) ?? 0n;
    steps.push({
      id,
      type: "gas-topup",
      status: "pending",
      chainId: source.chainId,
      inputTokens: [token],
      outputToken,
      gasTopUpDestinations,
      estimatedGas: gas,
      gasFunding: {
        maxDepositWei: String(cost),
        expectedWei: String(quote?.expectedWei ?? cost),
        minimumApplied: quote?.minimumApplied ?? false,
        estimatedProviderCostUsd: providerUsd,
        requiredBalanceWei: String(required),
        destinationGasUnits: String(input.units.get(key) ?? 0n),
        destinationNativeWei: String(required - (input.gasOnly.get(key) ?? 0n)),
        sourceGasUnits: String(input.units.get(source.key) ?? 0n),
        sourceNativeWei: String((input.firm.get(source.key) ?? 0n) - (input.gasOnly.get(source.key) ?? 0n)),
      },
    });
    if (quote) {
      const waitId = `${id}-wait`;
      steps.push({
        id: waitId,
        type: "gas-topup-wait",
        status: "pending",
        chainId: source.chainId,
        inputTokens: [outputToken],
        outputToken: { ...token, provenance: waitId },
        gasTopUpDestinations,
      });
    }
  }
  const pending = new Map(input.gaps);
  const load = async (ids: number[]) =>
    Promise.all(ids.filter((id) => !pools.has(id)).map(async (id) => pools.set(id, await sourcesOn(id, input))));
  await load([...new Set([...pending.values()].map((g) => g.chainId))]);
  for (const [key, gap] of pending) {
    for (const source of pools.get(gap.chainId) ?? []) {
      if (source.available <= gap.deficitWei) continue;
      const gas = await fundingGas(
        source,
        { to: gap.walletAddress, data: "0x", value: gap.deficitWei },
        await feeFor(source.chainId),
      );
      if (source.available < gap.deficitWei + gas.gasCostWei) continue;
      allocate(key, gap, { source, cost: gap.deficitWei, gas, providerUsd: 0, totalUsd: 0 });
      pending.delete(key);
      break;
    }
  }
  if (!pending.size) return steps;
  // Once per plan, and only when Gas.zip can't deliver.
  let deloraPrices: ReturnType<typeof fetchDeloraPrices> | undefined;
  /** The first of the three cheapest chains to send from that Delora can deliver from. */
  async function deloraOffer(gap: Gap): Promise<Offer | undefined> {
    const ids = Object.keys(chains).map(Number);
    deloraPrices ??= fetchDeloraPrices(ids.map((chainId) => ({ chainId, token: zeroAddress })));
    const [prices] = await Promise.all([deloraPrices, load(ids)]);
    const dest = { price: prices.get(`${gap.chainId}:${zeroAddress}`) ?? 0 };
    const candidates = await Promise.all(
      [...pools].map(async ([id, pool]) => {
        const origin = { price: prices.get(`${id}:${zeroAddress}`) ?? 0 };
        if (id === gap.chainId || !pool.length || !origin.price || !dest.price) return;
        const fee = await feeFor(id).catch(() => undefined);
        if (fee === undefined) return;
        const least = convertNative(gap.deficitWei, dest.price, origin.price);
        const capacityOf = (s: Source) => s.available - fee * (GAS_BUDGETS["gas-topup-leg"] + s.overhead);
        const source = pool.find((s) => capacityOf(s) >= least);
        return source && { origin, source, fee, capacity: capacityOf(source), gasUsd: usd(fee, origin) };
      }),
    );
    const ranked = candidates
      .filter((c) => c !== undefined)
      .sort((a, b) => a.gasUsd - b.gasUsd)
      .slice(0, 3);
    for (const { origin, source, fee, capacity } of ranked) {
      try {
        const quote = await getDeloraRefuelQuote(
          source.chainId,
          gap.chainId,
          gap.deficitWei,
          source.address,
          gap.walletAddress,
          capacity,
        );
        const cost = quote.depositWei;
        const gas = await fundingGas(source, quote.tx, fee);
        if (cost + gas.gasCostWei > source.available) continue;
        return {
          source,
          quote,
          cost,
          gas,
          totalUsd: usd(cost + gas.gasCostWei, origin),
          providerUsd: Math.max(0, usd(cost, origin) - usd(quote.expectedWei, dest)),
        };
      } catch (error) {
        console.warn("[gas] no quote from Delora", source.chainId, gap.chainId, error);
      }
    }
  }
  const metadata = await getGasZipChains().catch(() => new Map<number, GasZipChain>());
  await load([...metadata.keys()].filter((id) => !!chainFor(id)));
  for (const [key, gap] of pending) {
    const dest = metadata.get(gap.chainId);
    if (!dest) {
      const offer = await deloraOffer(gap);
      if (!offer) throw cannotFund(gap, true);
      allocate(key, gap, offer);
      continue;
    }
    let isRefused = false;
    const candidates = await Promise.all(
      [...pools].map(async ([id, pool]) => {
        const origin = metadata.get(id);
        if (id === gap.chainId || !origin || !pool.length) return;
        try {
          const { initial } = depositRange(origin, dest, gap.deficitWei);
          const fee = await feeFor(id);
          // Reserve at least the intrinsic transaction cost before spending a quote slot.
          // Prefer the cheaper wallet on a chain when both can cover the deposit.
          const sameCurrency = chainFor(id).nativeCurrency.symbol === chainFor(gap.chainId).nativeCurrency.symbol;
          const viable = pool
            .map((source) => {
              const gas = fee * (21000n + source.overhead);
              return { source, gas, capacity: source.available - gas };
            })
            .filter(
              ({ capacity }) =>
                capacity > 0n && capacity >= origin.minInboundNative && (!sameCurrency || capacity >= gap.deficitWei),
            )
            .sort(
              (a, b) =>
                Number(a.capacity < initial) - Number(b.capacity < initial) ||
                compareWei(a.gas, b.gas) ||
                compareWei(b.capacity, a.capacity),
            );
          if (!viable.length) return;
          const { source, gas, capacity } = viable[0];
          // Exchange rates are estimates. Try a marginal cross-currency source
          // only if fewer than three candidates can cover the converted amount.
          return { origin, source, fee, capacity, marginal: capacity < initial, estimate: usd(initial + gas, origin) };
        } catch {
          return;
        }
      }),
    );
    const ranked = candidates
      .filter((c) => c !== undefined)
      .sort((a, b) => Number(a.marginal) - Number(b.marginal) || a.estimate - b.estimate)
      .slice(0, 3);
    const offers = await Promise.all(
      ranked.map(async ({ origin, source, fee, capacity }): Promise<Offer | undefined> => {
        try {
          const quote = await getGasRefuelQuote(
            source.chainId,
            gap.chainId,
            gap.deficitWei,
            source.address,
            gap.walletAddress,
            { chains: metadata, maxDepositWei: capacity },
          ).catch((error: Error) => {
            // At the cap, it is the wallet that has too little.
            if (!error.message.includes("deposit cap")) isRefused = true;
            console.warn("[gas] no quote", source.chainId, gap.chainId, error.message);
            throw error;
          });
          const gas = await fundingGas(source, quote.tx, fee);
          const cost = quote.depositWei;
          if (cost + gas.gasCostWei > source.available) return;
          return {
            source,
            quote,
            cost,
            gas,
            totalUsd: usd(cost + gas.gasCostWei, origin),
            providerUsd: Math.max(0, usd(cost, origin) - usd(quote.expectedWei, dest)),
          };
        } catch {
          return;
        }
      }),
    );
    const best =
      offers.filter((o) => o !== undefined).sort((a, b) => a.totalUsd - b.totalUsd)[0] ?? (await deloraOffer(gap));
    if (!best) throw cannotFund(gap, isRefused);
    allocate(key, gap, best);
  }
  return steps;
}
