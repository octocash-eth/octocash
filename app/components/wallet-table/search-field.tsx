import { Search, X } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

interface SearchFieldProps {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}

/** The search of a toolbar, with a button to clear it. */
export function SearchField({ label, placeholder, value, onChange }: SearchFieldProps) {
  return (
    // Next to the sidebar there is room for one row only from `xl`; below that the search gets its own.
    <div className="relative min-w-0 flex-1 md:basis-full xl:max-w-[400px] xl:basis-[280px]">
      <Search
        aria-hidden
        className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="text"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        // 16 px on mobile, or iOS zooms in on focus.
        className="h-11 rounded-full border-neutral-400 bg-background px-10 text-base md:h-10 md:text-sm dark:border-input"
      />
      {value && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Clear search"
          onClick={() => onChange("")}
          className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground max-md:right-0.5 max-md:size-10"
        >
          <X />
        </Button>
      )}
    </div>
  );
}
