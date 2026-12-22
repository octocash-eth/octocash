import { Search, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useIsMobile } from "~/hooks/use-is-mobile";
import { cn } from "~/lib/utils";

interface HistorySearchProps {
  query: string;
  onChange: (query: string) => void;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

/** A search button. Its field opens to the left, behind the button, so nothing in the row moves. */
export function HistorySearch({ query, onChange, isOpen, onOpenChange }: HistorySearchProps) {
  const isMobile = useIsMobile();
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (isOpen) input.current?.focus();
  }, [isOpen]);

  return (
    <div className="relative size-9 max-md:size-10">
      {isOpen && (
        <>
          <Input
            ref={input}
            type="text"
            aria-label="Search history"
            placeholder={isMobile ? "Search history" : "Search token, chain, address or transaction"}
            value={query}
            onChange={(event) => onChange(event.target.value)}
            onBlur={() => query.trim() === "" && onOpenChange(false)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              onChange("");
              onOpenChange(false);
              button.current?.focus();
            }}
            // On mobile it covers the title. 16 px there, or iOS zooms in on focus.
            className="absolute top-0 right-0 h-full w-[26rem] rounded-full border-foreground bg-background pr-18 pl-4 text-ellipsis motion-safe:transition-[width] motion-safe:duration-200 max-md:w-[calc(100vw-8rem)] max-md:pr-20 max-md:text-base md:text-sm dark:border-outline dark:bg-card starting:w-10"
          />
          {query && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Clear search"
              // The focus stays in the field.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange("");
                input.current?.focus();
              }}
              className="absolute top-1/2 right-9 z-10 size-8 -translate-y-1/2 text-muted-foreground max-md:right-10 max-md:size-10"
            >
              <X />
            </Button>
          )}
        </>
      )}
      <Button
        ref={button}
        variant="outline"
        size="icon"
        aria-label="Search"
        aria-expanded={isOpen}
        // Otherwise the field loses the focus first, closes, and this click opens it again.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (!isOpen) onOpenChange(true);
          else if (query.trim() === "") onOpenChange(false);
          else input.current?.focus();
        }}
        className={cn(
          "absolute inset-0 z-10 size-full",
          isOpen && "border-transparent bg-transparent dark:border-transparent dark:bg-transparent",
        )}
      >
        <Search />
      </Button>
    </div>
  );
}
