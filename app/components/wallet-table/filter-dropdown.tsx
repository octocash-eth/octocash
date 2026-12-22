import type { LucideIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { ToolbarButton } from "./toolbar";

export interface FilterOption {
  /** Filter value written to the column filter when this option is checked. */
  value: string;
  label: ReactNode;
  /** Above this option, which is the first of a group. */
  heading?: string;
}

interface FilterDropdownProps {
  icon: LucideIcon;
  label: string;
  selectedValues: readonly string[];
  options: readonly FilterOption[];
  onToggle: (value: string) => void;
  onClear: () => void;
  emptyMessage: string;
  /** One option at a time: `onToggle` then replaces what was selected. */
  isSingle?: boolean;
}

/** How many filter values are active; nothing when there are none. */
export function FilterCount({ count, className }: { count: number; className?: string }) {
  if (count === 0) return null;
  return (
    <>
      {" "}
      <span className={cn("rounded-full bg-primary px-2 py-0.5 text-xs text-primary-foreground", className)}>
        {count}
      </span>
    </>
  );
}

export function FilterDropdown({
  icon,
  label,
  selectedValues,
  options,
  onToggle,
  onClear,
  emptyMessage,
  isSingle = false,
}: FilterDropdownProps) {
  const selectedCount = selectedValues.length;
  const items = options.map(({ value, label, heading }) => (
    <Fragment key={value}>
      {heading && <DropdownMenuLabel className="text-xs text-muted-foreground">{heading}</DropdownMenuLabel>}
      {isSingle ? (
        <DropdownMenuRadioItem value={value} onSelect={(event) => event.preventDefault()}>
          {label}
        </DropdownMenuRadioItem>
      ) : (
        <DropdownMenuCheckboxItem
          checked={selectedValues.includes(value)}
          onCheckedChange={() => onToggle(value)}
          onSelect={(event) => event.preventDefault()}
        >
          {label}
        </DropdownMenuCheckboxItem>
      )}
    </Fragment>
  ));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ToolbarButton icon={icon} label={label} count={selectedCount} />
      </DropdownMenuTrigger>
      {/* It opens while its button may still move. */}
      <DropdownMenuContent align="start" updatePositionStrategy="always" className="w-56">
        {options.length > 0 ? (
          isSingle ? (
            <DropdownMenuRadioGroup value={selectedValues[0] ?? ""} onValueChange={onToggle}>
              {items}
            </DropdownMenuRadioGroup>
          ) : (
            items
          )
        ) : (
          <div className="px-2 py-1.5 text-sm text-muted-foreground">{emptyMessage}</div>
        )}
        <Button
          disabled={selectedCount === 0}
          variant="ghost"
          size="sm"
          className="w-full mt-2 text-xs"
          onClick={() => onClear()}
        >
          Clear
        </Button>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
