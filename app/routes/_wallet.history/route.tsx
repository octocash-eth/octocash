import { RunsHistory } from "~/components/history/runs-history";
import { SiteHeader } from "~/components/site";
import { ACCOUNTS } from "~/lib/run-scope";
import { generateMeta } from "~/utils/meta";

export function meta() {
  return generateMeta({
    title: "History",
    description: "View your consolidation transaction history",
    url: "/history",
    noIndex: true,
  });
}

export default function History() {
  return (
    <div className="flex min-h-svh flex-col bg-linear-to-br from-background to-accent/10">
      <SiteHeader />
      <main className="flex-1 p-4 pb-20">
        <div className="mx-auto w-full max-w-7xl">
          <RunsHistory scope={ACCOUNTS} headingLevel="h1" />
        </div>
      </main>
    </div>
  );
}
