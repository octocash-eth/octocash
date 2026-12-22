import type { ReactNode } from "react";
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
      className="relative isolate flex min-h-svh flex-col not-dark:[--muted-foreground:var(--color-neutral-600)]"
      // app.css gives the header, and what is past the top of the page, the colour of the sea there.
      data-sea={isWelcome ? "welcome" : ""}
    >
      <Sea isWelcome={isWelcome} />
      <SiteHeader isInSafe={isInSafe} />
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
        "pointer-events-none absolute inset-0 -z-10 overflow-hidden bg-linear-to-b to-[#ddf6fe] to-[700px] dark:bg-[#1b2352] dark:bg-none",
        isWelcome ? "from-[#a0def9] saved-wallet:from-[#c8edfd]" : "from-[#c8edfd]",
      )}
    >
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
            isWelcome ? "dark:opacity-70 dark:saved-wallet:opacity-30" : "dark:opacity-30",
            className,
          )}
        />
      ))}
    </div>
  );
}

/** How the title of a page on the sea looks. */
export const seaTitle =
  "font-grotesque text-[30px] leading-[34px] font-semibold text-balance text-purple-500 md:text-[44px] md:leading-[50px] dark:text-purple-200";
