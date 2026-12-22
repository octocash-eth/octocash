import { Wallet } from "lucide-react";
import { GatedConnectButton } from "~/components/site";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";

/** In place of a page that shows nothing without a wallet. `children` says what the wallet is for. */
export function ConnectWallet({ children }: { children: string }) {
  return (
    <div className="flex-1 flex items-center justify-center p-4">
      <Empty className="max-w-md">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Wallet />
          </EmptyMedia>
          <EmptyTitle>Connect Your Wallet</EmptyTitle>
          <EmptyDescription>{children}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <GatedConnectButton />
        </EmptyContent>
      </Empty>
    </div>
  );
}
