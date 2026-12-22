import {
  Check,
  Circle,
  CirclePause,
  Clock,
  ExternalLink,
  Forward,
  Loader2,
  PencilLine,
  TriangleAlert,
  X,
} from "lucide-react";
import { type ComponentType, Fragment, type ReactNode, useEffect, useState } from "react";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { InfoTip } from "~/components/ui/info-tip";
import { useFormatFiat } from "~/context/currency-provider";
import { safeAppQueueUrl } from "~/data/safe-contracts";
import { supportedChains } from "~/data/supported-chains";
import type { LiveProgress, StepLiveProgress } from "~/hooks/use-consolidation-execution";
import { lookLabel, lookLine } from "~/lib/look-words";
import { formatExactAmount } from "~/lib/payment";
import { runOutcome, type StepOutcome } from "~/lib/run-outcome";
import { type StepTense, type StepWord, stepFeeUsd, stepWords } from "~/lib/run-totals";
import { sharesSignature } from "~/lib/safe-rounds";
import { isOver, type SafeWait, waitLabel } from "~/lib/safe-wait";
import { formatAdaptiveAmount, formatTokenAmount, getChainName, getTokenIconUrl } from "~/lib/tokens";
import type { ConsolidationState, StepStatus, TokenAmount, TransactionStep } from "~/lib/types";
import { cn, formatAddress } from "~/lib/utils";
import { feeText } from "./run-summary";

const STATUS: Record<
  Exclude<StepStatus, "pending">,
  { label: string; Icon: ComponentType<{ className?: string }>; className: string }
> = {
  executing: { label: "Busy", Icon: Loader2, className: "animate-spin text-pink-700 dark:text-pink-400" },
  success: { label: "Done", Icon: Check, className: "text-green-700 dark:text-green-500" },
  failed: { label: "Stopped here", Icon: X, className: "text-red-700 dark:text-red-400" },
  skipped: { label: "Skipped", Icon: Forward, className: "text-muted-foreground" },
};

/** A step that was going on when the run stopped: nobody is busy with it now. */
const INTERRUPTED = { label: "Interrupted", Icon: CirclePause, className: "text-yellow-900 dark:text-yellow-500" };

/** Not a cross: that would say that it failed. */
const UNSURE = {
  label: "May have been sent",
  Icon: TriangleAlert,
  className: "text-yellow-900 dark:text-yellow-500",
};

/** A step whose request waits in a Safe. Null when nobody can tell what happened to it. */
function heldStatus(wait: SafeWait) {
  if (wait.kind === "unsure") return null;
  const label = waitLabel(wait);
  if (isOver(wait)) return { ...STATUS.failed, label };
  const isReady = wait.kind === "executed" || (wait.kind === "ready" && !wait.isRefused);
  return isReady
    ? { label, Icon: Clock, className: "text-green-700 dark:text-green-500" }
    : { label, Icon: Clock, className: "text-pink-700 dark:text-pink-400" };
}

const linkClass =
  "inline-flex items-center gap-1 whitespace-nowrap text-pink-700 hover:underline focus-visible:underline dark:text-pink-400";

interface RunStepsProps {
  state: ConsolidationState;
  liveProgress?: LiveProgress;
  /** Nothing is running now, also when a step is stored as executing. */
  isStopped?: boolean;
  /** Where the request of the step that stopped stands in its Safe. */
  wait?: SafeWait | null;
  /** A part of a card: a deeper heading, and on a phone "View tx" goes below its text. */
  isInCard?: boolean;
}

