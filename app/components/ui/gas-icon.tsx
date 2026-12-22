import { cn } from "~/lib/utils";

/** A gas pump, solid so that it is still clear at the size of text. For the network fee. */
export function GasIcon({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" className={cn("size-4 shrink-0", className)}>
      {/* The hose */}
      <path
        d="M14 12.5h1.6a1.9 1.9 0 0 1 1.9 1.9v2.9a1.9 1.9 0 0 0 3.8 0V9.2L17.6 5"
        className="stroke-pink-700 dark:stroke-pink-300"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M18.3 7.4h3a1 1 0 0 1 1 1v3.4h-2a2 2 0 0 1-2-2Z" className="fill-pink-700 dark:fill-pink-300" />
      {/* The pump */}
      <path d="M5.5 2h7A2.5 2.5 0 0 1 15 4.5V20H3V4.5A2.5 2.5 0 0 1 5.5 2Z" className="fill-pink-500" />
      <rect x="1.8" y="19.4" width="14.4" height="2.8" rx="1.2" className="fill-pink-700 dark:fill-pink-300" />
      <rect x="5.4" y="4.8" width="7.2" height="5.2" rx="1.1" fill="#fff" />
    </svg>
  );
}
