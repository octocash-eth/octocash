import { Link } from "react-router";
import { Button } from "~/components/ui/button";

/** Only the last plan of a tab can be made again after a reload, so an older link ends here. */
export function RunMissing() {
  return (
    <div className="max-w-prose space-y-5">
      <p className="text-muted-foreground">
        A plan that wasn't started is only kept until you make another one or close the tab. Nothing was sent for it.
        Runs that were started are in{" "}
        <Link to="/history" className="text-pink-700 underline underline-offset-4 dark:text-pink-400">
          History
        </Link>
        .
      </p>
      <Button asChild className="h-11 px-6">
        <Link to="/dashboard">Go to dashboard</Link>
      </Button>
    </div>
  );
}
