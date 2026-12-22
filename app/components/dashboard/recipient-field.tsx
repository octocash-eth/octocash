import { X } from "lucide-react";
import * as React from "react";
import { type Address, isAddress } from "viem";
import { useEnsName } from "wagmi";
import { AddressAvatar } from "~/components/address";
import { AddressLink } from "~/components/address/address-link";
import { RECIPIENT_TEXT, type RecipientNote } from "~/hooks/use-payment-form";
import { cn, formatAddress } from "~/lib/utils";

interface RecipientFieldProps {
  /** As typed: an address or an ENS name. */
  value: string;
  onChange: (value: string) => void;
  /** The address that would be paid; null while unknown or not allowed. */
  address: Address | null;
  /** The ENS name that was typed. */
  name: string | null;
  /** Where they are paid. */
  chainId: number;
  isResolving: boolean;
  note: RecipientNote | null;
}

/**
 * Who is paid: a field for an address or ENS name, then a card with the address that will be paid, and a note on it.
 * The address is only shortened when it has an ENS name; the review does the same, as a link to the explorer.
 * What is typed counts once the field is left, or at once when it is a whole address.
 */
export function RecipientField({ value, onChange, address, name, chainId, isResolving, note }: RecipientFieldProps) {
  const id = React.useId();
  const noteId = `${id}-note`;
  const [draft, setDraft] = React.useState(value);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const shouldFocus = React.useRef(false);
  React.useEffect(() => setDraft(value), [value]);
  React.useEffect(() => {
    if (shouldFocus.current && !address) {
      shouldFocus.current = false;
      inputRef.current?.focus();
    }
  }, [address]);

  const commit = (text: string) => {
    if (text.trim() !== value.trim()) onChange(text.trim());
  };
  const clear = () => {
    shouldFocus.current = true;
    setDraft("");
    onChange("");
  };
  const isError = note?.kind === "error";
  const { data: ownName } = useEnsName({
    address: address ?? undefined,
    chainId: 1,
    query: { enabled: address !== null && name === null },
  });
  const ensName = address ? (name ?? ownName ?? null) : null;
  const noteText = ensName && note?.kind === "new" ? RECIPIENT_TEXT.newName : note?.text;

  return (
    <div>
      <label htmlFor={address ? undefined : id} className="mb-1.5 block text-sm font-medium">
        Recipient
      </label>
      {address ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-input bg-background py-2.5 pr-1 pl-3 dark:bg-field">
          <AddressAvatar addressOrEns={address} className="mt-0.5 size-7 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm leading-5 font-semibold">
              <AddressLink address={address} chainId={chainId} name={ensName ?? undefined} hasAvatar={false} />
              {note?.kind !== "own" && (
                <span className="rounded-md bg-muted px-1.5 py-px text-xs leading-4 font-semibold">External</span>
              )}
            </div>
            <div title={address} className="text-xs leading-4 break-all text-muted-foreground">
              {ensName ? formatAddress(address) : address}
            </div>
          </div>
          <button
            type="button"
            aria-label="Change address"
            onClick={clear}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring md:size-8"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <input
          ref={inputRef}
          id={id}
          type="text"
          aria-label="Recipient address"
          placeholder="Address or ENS name"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            // A pasted address counts at once; a name only once it is complete.
            if (isAddress(text.trim(), { strict: false })) commit(text);
          }}
          onBlur={() => commit(draft)}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit(draft);
          }}
          aria-invalid={isError || undefined}
          aria-describedby={noteId}
          className={cn(
            "h-11 w-full rounded-lg border border-input bg-background px-3 text-base shadow-xs outline-none md:h-10 md:text-sm dark:bg-field",
            "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
            isError && "border-destructive",
          )}
        />
      )}
      {/* Always there, so that a new note is announced. */}
      <p
        id={noteId}
        aria-live="polite"
        className={cn("mt-1.5 text-xs leading-4 empty:mt-0", isError ? "text-destructive" : "text-muted-foreground")}
      >
        {isResolving && name ? `Looking up ${name}…` : noteText}
      </p>
    </div>
  );
}
