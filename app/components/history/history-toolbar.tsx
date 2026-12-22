import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CirclePause,
  Clock,
  Loader2,
  type LucideIcon,
} from "lucide-react";
import { useMemo } from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { Button } from "~/components/ui/button";
import type { FilterOption } from "~/components/wallet-table/filter-dropdown";
import { ActiveFilter, Chip, ChipGroup, FiltersPanel, FiltersPopover } from "~/components/wallet-table/filters-panel";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { type HistoryEntry, type HistoryStatus, STATUS_LABELS } from "~/lib/history-entry";
import { type HistoryFilters, NO_FILTERS, usefulPeriods, walletOptions } from "~/lib/history-filter";
import { getChainName, getTokenIconUrl } from "~/lib/tokens";
import type { TokenAmount } from "~/lib/types";

const STATUS_ICONS: Record<HistoryStatus, { Icon: LucideIcon; className: string }> = {
  completed: { Icon: CircleCheck, className: "text-green-700 dark:text-green-500" },
  partial: { Icon: CircleAlert, className: "text-yellow-700 dark:text-yellow-500" },
  paused: { Icon: CirclePause, className: "text-orange-700 dark:text-orange-400" },
  "waiting-signatures": { Icon: Clock, className: "text-purple-700 dark:text-purple-300" },
  "ready-to-continue": { Icon: CircleCheck, className: "text-green-700 dark:text-green-400" },
  running: { Icon: Loader2, className: "text-blue-700 dark:text-blue-400" },
  "not-sent": { Icon: CircleMinus, className: "text-muted-foreground" },
  unsure: { Icon: CircleDashed, className: "text-yellow-700 dark:text-yellow-500" },
};

type FilterKey = Exclude<keyof HistoryFilters, "query">;

interface HistoryFilter {
  key: FilterKey;
  label: string;
  options: FilterOption[];
  isSingle?: boolean;
}

/** An icon and a text; a long token name is cut. */
function OptionLabel({ icon, children }: { icon: React.ReactNode; children: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {/* The text says it already. */}
      <span aria-hidden className="shrink-0">
        {icon}
      </span>
      <span title={children} className="truncate">
        {children}
      </span>
    </span>
  );
}

const walletOption = (address: string, heading?: string): FilterOption => ({
  value: address,
  heading,
  label: (
    <AddressDisplayRoot address={address} className="min-w-0">
      <AddressDisplayAvatar className="size-[18px]" />
      <AddressDisplayText />
    </AddressDisplayRoot>
  ),
});

const PERIODS: Record<number, string> = { 7: "Last 7 days", 30: "Last 30 days", 365: "Last 12 months" };

const KIND_LABELS: Record<HistoryEntry["kind"], string> = { consolidation: "Consolidations", payment: "Payments" };

/**
 * The filters, with only the types, statuses, tokens, chains and wallets that occur, and without a filter that has
 * nothing to choose between. A selected one stays when its last entry goes, or nothing would show why the list is empty.
 */
function filtersFor(entries: HistoryEntry[], filters: HistoryFilters, isSafe: boolean): HistoryFilter[] {
  const kinds = new Set<string>([...entries.map(({ kind }) => kind), ...filters.kinds]);
  const statuses = new Set([...entries.map(({ status }) => status), ...filters.statuses]);
  const tokens = new Map<string, TokenAmount | undefined>();
  const chainIds = new Set<number>();
  for (const entry of entries) {
    for (const token of [...entry.sources, entry.result]) {
      // The first token of a symbol gives the icon.
      if (!tokens.has(token.symbol)) tokens.set(token.symbol, token);
      chainIds.add(token.chainId);
    }
  }
  for (const symbol of filters.symbols) if (!tokens.has(symbol)) tokens.set(symbol, undefined);
  for (const chainId of filters.chainIds) chainIds.add(chainId);
  const { own, external } = walletOptions(entries);
  const known = new Set([...own, ...external].map((address) => address.toLowerCase()));
  const gone = filters.wallets.filter((address) => !known.has(address.toLowerCase()));

  const periods = usefulPeriods(entries, Date.now());

  const all: HistoryFilter[] = [
    {
      key: "kinds",
      label: "Type",
      options: (Object.keys(KIND_LABELS) as HistoryEntry["kind"][])
        .filter((kind) => kinds.has(kind))
        .map((kind) => ({ value: kind, label: KIND_LABELS[kind] })),
    },
    {
      key: "statuses",
      label: "Status",
      options: (Object.keys(STATUS_ICONS) as HistoryStatus[])
        .filter((status) => statuses.has(status))
        .map((status) => {
          const { Icon, className } = STATUS_ICONS[status];
          return {
            value: status,
            label: (
              <OptionLabel icon={<Icon className={`size-[18px] ${className}`} />}>{STATUS_LABELS[status]}</OptionLabel>
            ),
          };
        }),
    },
    {
      key: "symbols",
      label: "Tokens",
      options: [...tokens].map(([symbol, token]) => ({
        value: symbol,
        label: (
          <OptionLabel
            icon={
              <TokenIcon
                token={symbol}
                iconUrl={token && getTokenIconUrl(token.chainId, token.token)}
                size="thumb"
                className="size-[18px]"
              />
            }
          >
            {symbol}
          </OptionLabel>
        ),
      })),
    },
    {
      key: "chainIds",
      label: "Chains",
      options: [...chainIds].map((chainId) => {
        const name = getChainName(chainId);
        return {
          value: String(chainId),
          label: <OptionLabel icon={<ChainIcon chain={name} className="size-[18px]" />}>{name}</OptionLabel>,
        };
      }),
    },
    {
      key: "wallets",
      label: "Wallets",
      options: [
        // First, above the headings: nobody can tell anymore whose it was.
        ...gone.map((address) => walletOption(address)),
        ...own.map((address, index) => walletOption(address, index === 0 ? "Your wallets" : undefined)),
        ...external.map((address, index) => walletOption(address, index === 0 ? "External wallets" : undefined)),
      ],
    },
    {
      key: "days",
      label: "Date",
      isSingle: true,
      options: Object.entries(PERIODS)
        .filter(([days]) => periods.includes(Number(days)) || Number(days) === filters.days)
        .map(([value, label]) => ({ value, label })),
    },
  ];
  // The runs of a Safe all come from it.
  return all.filter(
    ({ key, options }) =>
      !(isSafe && key === "wallets") &&
      // One period already chooses between some and all of them.
      (options.length > (key === "days" ? 0 : 1) || selectedIn(filters, key).length > 0),
  );
}

