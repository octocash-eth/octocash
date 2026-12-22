import type { ReactNode } from "react";
import { Navigate } from "react-router";
import { SeaPage } from "~/components/site/sea-page";
import { SAFES_ENABLED } from "~/data/features";
import { useIsHydrated } from "~/hooks/use-is-hydrated";

/** A page that is only there with Safes on. Otherwise its address leads to the dashboard. */
export function SafesOnly({ children }: { children: ReactNode }) {
  const isHydrated = useIsHydrated();
  if (SAFES_ENABLED) return children;
  // These pages are also rendered at build time, where nothing can navigate.
  return isHydrated ? <Navigate to="/dashboard" replace /> : <SeaPage>{null}</SeaPage>;
}
