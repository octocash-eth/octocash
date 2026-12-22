import type { ReactNode } from "react";
import { RunBar } from "~/components/run/run-bar";
import { SiteHeader } from "~/components/site";
import { cn } from "~/lib/utils";
import { SiteFooter } from "./site-footer";

interface SeaPageProps {
  children: ReactNode;
  /** The page belongs to a Safe although its address doesn't say so, like the page of its run. */
  isInSafe?: boolean;
  /** The page only invites to connect a wallet. */
  isWelcome?: boolean;
}

/** A page of the app: the header, and the sea behind everything. */
export function SeaPage({ children, isInSafe, isWelcome = false }: SeaPageProps) {
  return (
    <div
      // Grey text is directly on the sea in places, and needs to be darker there than on white.
      // `--run-bar` is the height of that bar while it is there, for what sticks to the top of the page.
      className="relative isolate flex min-h-svh flex-col has-[[data-slot=run-bar]]:[--run-bar:61px] md:has-[[data-slot=run-bar]]:[--run-bar:55px] not-dark:[--muted-foreground:var(--color-neutral-600)]"
      // app.css gives the header, and what is past the top of the page, the colour of the sea there.
      data-sea={isWelcome ? "welcome" : ""}
    >
      <Sea isWelcome={isWelcome} />
      <SiteHeader isInSafe={isInSafe} />
      <RunBar />
      {children}
      {/* Octo's chest stands on the floor of the welcome page, so that floor goes up behind it. */}
      <div className={isWelcome ? "relative -z-[5] -mt-20 saved-wallet:invisible md:-mt-[17vw]" : undefined}>
        <SiteFooter />
      </div>
    </div>
  );
}

/** `<main>` of a page on the sea. */
export function SeaMain({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <main className={cn("flex-1 px-4 pt-3 pb-12 md:pt-5", className)}>
      <div className="mx-auto w-full max-w-7xl">{children}</div>
    </main>
  );
}

const THEMES = [
  { name: "light", className: "dark:hidden" },
  { name: "dark", className: "hidden dark:block" },
];

/**
 * The waves of the homepage from halfway down, because the pages of the app are under water and not at the surface. The
 * colours are those of the surface: blue that gets lighter further down, and navy in dark mode.
 */
function Sea({ isWelcome }: { isWelcome: boolean }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 -z-10 overflow-hidden bg-linear-to-b not-dark:to-[#ddf6fe] not-dark:to-[700px] dark:from-[#351460] dark:via-[#38379c] dark:via-[360px] dark:to-[#385bab] dark:to-[820px]",
        isWelcome ? "not-dark:from-[#a0def9] not-dark:saved-wallet:from-[#c8edfd]" : "not-dark:from-[#c8edfd]",
      )}
    >
      <Moonlight />
      {THEMES.map(({ name, className }) => (
        <img
          key={name}
          src={`/decorations/background-ocean-${name}.svg`}
          alt=""
          width={1728}
          height={4895}
          loading="lazy"
          className={cn(
            "absolute top-0 left-1/2 h-auto w-full min-w-[1000px] max-w-none -translate-x-1/2 -translate-y-[38%] md:min-w-[1200px]",
            "opacity-50 mix-blend-multiply dark:mix-blend-normal",
            isWelcome ? "dark:opacity-70 dark:saved-wallet:opacity-30" : "dark:opacity-45",
            className,
          )}
        />
      ))}
    </div>
  );
}

/** The moon of the homepage is above the water: its light falls in, and breaks on the surface. */
function Moonlight() {
  return (
    <div className="absolute inset-x-0 top-0 z-10 hidden h-[760px] dark:block">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_46%_72%_at_50%_0%,rgba(222,206,255,0.26),rgba(158,140,255,0.14)_48%,transparent_76%)]" />
      <svg
        aria-hidden
        viewBox="0 0 1440 90"
        preserveAspectRatio="xMidYMin slice"
        className="absolute top-16 h-[90px] w-full max-md:hidden"
        fill="#e6dcff"
      >
        <rect x="560" y="8" width="330" height="4" rx="2" opacity=".34" />
        <rect x="620" y="24" width="250" height="4" rx="2" opacity=".26" />
        <rect x="1250" y="16" width="170" height="3" rx="1.5" opacity=".2" />
        <rect x="760" y="50" width="220" height="3" rx="1.5" opacity=".16" />
        <rect x="1340" y="52" width="140" height="3" rx="1.5" opacity=".14" />
        <rect x="650" y="72" width="130" height="3" rx="1.5" opacity=".12" />
      </svg>
    </div>
  );
}

/** The moon of the homepage's night, behind Octo. Where it is comes from `className`. */
export function Moon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 100 100"
      className={cn(
        "absolute hidden overflow-visible rounded-full shadow-[0_0_44px_14px_rgba(226,214,255,0.38)] dark:block",
        className,
      )}
    >
      <circle cx="50" cy="50" r="50" fill="#efeaf8" />
      <path d="M50 100A50 50 0 0 1 3 33c5 32 27 48 53 48 20 0 34-9 43-26A50 50 0 0 1 50 100Z" fill="#cfc6e4" />
      <g fill="#d8d0ea">
        <circle cx="30" cy="30" r="9" />
        <circle cx="66" cy="22" r="5" />
        <circle cx="16" cy="52" r="4" />
        <circle cx="78" cy="46" r="8" />
        <circle cx="48" cy="58" r="6" />
      </g>
    </svg>
  );
}

/** How the title of a page on the sea looks. */
export const seaTitle =
  "font-grotesque text-[30px] leading-[34px] font-semibold text-balance text-purple-500 md:text-[44px] md:leading-[50px] dark:text-pink-500";
