import { AlertCircle, CheckCircle2 } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { ScrollArea } from "~/components/ui/scroll-area";
import { WarningBox } from "~/components/ui/warning-box";
import type { ConsolidationStatusType } from "./types";

interface ExecutionStatusAlertProps {
  status: ConsolidationStatusType;
  error?: { title: string; message: ReactNode };
  /** Under the message of a paused run: what to know and what to do. */
  children?: ReactNode;
  /** Right after the title. */
  info?: ReactNode;
  /** On the right, or below when there is no room. */
  actions?: ReactNode;
}

export function ExecutionStatusAlert({ status, error, children, info, actions }: ExecutionStatusAlertProps) {
  if (status === "completed") {
    return (
      <Alert>
        <CheckCircle2 className="h-4 w-4" />
        <AlertTitle>Success!</AlertTitle>
        <AlertDescription>All transactions completed successfully</AlertDescription>
      </Alert>
    );
  }

  if (status === "partial") {
    return (
      <Alert variant="destructive">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>Partially Completed</AlertTitle>
        <AlertDescription>Some transactions failed or were skipped</AlertDescription>
      </Alert>
    );
  }

  if (status === "paused") {
    // An empty one is on purpose: the title says it all.
    const message = error ? error.message : "You can retry it or skip and continue with remaining steps.";
    return (
      <WarningBox title={error?.title || "A transaction failed."} info={info} actions={actions}>
        {message && (
          <ScrollArea className="max-h-[min(300px,30dvh)] w-full">
            <p className="whitespace-pre-wrap wrap-break-word pr-3">{message}</p>
          </ScrollArea>
        )}
        {children}
      </WarningBox>
    );
  }

  return null;
}
