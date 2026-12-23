import { Check, CirclePause, Clock, ExternalLink, Forward, Loader2, PencilLine, TriangleAlert, X } from "lucide-react";
import { type ComponentType, Fragment, type ReactNode } from "react";
import { AddressLink } from "~/components/address/address-link";
import { ChainIcon } from "~/components/chain/chain-icon";
import { TokenIcon } from "~/components/token";
import { InfoTip } from "~/components/ui/info-tip";
import { SolidArrow } from "~/components/ui/solid-arrow";
import { useFormatFiat } from "~/context/currency-provider";
import { safeAppQueueUrl } from "~/data/safe-contracts";
import { supportedChains } from "~/data/supported-chains";
import type { LiveProgress, StepLiveProgress } from "~/hooks/use-consolidation-execution";
import { lookLabel, lookLine } from "~/lib/look-words";
import { formatExactAmount } from "~/lib/payment";
import { runOutcome, type StepOutcome } from "~/lib/run-outcome";
import { type StepEstimate, type StepTense, type StepWord, stepEstimate, stepWords, usdValue } from "~/lib/run-totals";
import { sharesSignature } from "~/lib/safe-rounds";
import { isOver, type SafeWait, waitLabel } from "~/lib/safe-wait";
import { shortAmount } from "~/lib/short-amount";
import { formatAdaptiveAmount, formatTokenAmount, getChainName, getTokenIconUrl } from "~/lib/tokens";
import type { ConsolidationState, StepStatus, TokenAmount, TransactionStep } from "~/lib/types";
import { cn } from "~/lib/utils";
import { costText, feeText, RunCost } from "./run-cost";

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
  /** Below the last step. */
  footer?: ReactNode;
}

/** The steps of a plan: numbered, and from the moment that something happens to one with its status instead. */
export function RunSteps({
  state,
  liveProgress,
  isStopped = false,
  wait = null,
  isInCard = false,
  footer,
}: RunStepsProps) {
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
              number={index + 1}
              hasStarted={hasStarted}
              progress={liveProgress?.[outcome.step.id]}
              isStopped={isStopped}
              wait={wait}
              mark={signatureMark(state, index)}
              wrapsLink={isInCard}
            />
          ))}
        </ol>
      )}
      {footer}
    </section>
  );
}

interface StepRowProps {
  state: ConsolidationState;
  outcome: StepOutcome;
  number: number;
  /** The run, not this step. */
  hasStarted: boolean;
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

function StepRow({ state, outcome, number, hasStarted, progress, isStopped, wait, mark, wrapsLink }: StepRowProps) {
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
        {status ? (
          <>
            <status.Icon className={cn("size-4", status.className)} />
            <span className="sr-only">{status.label}: </span>
          </>
        ) : (
          <>
            <span
              aria-hidden
              className="flex size-5 items-center justify-center rounded-full bg-violet-50 text-xs font-semibold text-violet-500 dark:bg-muted dark:text-white"
            >
              {number}
            </span>
            {hasStarted && <span className="sr-only">Not started: </span>}
          </>
        )}
      </span>

      <div className={cn("min-w-0 flex-1 leading-5", isLinkBelow && "max-md:basis-[calc(100%-2rem)]")}>
        <span>
          <Words words={what} state={state} chainId={step.chainId} />
        </span>{" "}
        {/* Goes to the next line as a whole, if it doesn't fit. */}
        <span className="ml-1.5 inline-flex max-w-full flex-wrap items-center gap-x-1 align-bottom text-muted-foreground max-sm:ml-0">
          <Words words={where} state={state} chainId={step.chainId} />
        </span>{" "}
        <StepWallets step={step} state={state} />
        {step.gasFunding && !isDone && step.status !== "skipped" && (
          <InfoTip about="this gas top-up" className="ml-1.5 align-[-2px]">
            <GasDepositDetails step={step} />
          </InfoTip>
        )}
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
          estimate={step.status === "pending" ? stepEstimate(state, outcome) : undefined}
          status={step.status}
          txUrl={txUrl}
        />
      </div>
    </li>
  );
}

function StepAside({ estimate, status, txUrl }: { estimate?: StepEstimate; status: StepStatus; txUrl?: string }) {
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
  return (
    estimate && (
      <span className="text-xs leading-5">
        <RunCost estimate={estimate} about="the cost of this step" />
      </span>
    )
  );
}

function Words({ words, ...props }: { words: StepWord[] } & Omit<WordProps, "word">) {
  return words.map((word, index) => (
    <Fragment key={index}>
      {index > 0 && " "}
      {word === "to" ? <Arrow /> : typeof word === "string" ? word : <Word word={word} {...props} />}
    </Fragment>
  ));
}

/** From → to. */
function Arrow() {
  return (
    <span className="inline-flex text-muted-foreground">
      <SolidArrow className="size-2.5" />
      <span className="sr-only">to</span>
    </span>
  );
}

