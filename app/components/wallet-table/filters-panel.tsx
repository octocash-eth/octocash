import { Filter, X } from "lucide-react";
import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { FilterCount } from "./filter-dropdown";

interface FiltersPanelProps {
  activeCount: number;
  canClear: boolean;
  onClear: () => void;
  /** On the button that closes the panel: "Show 3 tokens". */
  showLabel: string;
  /** Only the icon on the button. */
  isIcon?: boolean;
  children: ReactNode;
}

/** On mobile: one button with the number of active filters, and a panel that holds them all. */
export function FiltersPanel({ activeCount, canClear, onClear, showLabel, isIcon, children }: FiltersPanelProps) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        {isIcon ? (
          <FiltersIconButton activeCount={activeCount} />
        ) : (
          <Button variant="outline" size="lg" className="h-11">
            <Filter />
            Filters
            <FilterCount count={activeCount} />
          </Button>
        )}
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        // A bottom sheet, above the support button (z-100) that would cover "Show N tokens".
        className="top-auto bottom-0 left-0 z-[110] flex max-h-[92dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-2xl rounded-b-none border-0 border-t p-0 shadow-none sm:max-h-[92dvh] sm:max-w-none dark:shadow-none"
      >
        <div className="flex items-center justify-between py-2 pr-3 pl-5">
          <DialogTitle className="text-xl">Filters</DialogTitle>
          <DialogClose asChild>
            <Button variant="ghost" size="icon" aria-label="Close" className="size-11">
              <X />
            </Button>
          </DialogClose>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pt-1 pb-4">{children}</div>
        <div className="flex gap-3 border-t border-border px-5 pt-3 pb-5">
          <Button variant="outline" className="h-11 flex-1" disabled={!canClear} onClick={onClear}>
            Clear all
          </Button>
          <DialogClose asChild>
            <Button className="h-11 flex-2">{showLabel}</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Round, with the number of active filters on its edge. */
function FiltersIconButton({ activeCount, ...props }: { activeCount: number } & ComponentProps<typeof Button>) {
  return (
    <Button
      variant="outline"
      size="icon"
      aria-label={activeCount > 0 ? `Filters, ${activeCount} on` : "Filters"}
      {...props}
      className="relative max-md:size-10"
    >
      <Filter />
      {activeCount > 0 && (
        <span className="absolute -top-1.5 -right-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary px-1 text-[11px] font-semibold text-primary-foreground">
          {activeCount}
        </span>
      )}
    </Button>
  );
}

/** On desktop: a button with the filters below it. What is chosen applies at once. */
export function FiltersPopover({ activeCount, children }: Pick<FiltersPanelProps, "activeCount" | "children">) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <FiltersIconButton activeCount={activeCount} />
      </PopoverTrigger>
      <PopoverContent
        aria-label="Filters"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        // Above the support button (z-100).
        className="z-[110] flex max-h-(--radix-popover-content-available-height) w-[30rem] max-w-[calc(100vw-1.5rem)] flex-col gap-4 overflow-y-auto rounded-xl p-5"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function ChipGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a <fieldset> can't lay out its legend and chips like this
    <div role="group" aria-labelledby={id}>
      <h3 id={id} className="mb-2.5 text-sm font-semibold">
        {label}
      </h3>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}

export function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex min-h-11 max-w-full cursor-pointer items-center rounded-full border px-3.5 text-sm md:min-h-8 md:px-3 md:text-[13px] font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        pressed
          ? "border-foreground bg-foreground text-background [&_svg]:text-background!"
          : "border-input hover:bg-accent",
      )}
    >
      {children}
    </button>
  );
}

/** A filter that is on, outside the panel. It takes itself away. */
export function ActiveFilter({ onRemove, children }: { onRemove: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onRemove}
      className="inline-flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card pr-2 pl-3 text-[13px] font-medium text-card-foreground outline-none hover:border-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 max-md:min-h-10"
    >
      <span className="sr-only">Remove filter: </span>
      {children}
      <X aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
}
