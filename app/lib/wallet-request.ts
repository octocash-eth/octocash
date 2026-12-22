/** How many requests are open in a wallet: nothing goes on until the person answers there. */
let open = 0;
const listeners = new Set<() => void>();

function change(by: 1 | -1) {
  open += by;
  for (const listener of [...listeners]) listener();
}

/** Remembers that a wallet is asking something, until `request` is answered. It only looks: the caller awaits it. */
export function watchWalletRequest(request: Promise<unknown>): void {
  change(1);
  const onAnswer = () => change(-1);
  request.then(onAnswer, onAnswer);
}

export const isWalletAsking = () => open > 0;

export function subscribeToWallet(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
