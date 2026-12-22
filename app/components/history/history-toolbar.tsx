import {
  ArrowDownUp,
  Calendar,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CirclePause,
  Clock,
  Coins,
  Link,
  Loader2,
  type LucideIcon,
  Wallet,
} from "lucide-react";
import { useMemo } from "react";
import { AddressDisplayAvatar, AddressDisplayRoot, AddressDisplayText } from "~/components/address";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { Button } from "~/components/ui/button";
import { FilterDropdown, type FilterOption } from "~/components/wallet-table/filter-dropdown";
import { Chip, ChipGroup, FiltersPanel } from "~/components/wallet-table/filters-panel";
import { SearchField } from "~/components/wallet-table/search-field";
import { Toolbar } from "~/components/wallet-table/toolbar";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { type HistoryEntry, type HistoryStatus, STATUS_LABELS } from "~/lib/history-entry";
import { type HistoryFilters, NO_FILTERS, walletOptions } from "~/lib/history-filter";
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
  icon: LucideIcon;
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

const KIND_LABELS: Record<HistoryEntry["kind"], string> = { consolidation: "Consolidations", payment: "Payments" };

/**
 * The filters, with only the types, statuses, tokens, chains and wallets that occur. A selected one stays when its last
 * entry goes, or nothing would show why the list is empty.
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

  const all: HistoryFilter[] = [
    {
      key: "kinds",
      label: "Type",
      icon: ArrowDownUp,
      options: (Object.keys(KIND_LABELS) as HistoryEntry["kind"][])
        .filter((kind) => kinds.has(kind))
        .map((kind) => ({ value: kind, label: KIND_LABELS[kind] })),
    },
    {
      key: "statuses",
      label: "Status",
      icon: CircleCheck,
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
      icon: Coins,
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
      icon: Link,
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
      icon: Wallet,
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
      icon: Calendar,
      isSingle: true,
      options: [
        { value: "7", label: "Last 7 days" },
        { value: "30", label: "Last 30 days" },
        { value: "365", label: "Last 12 months" },
      ],
    },
  ];
  // The runs of a Safe all come from it.
  return isSafe ? all.filter(({ key }) => key !== "wallets") : all;
}

const selectedIn = (filters: HistoryFilters, key: FilterKey): string[] =>
  key === "days" ? (filters.days === null ? [] : [String(filters.days)]) : filters[key].map(String);

function withSelected(filters: HistoryFilters, key: FilterKey, values: string[]): HistoryFilters {
  if (key === "days")
    return { ...filters, days: values.length > 0 ? (Number(values[0]) as HistoryFilters["days"]) : null };
  return { ...filters, [key]: key === "chainIds" ? values.map(Number) : values };
}

/** Whether a search or filter can hide something. */
export const hasFilters = (filters: HistoryFilters): boolean => filters.query.trim() !== "" || activeCount(filters) > 0;

const activeCount = (filters: HistoryFilters): number =>
  (Object.keys(filters) as (keyof HistoryFilters)[]).reduce(
    (total, key) => (key === "query" ? total : total + selectedIn(filters, key).length),
    0,
  );

interface HistoryToolbarProps {
  entries: HistoryEntry[];
  filters: HistoryFilters;
  onChange: (filters: HistoryFilters) => void;
  /** How many entries are left. */
  shownCount: number;
  /** The runs of one Safe. */
  isSafe?: boolean;
}

/** Search and filters. On mobile the filters share one panel. */
export function HistoryToolbar({ entries, filters, onChange, shownCount, isSafe = false }: HistoryToolbarProps) {
  const isMobile = useIsMobile();
  const configs = useMemo(() => filtersFor(entries, filters, isSafe), [entries, filters, isSafe]);
  const isActive = hasFilters(filters);
  const clear = () => onChange(NO_FILTERS);
  const toggle = ({ key, isSingle }: HistoryFilter, value: string) => {
    const selected = selectedIn(filters, key);
    const without = selected.filter((other) => other !== value);
    const isSelected = without.length < selected.length;
    onChange(withSelected(filters, key, isSelected ? without : isSingle ? [value] : [...selected, value]));
  };

  return (
    <Toolbar>
      <SearchField
        label="Search history"
        placeholder={isMobile ? "Search history" : "Search token, chain, address or transaction"}
        value={filters.query}
        onChange={(query) => onChange({ ...filters, query })}
      />
      {isMobile ? (
        <FiltersPanel
          activeCount={activeCount(filters)}
          canClear={isActive}
          onClear={clear}
          showLabel={`Show ${shownCount} ${shownCount === 1 ? "result" : "results"}`}
        >
          {configs.map((config) => (
            <ChipGroup key={config.key} label={config.label}>
              {config.options.map(({ value, label, heading }) => (
                <ChipOption key={value} heading={heading}>
                  <Chip pressed={selectedIn(filters, config.key).includes(value)} onClick={() => toggle(config, value)}>
                    {label}
                  </Chip>
                </ChipOption>
              ))}
            </ChipGroup>
          ))}
        </FiltersPanel>
      ) : (
        <>
          {configs.map((config) => (
            <FilterDropdown
              key={config.key}
              icon={config.icon}
              label={config.label}
              options={config.options}
              isSingle={config.isSingle}
              selectedValues={selectedIn(filters, config.key)}
              onToggle={(value) => toggle(config, value)}
              onClear={() => onChange(withSelected(filters, config.key, []))}
              emptyMessage="Nothing to choose"
            />
          ))}
          {isActive && (
            <Button variant="ghost" size="sm" onClick={clear} className="text-xs text-pink-700 dark:text-pink-400">
              Clear all
            </Button>
          )}
        </>
      )}
    </Toolbar>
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
