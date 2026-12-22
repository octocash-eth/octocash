// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { afterEach, describe, expect, test, vi } from "vitest";
import { issuePermission, type Outgoing, type Permission, spendPermission } from "./send-permission";

const WALLET = "0x00000000000000000000000000000000000000aa" as Address;
const OTHER = "0x00000000000000000000000000000000000000bb" as Address;
const HASH = `0x${"11".repeat(32)}` as Hex;

const call = { to: OTHER, value: 1n, data: "0x1234" as Hex };
const transaction: Outgoing = { kind: "transaction", chainId: 1, wallet: WALLET, nonce: 5, calls: [call] };
const calls: Outgoing = { kind: "calls", chainId: 1, wallet: WALLET, calls: [call, call] };
const post: Outgoing = { kind: "post", chainId: 1, wallet: WALLET, safe: OTHER, number: 7, safeTxHash: HASH };

afterEach(() => void vi.useRealTimers());

describe("a permission", () => {
  test.each([transaction, calls, post])("for a $kind works once", (what) => {
    const permission = issuePermission(what);
    expect(() => spendPermission(permission, what)).not.toThrow();
    expect(() => spendPermission(permission, what)).toThrow("used already");
  });

  test.each<[string, Outgoing, Outgoing]>([
    ["network", transaction, { ...transaction, chainId: 10 }],
    ["wallet", transaction, { ...transaction, wallet: OTHER }],
    ["nonce", transaction, { ...transaction, nonce: 6 }],
    ["nonce that isn't known", transaction, { ...transaction, nonce: undefined }],
    ["receiver", transaction, { ...transaction, calls: [{ ...call, to: WALLET }] }],
    ["value", transaction, { ...transaction, calls: [{ ...call, value: 2n }] }],
    ["data", transaction, { ...transaction, calls: [{ ...call, data: "0x1235" }] }],
    ["number of calls", calls, { ...calls, calls: [call] }],
    ["kind", post, { ...post, kind: "sign" }],
    ["Safe", post, { ...post, safe: WALLET }],
    ["number of the Safe", post, { ...post, number: 8 }],
    ["request", post, { ...post, safeTxHash: "0x00" }],
  ])("isn't for another %s, and is gone after that", (_, what, other) => {
    const permission = issuePermission(what);
    expect(() => spendPermission(permission, other)).toThrow("something else");
    expect(() => spendPermission(permission, what)).toThrow("used already");
  });

  test("says nothing about a minute later", () => {
    vi.useFakeTimers();
    const permission = issuePermission(transaction);
    vi.advanceTimersByTime(60_001);
    expect(() => spendPermission(permission, transaction)).toThrow("too old");
  });

  test.each([undefined, null, {}, { ...issuePermission(transaction) }])("can't be made up: %o", (made) => {
    expect(() => spendPermission(made as Permission, transaction)).toThrow("nobody looked");
  });
});

// ---------------------------------------------------------------------------
// Nothing goes around the gate
// ---------------------------------------------------------------------------

const APP = join(import.meta.dirname, "..");
const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const sources = readdirSync(APP, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
  .map((path) => ({ path, code: withoutComments(readFileSync(join(APP, path), "utf8")) }));

/** "path: what" for each match, so that a new one shows where it is. */
const find = (pattern: RegExp) =>
  sources.flatMap(({ path, code }) => [...code.matchAll(pattern)].map((match) => `${path}: ${match[1]}`)).sort();

/** Every way to ask a wallet for something that can move money. However it is called, its name has to be there. */
const ASKS = [
  ...["sendTransaction", "sendTransactionSync", "sendRawTransaction", "sendRawTransactionSync", "sendCallsSync"],
  ...["sendPreparedCalls", "sendUserOperation", "prepareTransactionRequest", "prepareCalls", "signAuthorization"],
  ...["signTransaction", "signTypedData", "signMessage", "writeContract", "writeContractSync", "writeContracts"],
  ...["deployContract", "eth_send\\w*", "eth_sign\\w*", "wallet_send\\w*", "personal_sign"],
  ...["use(?:Send|Write|Sign|Deploy)(?:Transaction|Calls|Contract|TypedData|Message)\\w*"],
].join("|");
/** Our own functions have this name too, so only as something of a client. */
const ASKS_AS_PART = "sendCalls";
const ASKS_ANYHOW = new RegExp(
  `(\\b(?:${ASKS})\\b|\\.\\s*write\\s*[.[]|(?<=[.]\\s*)${ASKS_AS_PART}\\b|(?<=["'\`])${ASKS_AS_PART}(?=["'\`]))`,
  "g",
);
/** Importing a function of these packages that asks, or all of them at once. */
const IMPORTS_ALL = /((?:import|export)\s*\*[^;]*?from\s*["'](?:viem|wagmi|@wagmi)[^"']*["'])/g;
const IMPORTS_CALLS =
  /(?:import|export)\s*(?:type\s+)?\{[^}]*\b(sendCalls)\b[^}]*\}\s*from\s*["'](?:viem|wagmi|@wagmi)[^"']*["']/g;
