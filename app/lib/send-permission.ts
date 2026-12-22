import type { Address, Hex } from "viem";
import type { SentCall } from "./send-calls";

/**
 * What a wallet or the Safe service is asked to do. `transaction`: one at a nonce of the wallet. `calls`: a list that a
 * smart wallet sends. `sign` and `post`: a request of a Safe, for a signature or for the other owners.
 */
export type Outgoing =
  | { kind: "transaction"; chainId: number; wallet: Address; nonce: number | undefined; calls: SentCall[] }
  | { kind: "calls"; chainId: number; wallet: Address; calls: SentCall[] }
  | { kind: "sign" | "post"; chainId: number; wallet: Address; safe: Address; number: number; safeTxHash: Hex };

/** Permission is given right before the request. One that was kept for later says nothing about now. */
const VALID_MS = 60_000;

function keyOf(what: Outgoing): string {
  const who = `${what.kind}:${what.chainId}:${what.wallet}`;
  if ("safeTxHash" in what) {
    return `${who}:${what.safe}:${what.number}:${what.safeTxHash}`.toLowerCase();
  }
  const calls = what.calls.map(({ to, value, data }) => `${to ?? ""}/${value ?? 0n}/${data ?? "0x"}`);
  return `${who}:${what.kind === "transaction" ? what.nonce : ""}:${calls.join()}`.toLowerCase();
}

/** Not exported as a value: only {@link issuePermission} makes one, and only send-gate.ts may call that. */
class SendPermission {
  readonly #key: string;
  readonly #at = Date.now();
  #isUsed = false;
  constructor(what: Outgoing) {
    this.#key = keyOf(what);
  }
  static spend(permission: unknown, what: Outgoing): void {
    const refusal = () => {
      if (!(permission instanceof SendPermission)) return "nobody looked whether it may go out";
      if (permission.#isUsed) return "its permission was used already";
      permission.#isUsed = true;
      if (Date.now() - permission.#at > VALID_MS) return "its permission is too old";
      return permission.#key === keyOf(what) ? undefined : "its permission is for something else";
    };
    const why = refusal();
    if (why) throw new Error(`Refused to ask for a ${what.kind}: ${why}. Nothing was sent`);
  }
}

/** Says that exactly one request may go out now. Required by every function that asks a wallet or the Safe service. */
export type Permission = SendPermission;

/** Only for send-gate.ts. A test looks whether anything else uses it. */
export const issuePermission = (what: Outgoing): Permission => new SendPermission(what);

/** On the line before the request, with what is really being sent. Throws unless `permission` is for that. */
export const spendPermission = (permission: Permission, what: Outgoing): void => SendPermission.spend(permission, what);