/** The steps of a plan: numbered before the start, and with their status after it. */
export function RunSteps({ state, liveProgress, isStopped = false, wait = null, isInCard = false }: RunStepsProps) {
  const Heading = isInCard ? "h3" : "h2";
  const { steps } = runOutcome(state);
  const hasStarted = state.status !== "ready" || state.plan.some((step) => step.status !== "pending");
  return (
    <section
      aria-label="Steps"
      className={cn(
        "min-w-0",
        !isInCard && "overflow-hidden rounded-xl border border-border bg-card pt-4 pb-1 text-card-foreground",
      )}
    >
      <Heading className={cn("text-sm font-semibold", isInCard ? "mb-2" : "mb-1 px-3.5")}>Steps</Heading>
      {state.plan.length === 0 ? (
        <p
          className={cn(
            "px-3.5 py-3 text-sm text-muted-foreground",
            isInCard && "rounded-lg border border-border bg-card",
          )}
        >
          Nothing to do: your tokens are already there.
        </p>
      ) : (
        <ol
          aria-label="Steps"
          className={cn("text-sm", isInCard && "overflow-hidden rounded-lg border border-border bg-card py-1")}
        >
          {[...steps.values()].map((outcome, index) => (
            <StepRow
              key={outcome.step.id}
              state={state}
              outcome={outcome}
              number={hasStarted ? undefined : index + 1}
              progress={liveProgress?.[outcome.step.id]}
              isStopped={isStopped}
              wait={wait}
              mark={signatureMark(state, index)}
              wrapsLink={isInCard}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

interface StepRowProps {
  state: ConsolidationState;
  outcome: StepOutcome;
  number?: number;
  progress?: StepLiveProgress;
  isStopped: boolean;
  wait: SafeWait | null;
  mark: string | null;
  wrapsLink: boolean;
}

/** Who has to sign for a step of a Safe with several owners. Null for every other step. */
function signatureMark(state: ConsolidationState, index: number): string | null {
  const step = state.plan[index];
  if (step?.execution?.via !== "safe" || step.execution.threshold < 2) return null;
  if (!sharesSignature(state.plan, index)) return `${step.execution.threshold} owners sign`;
  const above = state.plan[index - 1].type;
  return `Signed together with the ${above === "swap" || above === "transfer" ? above : "step"} above`;
}

function StepRow({ state, outcome, number, progress, isStopped, wait, mark, wrapsLink }: StepRowProps) {
  const { step, fate, mayBeSent, look, hash, undone } = outcome;
  // Skipped, and the chain shows that it went through.
  const isDoneAfterAll = fate === "done" && step.status !== "success";
  const isShownUnsent = state.answers?.[step.id]?.kind === "not-sent";
  const isInterrupted = isStopped && step.status === "executing";
  const isBusy = step.status === "executing" && !isStopped;
  const isDone = fate === "done";
  const tense: StepTense = isDone ? "did" : isBusy ? "doing" : "will";
  const { what, where } = stepWords(outcome, tense);
  const held = wait && (step.status === "failed" || isInterrupted) ? heldStatus(wait) : null;
  const status = held
    ? held
    : undone
      ? { ...UNSURE, label: "Undone by the network" }
      : isDoneAfterAll
        ? STATUS.success
        : mayBeSent
          ? { ...(look === "checking" ? STATUS.executing : UNSURE), ...(look ? { label: lookLabel(look) } : {}) }
          : isInterrupted
            ? INTERRUPTED
            : step.status === "pending"
              ? undefined
              : STATUS[step.status];
  const explorer = supportedChains.find(({ id }) => id === step.chainId)?.explorerUrl;
  const txUrl = hash && explorer ? `${explorer}/tx/${hash}` : undefined;
  const isLinkBelow = wrapsLink && txUrl !== undefined;

  return (
    <li
      aria-current={isBusy ? "step" : undefined}
      className={cn(
        "flex gap-x-3 px-3.5 py-2.5",
        isLinkBelow && "max-md:flex-wrap",
        isBusy && "bg-pink-50 dark:bg-pink-500/15",
      )}
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        {number !== undefined ? (
          <span
            aria-hidden
            className="flex size-5 items-center justify-center rounded-full bg-violet-50 text-xs font-semibold text-violet-500 dark:bg-violet-400 dark:text-white"
          >
            {number}
          </span>
        ) : status ? (
          <>
            <status.Icon className={cn("size-4", status.className)} />
            <span className="sr-only">{status.label}: </span>
          </>
        ) : (
          <>
            <Circle className="size-3.5 text-muted-foreground" />
            <span className="sr-only">Not started: </span>
          </>
        )}
      </span>

      <div className={cn("min-w-0 flex-1 leading-5", isLinkBelow && "max-md:basis-[calc(100%-2rem)]")}>
        <span>
          <Words words={what} />
        </span>{" "}
        {/* Goes to the next line as a whole, if it doesn't fit. */}
        <span className="ml-1.5 inline-flex max-w-full flex-wrap items-center gap-x-1 align-bottom text-muted-foreground max-sm:ml-0">
          <Words words={where} isPlace />
        </span>
        {step.gasFunding && !isDone && step.status !== "skipped" && <GasDepositDetails step={step} />}
        {mayBeSent && step.status === "skipped" && look !== "checking" && (
          <p className="text-[13px] text-muted-foreground">Skipped. {lookLine(look)}</p>
        )}
        {(isDoneAfterAll || isShownUnsent) && (
          <p className="text-[13px] text-muted-foreground">
            {isDoneAfterAll ? "This went through after you skipped it." : "Nothing was sent."}
          </p>
        )}
        {undone && (
          <p className="text-[13px] text-muted-foreground">
            The network undid this.{" "}
            {undone === "open" ? "It may still go through." : "Another transaction took its place."}
          </p>
        )}
        {mark && step.status === "pending" && (
          <p className="flex items-center gap-1 text-xs leading-[18px] text-muted-foreground">
            <PencilLine aria-hidden className="size-3 shrink-0" />
            {mark}
          </p>
        )}
        {!isStopped && progress && <StageLine progress={progress} />}
        {!held && (isBusy || isInterrupted || step.status === "failed") && <SafeQueueLink step={step} />}
      </div>

      <div
        className={cn(
          "shrink-0 text-right tabular-nums",
          // Below the text, with room for a finger.
          isLinkBelow && "max-md:-mb-2.5 max-md:ml-8 max-md:[&>a]:min-h-10",
        )}
      >
        <StepAside
          fee={step.status === "pending" ? stepFeeUsd(state, step) : undefined}
          status={step.status}
          txUrl={txUrl}
        />
      </div>
    </li>
  );
}

function StepAside({ fee, status, txUrl }: { fee?: number; status: StepStatus; txUrl?: string }) {
  const formatFiat = useFormatFiat();
  if (txUrl) {
    return (
      <a href={txUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
        View tx
        <ExternalLink aria-hidden className="size-3" />
        <span className="sr-only">(opens in a new tab)</span>
      </a>
    );
  }
  // For the eye. Screen readers get it before the sentence.
  if (status === "skipped") {
    return (
      <span aria-hidden className="text-muted-foreground">
        Skipped
      </span>
    );
  }
  return fee ? (
    <span className="text-muted-foreground">
      <span className="sr-only">Network fee: </span>
      {feeText(fee, formatFiat)}
    </span>
  ) : null;
}

function Words({ words, isPlace = false }: { words: StepWord[]; isPlace?: boolean }) {
  return words.map((word, index) => (
    <Fragment key={index}>
      {index > 0 && " "}
      <Word word={word} isFirstOfPlace={isPlace && index === 0} />
    </Fragment>
  ));
}

function Word({ word, isFirstOfPlace }: { word: StepWord; isFirstOfPlace: boolean }) {
  // "on" and "from" are clear from the icon that follows.
  if (typeof word === "string") return isFirstOfPlace ? <span className="sr-only">{word}</span> : word;
  if ("address" in word) return <span title={word.address}>{formatAddress(word.address)}</span>;
  if ("chainId" in word) {
    const name = getChainName(word.chainId);
    return (
      <IconText icon={<ChainIcon chain={name} className="size-4" />}>
        <span>{name}</span>
      </IconText>
    );
  }
  const token = "token" in word ? word.token : word.symbol;
  const amount =
    "token" in word &&
    (word.exact
      ? formatExactAmount(token.amount, token.decimals)
      : formatAdaptiveAmount(Number(formatTokenAmount(token))));
  return (
    <IconText icon={<InlineTokenIcon token={token} />}>
      {amount && <span>{amount}</span>}{" "}
      {/* Anyone can name a token, so a long name is cut. With "hidden" it would drop below the line. */}
      <span title={token.symbol} className="inline-block max-w-[16ch] overflow-clip text-ellipsis">
        {token.symbol}
      </span>
    </IconText>
  );
}

function InlineTokenIcon({ token }: { token: TokenAmount }) {
  return (
    <TokenIcon
      token={token.symbol}
      iconUrl={getTokenIconUrl(token.chainId, token.token)}
      size="thumb"
      className="size-4"
    />
  );
}

/** Never breaks between the icon and its text. */
function IconText({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="whitespace-nowrap">
      <span aria-hidden className="mr-1 inline-flex align-[-3px]">
        {icon}
      </span>
      {children}
    </span>
  );
}

/** What the step is waiting for, and how long already. */
function StageLine({ progress }: { progress: StepLiveProgress }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - progress.startedAt) / 1000));
  return (
    <p className="text-[13px] text-muted-foreground">
      {progress.stage}{" "}
      <span className="tabular-nums">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
      {progress.note && <span> · {progress.note}</span>}
    </p>
  );
}

/** Where the other owners of a Safe sign. */
function SafeQueueLink({ step }: { step: TransactionStep }) {
  if (step.execution?.via !== "safe" || step.execution.threshold < 2) return null;
  const url = safeAppQueueUrl(step.chainId, step.execution.safeAddress);
  return (
    url && (
      <p>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(linkClass, "text-[13px] max-md:min-h-10")}
        >
          Open the Safe queue
          <ExternalLink aria-hidden className="size-3" />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </p>
    )
  );
}

/** Use exact native amounts so a small shortfall never rounds down to zero. */
export function GasDepositDetails({ step }: { step: TransactionStep }) {
  const fiat = useFormatFiat();
  const funding = step.gasFunding;
  const dest = step.gasTopUpDestinations?.[0];
  const currency = supportedChains.find((c) => c.id === dest?.chainId)?.nativeCurrency;
  if (!funding || !dest || !currency) return null;
  const source = step.inputTokens[0];
  const local = step.chainId === dest.chainId;
  const amount = (raw: string) => `${formatExactAmount(BigInt(raw), currency.decimals)} ${currency.symbol}`;
  const sent = (raw: string | bigint) => `${formatExactAmount(BigInt(raw), source.decimals)} ${source.symbol}`;
  return (
    <div className="mt-1 grid gap-0.5 break-words text-[13px] leading-5 text-muted-foreground tabular-nums">
      <p>
        Maximum deposit {sent(funding.maxDepositWei)} from {formatAddress(source.walletAddress)} on{" "}
        {getChainName(step.chainId)}
        {funding.minimumApplied && (
          <InfoTip about="the deposit" className="ml-1.5 align-[-2px]">
            The service has a minimum deposit. The extra gas stays in the receiving wallet.
          </InfoTip>
        )}
      </p>
      <p>
        Shortfall {amount(dest.amountWei)} · Expected {amount(funding.expectedWei)} at {formatAddress(dest.address)} on{" "}
        {getChainName(dest.chainId)}
      </p>
      <p>
        {step.estimatedGas && <>Estimated network fee {sent(step.estimatedGas.gasCostWei)}</>}
        {!local && <> · Estimated provider cost {fiat(funding.estimatedProviderCostUsd, 4)} (included)</>}
      </p>
    </div>
  );
}
