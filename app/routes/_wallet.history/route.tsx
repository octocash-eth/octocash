import { RunsHistory } from "~/components/history/runs-history";
import { SeaMain, SeaPage } from "~/components/site/sea-page";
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
    <SeaPage>
      <SeaMain>
        <RunsHistory scope={ACCOUNTS} headingLevel="h1" />
      </SeaMain>
    </SeaPage>
  );
}
