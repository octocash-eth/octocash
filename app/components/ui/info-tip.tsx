import { Info } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

/** An (i) with an explanation that not everybody needs. A popover, since a tooltip doesn't open on touch screens. */
export function InfoTip({ about, className, children }: { about: string; className?: string; children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  // While the mouse is over it, a click doesn't close what the mouse opened, and focus stays where it was.
  const isHovered = useRef(false);
  const hover = (isOver: boolean) => (event: React.PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    isHovered.current = isOver;
    setIsOpen(isOver);
  };
  const keepFocus = (event: Event) => {
    if (isHovered.current) event.preventDefault();
  };
  return (
    <Popover open={isOpen} onOpenChange={(open) => setIsOpen(open || isHovered.current)}>
      <PopoverTrigger
        aria-label={`About ${about}`}
        onPointerEnter={hover(true)}
        onPointerLeave={hover(false)}
        // A finger needs more room than the icon has.
        className={cn(
          "relative inline-flex shrink-0 cursor-pointer rounded-full text-muted-foreground outline-none after:absolute after:-inset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <Info aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent
        aria-label={`About ${about}`}
        side="top"
        collisionPadding={12}
        onOpenAutoFocus={keepFocus}
        className="w-64 px-3 py-2 text-[13px] leading-[18px]"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
