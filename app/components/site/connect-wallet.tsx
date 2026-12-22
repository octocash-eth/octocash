import { ChainIcon } from "~/components/chain/chain-icon";
import { GatedConnectButton } from "~/components/site/gated-connect-button";
import { supportedChains } from "~/data/supported-chains";

interface ConnectWalletProps {
  /** What the wallet is for. */
  children: string;
  /** "h2" where the page already has a title, like under the bar of a Safe. */
  headingLevel?: "h1" | "h2";
}

/** In place of a page that shows nothing without a wallet. */
export function ConnectWallet({ children, headingLevel: Heading = "h1" }: ConnectWalletProps) {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 saved-wallet:invisible flex-col gap-x-16 max-md:justify-between md:flex-row md:items-center">
      <div className="flex min-w-0 flex-col items-start gap-[18px] md:flex-[1_1_480px] md:gap-6 md:pb-[90px]">
        <Heading className="font-grotesque text-[44px] leading-[46px] font-semibold text-balance text-purple-500 md:text-[clamp(44px,5vw,72px)] md:leading-none dark:text-purple-200">
          Where are your tokens hiding?
        </Heading>
        <p className="max-w-[520px] text-[17px] leading-[26px] md:text-[22px] md:leading-8">{children}</p>
        <GatedConnectButton isLarge />
        <div
          role="img"
          aria-label={new Intl.ListFormat("en").format(supportedChains.map(({ name }) => name))}
          className="flex gap-2"
        >
          {supportedChains.map(({ id, name }) => (
            <ChainIcon key={id} chain={name} className="size-[26px] ring-2 ring-white md:size-7" />
          ))}
        </div>
      </div>
      <img
        src="/decorations/support-illustration.svg"
        alt="Octo sitting on a treasure chest"
        width={441}
        height={450}
        className="mx-auto mt-8 h-auto w-[330px] max-w-full md:mx-0 md:mt-36 md:mr-[clamp(0px,8vw,116px)] md:w-auto md:min-w-0 md:flex-[0_1_520px]"
      />
    </div>
  );
}
