import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { WarningBox } from "~/components/ui/warning-box";
import { planErrorText } from "~/lib/errors";

const COUNTDOWN_SECONDS = 5;

interface PlanErrorProps {
  error: string;
  onRetry?: () => void;
  autoRetry?: boolean;
  attemptNumber?: number;
}

export function PlanError({ error, onRetry, autoRetry = false, attemptNumber }: PlanErrorProps) {
  const showCountdown = autoRetry && onRetry !== undefined;
  const [secondsLeft, setSecondsLeft] = useState(COUNTDOWN_SECONDS);

  // Reset the countdown whenever a new failure arrives. `attemptNumber` is a
  // monotonic counter from the planning hook; we key on it (not read it) so
  // consecutive failures restart the timer cleanly. Clicking the button also
  // routes through this path: refetch fails -> attemptNumber++ -> timer resets.
  useEffect(() => {
    setSecondsLeft(COUNTDOWN_SECONDS);
  }, [attemptNumber]);

  useEffect(() => {
    if (!showCountdown) return;
    if (secondsLeft <= 0) {
      onRetry?.();
      return;
    }
    const timer = setTimeout(() => setSecondsLeft((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [showCountdown, secondsLeft, onRetry]);

  const { title, message } = planErrorText(error);
  return (
    <WarningBox
      title={title}
      actions={
        onRetry !== undefined && (
          <div className="flex items-center gap-3 max-sm:w-full max-sm:flex-col max-sm:items-stretch max-sm:pr-[3px]">
            {showCountdown && <span className="text-sm tabular-nums">Retrying in {secondsLeft}s…</span>}
            <Button onClick={() => onRetry()} className="h-11 px-6 max-sm:h-12">
              {showCountdown ? "Retry now" : "Try again"}
            </Button>
          </div>
        )
      }
    >
      {message && <p className="wrap-break-word">{message}</p>}
    </WarningBox>
  );
}