/** Of which wallets the money is, and to which it goes when that is another one: "(0x1234..7890 → 0xabcd..ef01)". */
function StepWallets({ step, state }: { step: TransactionStep; state: ConsolidationState }) {
  const unique = (addresses: string[]) => [...new Map(addresses.map((a) => [a.toLowerCase(), a])).values()];
  const from = unique(step.inputTokens.map(({ walletAddress }) => walletAddress));
  const output = step.outputToken.walletAddress;
  let wallets: { from: string[]; to: string[] };
  switch (step.type) {
    case "swap":
    case "route":
    case "bridge":
    case "gnosis-bridge":
      wallets = { from, to: [output] };
      break;
    case "claim":
    case "gnosis-claim":
      wallets = { from: [output], to: [] };
      break;
    // Who gets it is in the sentence.
    case "transfer":
    case "shield":
      wallets = { from, to: [] };
      break;
    case "gas-topup":
      wallets = { from, to: unique((step.gasTopUpDestinations ?? []).map(({ address }) => address)) };
      break;
    default:
      return null;
  }
  const to = wallets.to.filter((address) => !wallets.from.some((own) => own.toLowerCase() === address.toLowerCase()));
  if (wallets.from.length === 0) return null;
  // Who gets gas gets it on the network of that deposit.
  const chainOf = (address: string) =>
    step.gasTopUpDestinations?.find((to) => to.address.toLowerCase() === address.toLowerCase())?.chainId ??
    step.outputToken.chainId;
  const list = (addresses: string[], chainIdOf: (address: string) => number) =>
    addresses.map((address, index) => (
      <Fragment key={address}>
        {index > 0 && ", "}
        <Word word={{ address }} state={state} chainId={chainIdOf(address)} />
      </Fragment>
    ));
  return (
    <span className="inline-block max-w-full text-xs leading-5 text-muted-foreground">
      ({list(wallets.from, () => step.chainId)}
      {to.length > 0 && (
        <>
          {" "}
          <Arrow /> {list(to, chainOf)}
        </>
      )}
      )
    </span>
  );
}

interface WordProps {
  word: Exclude<StepWord, string>;
  state: ConsolidationState;
  /** The network that an address is about, for its link. */
  chainId: number;
}

function Word({ word, state, chainId }: WordProps) {
  const formatFiat = useFormatFiat();
  if ("address" in word) {
    const { payment } = state;
    const isRecipient = payment?.recipient.toLowerCase() === word.address.toLowerCase();
    return (
      <AddressLink address={word.address} chainId={chainId} name={isRecipient ? payment?.recipientName : undefined} />
    );
  }
  if ("chainId" in word) {
    const name = getChainName(word.chainId);
    return (
      <IconText icon={<ChainIcon chain={name} className="size-4" />}>
        <span>{name}</span>
      </IconText>
    );
  }
  const token = "token" in word ? word.token : word.symbol;
  const hasAmount = "token" in word || word.hasAmount === true;
  const amount =
    hasAmount &&
    ("token" in word && word.exact
      ? formatExactAmount(token.amount, token.decimals)
      : formatAdaptiveAmount(Number(formatTokenAmount(token))));
  const usd = hasAmount ? usdValue(state, token) : undefined;
  const text = (
    <IconText icon={<InlineTokenIcon token={token} />}>
      {amount && <span>{amount}</span>}{" "}
      {/* Anyone can name a token, so a long name is cut. With "hidden" it would drop below the line. */}
      <span title={token.symbol} className="inline-block max-w-[16ch] overflow-clip text-ellipsis">
        {token.symbol}
      </span>
    </IconText>
  );
  if (usd === undefined) return text;
  return (
    <>
      {text}{" "}
      <span className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">({feeText(usd, formatFiat)})</span>
    </>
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

/** What the step is waiting for. */
function StageLine({ progress }: { progress: StepLiveProgress }) {
  return (
    <p className="text-[13px] text-muted-foreground">
      {progress.stage}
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

/** What is behind the (i) of a gas top-up. Nothing for one of an older run, that doesn't have it. */
function GasDepositDetails({ step }: { step: TransactionStep }) {
  const formatFiat = useFormatFiat();
  const funding = step.gasFunding;
  const dest = step.gasTopUpDestinations?.[0];
  const currency = supportedChains.find((c) => c.id === dest?.chainId)?.nativeCurrency;
  if (!funding || !dest || !currency) return null;
  const source = step.inputTokens[0];
  const lines = [
    ["Sends at most", `${shortAmount(BigInt(funding.maxDepositWei), source.decimals, "up")} ${source.symbol}`],
    ["Arrives", `~${shortAmount(BigInt(funding.expectedWei), currency.decimals, "down")} ${currency.symbol}`],
    // On its own network it is only sent.
    ...(step.chainId === dest.chainId
      ? []
      : [["Provider cost", costText(funding.estimatedProviderCostUsd, formatFiat, "~")]]),
  ];
  return (
    <>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
        {lines.map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="text-right">{value}</dd>
          </div>
        ))}
      </dl>
      {funding.minimumApplied && <p className="mt-2">The provider has a minimum. You keep the extra gas.</p>}
    </>
  );
}

/** A gas top-up that is asked for on its own: what it does, and its details. */
export function GasDeposit({ step, state }: { step: TransactionStep; state: ConsolidationState }) {
  const { what, where } = stepWords({ step, areInputsKnown: true, isOutputKnown: true }, "will");
  return (
    <div className="space-y-2 text-sm leading-5">
      <p>
        <Words words={[...what, ...where]} state={state} chainId={step.chainId} />{" "}
        <StepWallets step={step} state={state} />
      </p>
      <div className="text-[13px] text-muted-foreground">
        <GasDepositDetails step={step} />
      </div>
    </div>
  );
}
