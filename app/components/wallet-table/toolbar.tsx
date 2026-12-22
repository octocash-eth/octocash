import type { LucideIcon } from "lucide-react";
import { ChevronDown } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { FilterCount } from "./filter-dropdown";

/** A search and its filters in one row. The search has all the room that the filters leave. */
export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div data-slot="toolbar" className="flex items-center gap-2">
      {children}
    </div>
  );
}

interface ToolbarButtonProps extends Omit<ComponentProps<typeof Button>, "children"> {
  icon: LucideIcon;
  label: string;
  /** How many values are selected. It stays beside the icon. */
  count?: number;
}

/**
 * Opens a menu of the toolbar. It is an icon that shows its name on hover and while the menu is open. Not on focus, which
 * comes back to it when the menu closes.
 */
export function ToolbarButton({ icon: Icon, label, count = 0, className, ...props }: ToolbarButtonProps) {
  return (
    <Button
      variant="outline"
      size="lg"
      className={cn(
        "gap-0 has-[>svg]:px-3 [--label:0fr] hover:[--label:1fr] data-[state=open]:[--label:1fr]",
        className,
      )}
      {...props}
    >
      <Icon />
      <span className="grid grid-cols-[var(--label)] motion-safe:transition-[grid-template-columns] motion-safe:duration-200">
        <span className="min-w-0 overflow-hidden">
          <span className="flex items-center gap-2 pl-2">
            {label}
            {count === 0 && <ChevronDown />}
          </span>
        </span>
      </span>
      <FilterCount count={count} className="ml-2" />
    </Button>
  );
}