/** Taking it out of a client or of a package that was loaded: `const { sendCalls: go } = client`. */
const TAKES_CALLS = /\{[^{}]*\b(sendCalls)\b[^{}]*\}\s*=(?![=>])/g;
/** Where a client of the connected wallet, or the wallet itself, comes from. */
const WALLETS =
  /\b(useWalletClient|getWalletClient|useConnectorClient|getConnectorClient|createWalletClient|walletActions|toAccount|privateKeyToAccount|getProvider|ethereum\??\.\s*request)\b/g;

describe("every request goes through the gate", () => {
  test("only these places ask a wallet", () => {
    expect(find(ASKS_ANYHOW)).toEqual([
      "lib/railgun-shield.ts: signMessage", // what it needs of a client
      "lib/railgun-shield.ts: signMessage", // the text that gives the key of a private balance: it moves nothing
      "lib/safe.ts: signTypedData", // signSafeTx, with a permission
      "lib/safe.ts: signTypedData", // to take a request back from the Safe service: it can only remove one
      "lib/send-calls.ts: sendCalls", // with a permission
      "lib/send-calls.ts: sendTransaction", // with a permission
    ]);
    expect(find(IMPORTS_ALL)).toEqual([]);
    expect(find(IMPORTS_CALLS)).toEqual([]);
    expect(find(TAKES_CALLS)).toEqual([]);
  });

  test("only these files get hold of a wallet", () => {
    expect([...new Set(find(WALLETS))]).toEqual([
      "components/site/gated-connect-button.tsx: ethereum?.request", // to add or change a network
      "context/run-provider.tsx: useWalletClient", // for who is connected
      "hooks/use-cctp-claim.ts: getWalletClient",
      "hooks/use-consolidation-execution.ts: useWalletClient",
      "hooks/use-omnibridge-claim.ts: getWalletClient",
      "hooks/use-smart-accounts.ts: useWalletClient", // what the account can do
    ]);
  });

  test.each([
    "client.sendTransaction({ to })",
    "client.sendTransaction.bind(client)",
    "client.sendTransaction.call(client, request)",
    'client["sendTransaction"](request)',
    "const { sendTransaction } = client",
    "const { sendTransaction: go } = client",
    "const go = client.sendTransaction;",
    'import { sendTransaction as go } from "viem/actions";',
    'export { writeContract } from "wagmi/actions";',
    'getAction(client, sendCalls, "sendCalls")',
    "client.sendCalls.apply(client, [request])",
    "client?.sendCalls(request)",
    "contract.write.transfer([to, amount])",
    'contract.write["transfer"]([to])',
    "client.sendPreparedCalls(prepared)",
    'client.request({ method: "wallet_sendTransaction", params })',
    "provider.request({ method: `eth_sendRawTransaction` })",
    'import * as actions from "viem/actions";',
    'export * from "wagmi/actions";',
    'import { sendCalls as go } from "viem/actions";',
    "const { sendCalls } = client",
    "const { getCallsStatus, sendCalls: go } = client",
    "({ sendCalls: go } = client);",
    'const { sendCalls } = await import("viem/actions");',
  ])("the scan finds %s", (code) => {
    const patterns = [ASKS_ANYHOW, IMPORTS_ALL, IMPORTS_CALLS, TAKES_CALLS];
    expect(patterns.some((pattern) => [...code.matchAll(pattern)].length > 0)).toBe(true);
  });

  test("only one file talks to the Safe service, and it posts with a permission", () => {
    expect(new Set(find(/(multisig-transactions|safe\.global\/tx-service)/g).map((one) => one.split(":")[0]))).toEqual(
      new Set(["lib/api/safe-transaction-service.ts"]),
    );
    const { code = "" } = sources.find(({ path }) => path === "lib/api/safe-transaction-service.ts") ?? {};
    // The second takes a request back: it can only remove one.
    expect([...code.matchAll(/method: "(\w+)"/g)].map(([, method]) => method)).toEqual(["POST", "DELETE"]);
  });

  test("the permission is used on the way to the request, and nothing is waited for in between", () => {
    const places = [
      ["lib/send-calls.ts", "client.sendTransaction("],
      ["lib/send-calls.ts", "client.sendCalls("],
      ["lib/safe.ts", "client.signTypedData({ account: owner, ...safeTxTypedData("],
      ["lib/api/safe-transaction-service.ts", 'fetch(url, {\n      method: "POST"'],
    ];
    for (const [file, request] of places) {
      const { code = "" } = sources.find(({ path }) => path === file) ?? {};
      const at = code.indexOf(request);
      const spent = code.lastIndexOf("spendPermission(", at);
      expect([file, request, at > 0 && spent > 0]).toEqual([file, request, true]);
      // The one `await` there can be is that of the request itself.
      expect(code.slice(spent, at).replace(/await $/, "")).not.toContain("await ");
    }
  });

  test("only the gate gives permission", () => {
    expect(new Set(find(/\b(issuePermission)\b/g))).toEqual(
      new Set(["lib/send-gate.ts: issuePermission", "lib/send-permission.ts: issuePermission"]),
    );
  });

  test("only the steps of a run and the two claims make a gate", () => {
    expect(new Set(find(/\b(stepGate|claimGate)\(/g))).toEqual(
      new Set([
        "hooks/use-cctp-claim.ts: claimGate",
        "hooks/use-omnibridge-claim.ts: claimGate",
        "lib/execution.ts: stepGate",
        "lib/send-gate.ts: claimGate",
        "lib/send-gate.ts: stepGate",
      ]),
    );
  });
});
