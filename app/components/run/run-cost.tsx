import { GasIcon } from "~/components/ui/gas-icon";
import { InfoTip } from "~/components/ui/info-tip";
import { Pill } from "~/components/ui/pill";
import { useFormatFiat } from "~/context/currency-provider";
import { DELORA_PROTOCOL_FEE } from "~/data/delora";
import { type StepCost, type StepEstimate, swapCostParts } from "~/lib/run-totals";

/** A fee of less than a cent isn't free. */
export function feeText(usd: number, formatFiat: (usd: number) => string): string {
  return usd > 0 && usd < 0.005 ? `<${formatFiat(0.01)}` : formatFiat(usd);
}

/** Less money is "-$6.67", more is "+$6.67". Losing less than a cent isn't nothing, but what a sum leaves over is. */
export function changeText(usd: number, formatFiat: (usd: number) => string): string {
  if (usd < -1e-6 && usd > -0.005) return feeText(-usd, formatFiat);
  if (Math.abs(usd) < 0.005) return formatFiat(0);
  return `${usd > 0 ? "+" : ""}${formatFiat(usd)}`;
}

/** What something costs, without a sign; only what gives more than it takes has a "+". `about` is a "~". */
export function costText(usd: number, formatFiat: (usd: number) => string, about = ""): string {
  // Floating point leaves a little over.
  if (Math.abs(usd) < 1e-6) return formatFiat(0);
  const text = usd < 0 ? changeText(-usd, formatFiat) : feeText(usd, formatFiat);
  return Math.abs(usd) < 0.005 ? text : `${about}${text}`;
}

interface RunCostProps {
  estimate: StepEstimate;
  /** What it is the cost of, for the explanation. */
  about: string;
}

/** What a step costs in all, and on hover or a tap what that is made of. */
export function RunCost({ estimate: { feesUsd, slippageUsd, gasUsd }, about }: RunCostProps) {
  const formatFiat = useFormatFiat();
  const total = (feesUsd ?? 0) + (gasUsd ?? 0);
  // Floating point leaves a little over.
  if (Math.abs(total) < 1e-6 && !slippageUsd) return null;
  const text = (usd: number) => costText(usd, formatFiat);
  return (
    <InfoTip
      about={about}
      label={
        <>
          <span className="sr-only">Cost: </span>
          {text(total)}
        </>
      }
    >
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
        {feesUsd !== undefined && (
          <>
            <dt>Fees and price changes</dt>
            <dd className="text-right">{text(feesUsd)}</dd>
          </>
        )}
        <dt className="flex items-center gap-1">
          Network fees <GasIcon />
        </dt>
        <dd className="text-right">{gasUsd === undefined ? "Not known" : text(gasUsd)}</dd>
        {slippageUsd !== undefined && (
          <>
            <div aria-hidden className="col-span-2 my-1 border-t border-border" />
            <dt>Possible slippage</dt>
            <dd className="text-right">up to {feeText(slippageUsd, formatFiat)}</dd>
          </>
        )}
      </dl>
    </InfoTip>
  );
}

const percent = (share: number) => `${Number((share * 100).toFixed(2))}%`;

/** More than two exchanges of 0.3% on the way explain: there is too little to trade with. */
const LOW_LIQUIDITY = 0.01;

/** Where the cost of a swap comes from: the fees that are known, and what is left. */
export function SwapCostInfo({ cost }: { cost: StepCost }) {
  const formatFiat = useFormatFiat();
  const parts = swapCostParts(cost);
  if (!parts || !cost.step) return null;
  const { octocashUsd, octocashRate, deloraUsd, restUsd, restShare } = parts;
  const isBridged = cost.step.route?.ending?.kind === "burn";
  const bridge = cost.step.type === "bridge" || cost.step.type === "gnosis-bridge";
  const lines: [label: string, share: number, usd: number][] = [
    ...(octocashUsd > 0 ? ([["Octocash fee", octocashRate, octocashUsd]] satisfies typeof lines) : []),
    ...(deloraUsd === undefined ? [] : ([["Delora fee", DELORA_PROTOCOL_FEE, deloraUsd]] satisfies typeof lines)),
    [
      bridge ? "Bridge and price" : isBridged ? "Exchanges, bridge and price" : "Exchanges and price",
      Math.abs(restShare),
      restUsd,
    ],
  ];
  return (
    <>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
        {lines.map(([label, share, usd]) => (
          <div key={label} className="contents">
            <dt>
              {label} <span className="text-muted-foreground">{percent(share)}</span>
            </dt>
            <dd className="text-right">{costText(usd, formatFiat)}</dd>
          </div>
        ))}
      </dl>
      {!bridge && restShare >= LOW_LIQUIDITY && (
        <p className="mt-2">
          <Pill tone="warning">Low liquidity</Pill>
        </p>
      )}
    </>
  );
}