const selectedIn = (filters: HistoryFilters, key: FilterKey): string[] =>
  key === "days" ? (filters.days === null ? [] : [String(filters.days)]) : filters[key].map(String);

function withSelected(filters: HistoryFilters, key: FilterKey, values: string[]): HistoryFilters {
  if (key === "days")
    return { ...filters, days: values.length > 0 ? (Number(values[0]) as HistoryFilters["days"]) : null };
  return { ...filters, [key]: key === "chainIds" ? values.map(Number) : values };
}

/** Whether a search or filter can hide something. */
export const hasFilters = (filters: HistoryFilters): boolean =>
  filters.query.trim() !== "" ||
  (Object.keys(filters) as (keyof HistoryFilters)[]).some(
    (key) => key !== "query" && selectedIn(filters, key).length > 0,
  );

interface ToolsProps {
  entries: HistoryEntry[];
  filters: HistoryFilters;
  onChange: (filters: HistoryFilters) => void;
  /** The runs of one Safe. */
  isSafe: boolean;
}

function toggled(filters: HistoryFilters, { key, isSingle }: HistoryFilter, value: string): HistoryFilters {
  const selected = selectedIn(filters, key);
  const without = selected.filter((other) => other !== value);
  const isSelected = without.length < selected.length;
  return withSelected(filters, key, isSelected ? without : isSingle ? [value] : [...selected, value]);
}

const activeIn = (configs: HistoryFilter[], filters: HistoryFilters) =>
  configs.flatMap((config) => {
    const selected = selectedIn(filters, config.key);
    return config.options.filter(({ value }) => selected.includes(value)).map((option) => ({ config, option }));
  });

/** One button with all filters. */
export function HistoryFiltersButton({
  entries,
  filters,
  onChange,
  isSafe,
  shownCount,
}: ToolsProps & { shownCount: number }) {
  const isMobile = useIsMobile();
  const configs = useMemo(() => filtersFor(entries, filters, isSafe), [entries, filters, isSafe]);
  if (configs.length === 0) return null;
  const activeCount = activeIn(configs, filters).length;
  const groups = configs.map((config) => (
    <ChipGroup key={config.key} label={config.label}>
      {config.options.map(({ value, label, heading }) => (
        <ChipOption key={value} heading={heading}>
          <Chip
            pressed={selectedIn(filters, config.key).includes(value)}
            onClick={() => onChange(toggled(filters, config, value))}
          >
            {label}
          </Chip>
        </ChipOption>
      ))}
    </ChipGroup>
  ));
  if (!isMobile) return <FiltersPopover activeCount={activeCount}>{groups}</FiltersPopover>;
  return (
    <FiltersPanel
      isIcon
      activeCount={activeCount}
      canClear={hasFilters(filters)}
      onClear={() => onChange(NO_FILTERS)}
      showLabel={`Show ${shownCount} ${shownCount === 1 ? "result" : "results"}`}
    >
      {groups}
    </FiltersPanel>
  );
}

/** The filters that are on, each with a way to take it off. Nothing when there are none. */
export function ActiveFilters({
  entries,
  filters,
  onChange,
  isSafe,
  onRemoved,
}: ToolsProps & {
  /** The button that had the focus went away with what it removed. */
  onRemoved: () => void;
}) {
  const configs = useMemo(() => filtersFor(entries, filters, isSafe), [entries, filters, isSafe]);
  const active = activeIn(configs, filters);
  if (active.length === 0) return null;
  return (
    <div className="mb-5 flex flex-wrap items-center gap-2 max-md:mb-4">
      {active.map(({ config, option }) => (
        <ActiveFilter
          key={`${config.key}:${option.value}`}
          onRemove={() => {
            onChange(toggled(filters, config, option.value));
            onRemoved();
          }}
        >
          {option.label}
        </ActiveFilter>
      ))}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          onChange({ ...NO_FILTERS, query: filters.query });
          onRemoved();
        }}
        className="px-1 text-pink-700 max-md:h-10 dark:text-pink-400"
      >
        Clear all
      </Button>
    </div>
  );
}

function ChipOption({ heading, children }: { heading?: string; children: React.ReactNode }) {
  return (
    <>
      {heading && <span className="basis-full text-xs font-semibold text-muted-foreground">{heading}</span>}
      {children}
    </>
  );
}
