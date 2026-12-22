import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "./alert";

interface WarningBoxProps {
  title: ReactNode;
  /** Right after the title. */
  info?: ReactNode;
  children?: ReactNode;
  /** On the right, or below when there is no room. */
  actions?: ReactNode;
}

/** Something went wrong or needs attention: what, and what to do about it. */
export function WarningBox({ title, info, children, actions }: WarningBoxProps) {
  return (
    <Alert className="rounded-xl border-yellow-600 bg-yellow-50 px-5 py-4 text-violet-500 max-md:px-4 dark:border-yellow-700 dark:bg-yellow-500/10 dark:text-foreground">
      <div className="col-start-2 flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-1 basis-64 gap-3">
          <TriangleAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-yellow-900 dark:text-yellow-500" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <AlertTitle className="line-clamp-none text-base font-semibold wrap-break-word">
              {title}
              {info}
            </AlertTitle>
            {children && <AlertDescription className="text-inherit">{children}</AlertDescription>}
          </div>
        </div>
        {actions}
      </div>
    </Alert>
  );
}
