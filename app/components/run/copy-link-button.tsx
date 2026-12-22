import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";

/** Says so for a moment once the link is copied. */
export function CopyLinkButton({
  url,
  label,
  copiedLabel,
  variant,
  className,
}: {
  url: string;
  label: string;
  copiedLabel: string;
  variant?: "default" | "outline";
  className?: string;
}) {
  const [isCopied, setIsCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setIsCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [isCopied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setIsCopied(true);
    } catch (error) {
      console.warn("[run] can't copy the link", error);
    }
  };
  const Icon = isCopied ? Check : Copy;
  return (
    <Button variant={variant} onClick={() => void copy()} className={className}>
      <Icon aria-hidden className="size-4" />
      <span aria-live="polite">{isCopied ? copiedLabel : label}</span>
    </Button>
  );
}
