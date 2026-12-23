import type { Account, Address, Chain, Hex, HttpTransport, WalletClient } from "viem";
import {
  BaseError,
  ExecutionRevertedError,
  encodeErrorResult,
  NonceTooLowError,
  parseAbi,
  RpcRequestError,
  UserRejectedRequestError,
} from "viem";
import type { WaitForTransactionReceiptReturnType } from "viem/actions";
import { afterEach, beforeEach, describe, expect, type Mock, test, vi } from "vitest";
import { newGate } from "../../test/gate";
import { SendUncertainError } from "./errors";
import { prepareSendCalls, SendCallsError, switchChain, TransactionNotBroadcastError } from "./send-calls";

const ERROR_STRING = parseAbi(["error Error(string)"]);

// Mock the estimateGas and getTransactionCount functions
vi.mock("viem/actions", async () => {
  const actual = await vi.importActual("viem/actions");
  return {
    ...actual,
    estimateGas: vi.fn(),
    getTransactionCount: vi.fn().mockResolvedValue(0),
  };
});

// Mock public-client for fee estimation and mempool watchdog. The default
// `getTransaction` mock returns a non-null value so existing tests behave as
// if the tx is immediately visible in the mempool (watchdog exits early).
// Mempool-watchdog tests override `getTransaction` per case.
//
// `getBlock` + `getFeeHistory` feed `fetchFastFees` (see gas-estimation.ts).
// With these mocks: pendingBaseFee = 20 gwei (gasUsed == target), bufferedBase
// = 40 gwei, priority = max(2 gwei history, 1 gwei mainnet floor) = 2 gwei,
// so maxFeePerGas = 42 gwei and maxPriorityFeePerGas = 2 gwei.
const mockPublicClient = {
  getBlock: vi.fn().mockResolvedValue({
    baseFeePerGas: 20_000_000_000n,
    gasUsed: 15_000_000n,
    gasLimit: 30_000_000n,
  }),
  getFeeHistory: vi.fn().mockResolvedValue({
    reward: [[2_000_000_000n], [2_000_000_000n]],
  }),
  getGasPrice: vi.fn().mockResolvedValue(20_000_000_000n),
  getTransaction: vi.fn().mockResolvedValue({ hash: "0xseen" }),
  // Feeds the value-carrying affordability clamp. Default is effectively
  // unlimited so existing tests never trigger clamping.
  getBalance: vi.fn().mockResolvedValue(2n ** 128n),
};
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => mockPublicClient),
  retryOnRateLimit: vi.fn((fn: () => unknown) => fn()),
}));

// Import mocked actions
import { estimateGas, getTransactionCount } from "viem/actions";

// Mock wallet client helper
const createMockWalletClient = () => {
  return {
    switchChain: vi.fn().mockResolvedValue(undefined),
    addChain: vi.fn().mockResolvedValue(undefined),
    sendTransaction: vi.fn().mockResolvedValue("0xmocktxhash"),
    sendCalls: vi.fn().mockResolvedValue({ id: "mock-call-id" }),
    waitForCallsStatus: vi.fn().mockResolvedValue({
      status: "success",
      receipts: [
        {
          transactionHash: "0xmocktxhash",
          logs: [{ address: "0xtoken", data: "0xdata", topics: ["0xtopic"] }],
        },
      ],
    }),
  } as unknown as WalletClient<HttpTransport, Chain, Account>;
};

// Mock receipt helper
const createMockReceipt = (
  status: "success" | "reverted",
  logs: unknown[] = [],
  transactionHash: Hex = "0xmocktxhash" as Hex,
): WaitForTransactionReceiptReturnType => {
  return {
    status,
    logs,
    transactionHash,
    blockHash: "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex,
    blockNumber: 12345n,
    from: "0x1111111111111111111111111111111111111111" as Address,
    to: "0x2222222222222222222222222222222222222222" as Address,
    gasUsed: 100000n,
    cumulativeGasUsed: 100000n,
    effectiveGasPrice: 1000000000n,
    type: "eip1559",
    contractAddress: null,
    logsBloom: "0x0" as Hex,
    transactionIndex: 0,
  } as WaitForTransactionReceiptReturnType;
};

describe("sendCalls", () => {
  describe("switchChain", () => {
    test("calls switchChain successfully when available", async () => {
      const client = createMockWalletClient();

      await switchChain(client, 1);

      expect(client.switchChain).toHaveBeenCalledWith({ id: 1 });
      expect(client.addChain).not.toHaveBeenCalled();
    });

    test("falls back to addChain when switchChain fails", async () => {
      const client = createMockWalletClient();
      vi.mocked(client.switchChain).mockRejectedValue(new Error("not added"));

      await switchChain(client, 1);

      expect(client.switchChain).toHaveBeenCalledWith({ id: 1 });
      expect(client.addChain).toHaveBeenCalledTimes(1);
    });
  });

  describe("prepareSendCalls", () => {
    let mockClient: WalletClient<HttpTransport, Chain, Account>;
    let mockWaitForReceipt: Mock;

    beforeEach(() => {
      mockClient = createMockWalletClient();
      mockWaitForReceipt = vi.fn();
      vi.mocked(estimateGas).mockReset();
      vi.mocked(estimateGas).mockResolvedValue(100000n);
      vi.mocked(getTransactionCount).mockReset();
      vi.mocked(getTransactionCount).mockResolvedValue(0);
      // Reset mempool watchdog mock to "tx visible" default.
      mockPublicClient.getTransaction.mockReset();
      mockPublicClient.getTransaction.mockResolvedValue({ hash: "0xseen" });
      mockPublicClient.getBalance.mockReset();
      mockPublicClient.getBalance.mockResolvedValue(2n ** 128n);
    });

    describe("empty calls", () => {
      test("skips when no calls are provided", async () => {
        const [tx, logs] = await prepareSendCalls(mockClient, newGate())(
          "test",
          1,
          "0x0000000000000000000000000000000000000000",
          [],
        );

        expect(tx).toBe("");
        expect(logs).toEqual([]);
        expect(mockClient.switchChain).not.toHaveBeenCalled();
        expect(mockClient.sendCalls).not.toHaveBeenCalled();
      });
    });

    describe("batch modes", () => {
      describe("atomic-batch", () => {
        test("switches chain and sends calls", async () => {
          vi.mocked(mockClient.waitForCallsStatus).mockResolvedValue({
            status: "success",
            receipts: [
              {
                transactionHash: "0xdeadbeef",
                status: "success",
                blockHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
                blockNumber: 1n,
                gasUsed: 100000n,
                logs: [
                  {
                    address: "0x0000000000000000000000000000000000000000",
                    data: "0x",
                    topics: ["0x"],
                  },
                ],
              },
              {
                transactionHash: "0xdeadbeef",
                status: "success",
                blockHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
                blockNumber: 1n,
                gasUsed: 100000n,
                logs: [],
              },
            ],
          } as unknown as Awaited<ReturnType<WalletClient["waitForCallsStatus"]>>);

          const [tx, logs] = await prepareSendCalls(mockClient, newGate())(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x0000000000000000000000000000000000000000", data: "0x" }],
            "atomic-batch",
          );

          expect(mockClient.switchChain).toHaveBeenCalledWith({ id: 1 });
          expect(mockClient.addChain).not.toHaveBeenCalled();
          expect(mockClient.sendCalls).toHaveBeenCalledWith(
            expect.objectContaining({
              account: "0x0000000000000000000000000000000000000000",
              forceAtomic: true,
            }),
          );
          expect(mockClient.waitForCallsStatus).toHaveBeenCalledWith(expect.objectContaining({ id: "mock-call-id" }));
          expect(tx).toBe("0xdeadbeef");
          expect(logs).toEqual([
            [
              {
                address: "0x0000000000000000000000000000000000000000",
                data: "0x",
                topics: ["0x"],
              },
            ],
            [],
          ]);
        });

        test("returns empty logs when no logs are returned", async () => {
          vi.mocked(mockClient.waitForCallsStatus).mockResolvedValue({
            status: "success",
            receipts: [
              {
                transactionHash: "0xdeadbeef",
                status: "success",
                blockHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
                blockNumber: 1n,
                gasUsed: 100000n,
                logs: [],
              },
            ],
          } as unknown as Awaited<ReturnType<WalletClient["waitForCallsStatus"]>>);

          const [tx, logs] = await prepareSendCalls(mockClient, newGate())(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x0000000000000000000000000000000000000000", data: "0x" }],
            "atomic-batch",
          );

          expect(tx).toBe("0xdeadbeef");
          expect(logs).toEqual([[]]);
        });

        test("throws error when atomic transaction reverted", async () => {
          vi.mocked(mockClient.waitForCallsStatus).mockResolvedValue({
            receipts: [
              {
                transactionHash: "0xdeadbeef",
                status: "reverted",
                blockHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
                blockNumber: 1n,
                gasUsed: 100000n,
                logs: [],
              },
            ],
          } as unknown as Awaited<ReturnType<WalletClient["waitForCallsStatus"]>>);

          await expect(
            prepareSendCalls(mockClient, newGate())(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x0000000000000000000000000000000000000000", data: "0x" }],
              "atomic-batch",
            ),
          ).rejects.toThrow(/test call bundle/);
        });

        test("throws when receipts is undefined", async () => {
          vi.mocked(mockClient.waitForCallsStatus).mockResolvedValue({
            id: "test-id",
            atomic: true,
            chainId: 1,
            version: "1.0",
            statusCode: 200,
            status: "success",
            receipts: undefined,
          } as unknown as Awaited<ReturnType<WalletClient["waitForCallsStatus"]>>);

          await expect(
            prepareSendCalls(mockClient, newGate())(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x0000000000000000000000000000000000000000", data: "0x" }],
              "atomic-batch",
            ),
          ).rejects.toThrow(/test call bundle/);
        });

        test("throws when transaction hash is missing", async () => {
          vi.mocked(mockClient.waitForCallsStatus).mockResolvedValue({
            status: "success",
            receipts: [
              {
                status: "success",
                blockHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
                blockNumber: 1n,
                gasUsed: 100000n,
                logs: [],
              } as unknown as NonNullable<Awaited<ReturnType<WalletClient["waitForCallsStatus"]>>["receipts"]>[number],
            ],
          } as unknown as Awaited<ReturnType<WalletClient["waitForCallsStatus"]>>);

          await expect(
            prepareSendCalls(mockClient, newGate())(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x0000000000000000000000000000000000000000", data: "0x" }],
              "atomic-batch",
            ),
          ).rejects.toThrow(/test call bundle/);
        });
      });
    });

    describe("step modes", () => {
      describe("atomic-steps", () => {
        describe("an estimate that says the next call would fail", () => {
          const FROM = "0x1234567890123456789012345678901234567890";
          const approve = { to: "0x1111111111111111111111111111111111111111" as Address, data: "0x095ea7b3" as Hex };
          const bridge = { to: "0x2222222222222222222222222222222222222222" as Address, data: "0x12345678" as Hex };
          const refusal = () => {
            const details = "execution reverted: ERC20: transfer amount exceeds allowance";
            return new ExecutionRevertedError({ cause: new BaseError("refused", { details }), message: details });
          };
          const send = (calls: (typeof approve)[]) =>
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("route", 1, FROM, calls, "atomic-steps").then(
              ([hash]) => hash,
              (error: Error) => error,
            );
          beforeEach(() => {
            vi.useFakeTimers();
            vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xapprove").mockResolvedValueOnce("0xbridge");
            mockWaitForReceipt.mockImplementation(async (_client, { hash }) => createMockReceipt("success", [], hash));
          });
          afterEach(() => {
            vi.useRealTimers();
          });

          test("right after an approval: the node can be late, so it is asked again", async () => {
            vi.mocked(estimateGas)
              .mockResolvedValueOnce(50_000n)
              .mockRejectedValueOnce(refusal())
              // Says nothing about the call, so it doesn't make it ready to send.
              .mockRejectedValueOnce(new Error("Too many requests"))
              .mockRejectedValueOnce(refusal())
              .mockResolvedValueOnce(300_000n);
            const sent = send([approve, bridge]);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await sent).toBe("0xbridge");
            expect(mockClient.sendTransaction).toHaveBeenCalledTimes(2);
            expect(mockClient.sendTransaction).toHaveBeenLastCalledWith(
              expect.objectContaining({ ...bridge, gas: 360_000n }),
            );
          });

          test("it stays that way: the wallet isn't asked", async () => {
            vi.mocked(estimateGas).mockResolvedValueOnce(50_000n).mockRejectedValue(refusal());
            const sent = send([approve, bridge]);
            await vi.advanceTimersByTimeAsync(20_000);
            expect(await sent).toMatchObject({ message: expect.stringMatching(/would revert: .*exceeds allowance/) });
            expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
          });

          test("nothing went before it: it stops at once", async () => {
            vi.mocked(estimateGas).mockRejectedValue(refusal());
            const sent = send([bridge]);
            await vi.advanceTimersByTimeAsync(0);
            expect(await sent).toMatchObject({ message: expect.stringMatching(/would revert/) });
            expect(estimateGas).toHaveBeenCalledTimes(1);
            expect(mockClient.sendTransaction).not.toHaveBeenCalled();
          });
        });

        test("executes calls one by one and succeeds", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst").mockResolvedValueOnce("0xsecond");

          mockWaitForReceipt
            .mockResolvedValueOnce(
              createMockReceipt(
                "success",
                [{ address: "0x1111111111111111111111111111111111111111", data: "0x", topics: ["0xa"] }],
                "0xfirst" as Hex,
              ),
            )
            .mockResolvedValueOnce(
              createMockReceipt(
                "success",
                [{ address: "0x2222222222222222222222222222222222222222", data: "0x", topics: ["0xb"] }],
                "0xsecond" as Hex,
              ),
            );

          const [tx, logs] = await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [
              { to: "0x1111111111111111111111111111111111111111", data: "0x" },
              { to: "0x2222222222222222222222222222222222222222", data: "0x" },
            ],
            "atomic-steps",
          );

          expect(mockClient.switchChain).toHaveBeenCalledWith({ id: 1 });
          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(2);
          expect(mockWaitForReceipt).toHaveBeenCalledTimes(2);
          expect(tx).toBe("0xsecond");
          expect(logs).toEqual([
            [{ address: "0x1111111111111111111111111111111111111111", data: "0x", topics: ["0xa"] }],
            [{ address: "0x2222222222222222222222222222222222222222", data: "0x", topics: ["0xb"] }],
          ]);
        });

        test("throws on first failure", async () => {
          vi.mocked(mockClient.sendTransaction)
            .mockResolvedValueOnce("0xfirst")
            .mockRejectedValueOnce(new Error("Second transaction failed"));

          mockWaitForReceipt.mockResolvedValueOnce(
            createMockReceipt("success", [
              { address: "0x1111111111111111111111111111111111111111", data: "0x", topics: ["0xa"] },
            ]),
          );

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [
                { to: "0x1111111111111111111111111111111111111111", data: "0x" },
                { to: "0x2222222222222222222222222222222222222222", data: "0x" },
                { to: "0x3333333333333333333333333333333333333333", data: "0x" },
              ],
              "atomic-steps",
            ),
          ).rejects.toThrow("Second transaction failed");

          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(2);
          expect(mockWaitForReceipt).toHaveBeenCalledTimes(1);
        });

        test("does not leak prior call's hash/nonce when a later call fails before broadcast", async () => {
          // Bridge-style approve + burn case the user hit:
          //  1. iteration 0 (approve) broadcasts at nonce 7 and the receipt
          //     confirms success on chain.
          //  2. iteration 1 (burn) is rejected in the wallet before any hash
          //     comes back (user cancel, gas estimation failure, RPC error...).
          // The thrown SendCallsError must NOT carry the approve's hash/nonce.
          // If it did, the executor would store `step.transactionHash = approveHash`
          // on the failed bridge step, and on retry `tryReconcileFromChain` would
          // probe the approve's (successful) receipt, declare the bridge done,
          // and march on to the attestation step — where Circle has no message
          // for an approve tx and the poll times out.
          vi.mocked(getTransactionCount).mockResolvedValueOnce(7);
          vi.mocked(mockClient.sendTransaction)
            .mockResolvedValueOnce("0xapprove")
            .mockRejectedValueOnce(new Error("user rejected"));

          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", [], "0xapprove" as Hex));

          let caught: SendCallsError | undefined;
          try {
            await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "burn",
              1,
              "0x0000000000000000000000000000000000000000",
              [
                { to: "0x1111111111111111111111111111111111111111", data: "0xapprovedata" },
                { to: "0x2222222222222222222222222222222222222222", data: "0xburndata" },
              ],
              "atomic-steps",
            );
          } catch (e) {
            caught = e as SendCallsError;
          }

          expect(caught).toBeInstanceOf(SendCallsError);
          expect(caught?.message).toContain("user rejected");
          // The burn submission never produced a hash, so the error must not
          // carry one — definitely not the approve's hash.
          expect(caught?.transactionHash).not.toBe("0xapprove");
          expect(caught?.transactionHash).toBeUndefined();
          // Same for the retry context: leaking the approve's nonce would
          // build retryHints that replay at the wrong nonce on the next attempt.
          expect(caught?.nonce).toBeUndefined();
          expect(caught?.maxFeePerGas).toBeUndefined();
          expect(caught?.maxPriorityFeePerGas).toBeUndefined();
        });

        test("throws when receipt shows reverted status", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst").mockResolvedValueOnce("0xsecond");

          mockWaitForReceipt
            .mockResolvedValueOnce(
              createMockReceipt("success", [
                { address: "0x1111111111111111111111111111111111111111", data: "0x", topics: ["0xa"] },
              ]),
            )
            .mockResolvedValueOnce(createMockReceipt("reverted"));

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [
                { to: "0x1111111111111111111111111111111111111111", data: "0x" },
                { to: "0x2222222222222222222222222222222222222222", data: "0x" },
              ],
              "atomic-steps",
            ),
          ).rejects.toThrow("test step 1 reverted");

          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(2);
          expect(mockWaitForReceipt).toHaveBeenCalledTimes(2);
        });

        test("passes value parameter in sendTransaction", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x", value: BigInt(1000) }],
            "atomic-steps",
          );

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              value: BigInt(1000),
            }),
          );
        });

        test("estimates gas and applies 20% buffer", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));
          vi.mocked(estimateGas).mockResolvedValueOnce(100000n);

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0xabcd" }],
            "atomic-steps",
          );

          // Estimation runs against our own public RPC, not the wallet provider.
          expect(estimateGas).toHaveBeenCalledWith(mockPublicClient, {
            account: "0x0000000000000000000000000000000000000000",
            to: "0x1111111111111111111111111111111111111111",
            data: "0xabcd",
            value: undefined,
          });

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              gas: 120000n, // 100000 * 1.2
            }),
          );
        });

        test("estimates gas for each call separately", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst").mockResolvedValueOnce("0xsecond");
          mockWaitForReceipt
            .mockResolvedValueOnce(createMockReceipt("success", [], "0xfirst" as Hex))
            .mockResolvedValueOnce(createMockReceipt("success", [], "0xsecond" as Hex));
          vi.mocked(estimateGas).mockResolvedValueOnce(100000n).mockResolvedValueOnce(200000n);

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [
              { to: "0x1111111111111111111111111111111111111111", data: "0xabcd" },
              { to: "0x2222222222222222222222222222222222222222", data: "0xdef0" },
            ],
            "atomic-steps",
          );

          expect(estimateGas).toHaveBeenCalledTimes(2);
          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
              gas: 120000n, // 100000 * 1.2
            }),
          );
          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
              gas: 240000n, // 200000 * 1.2
            }),
          );
        });

        test("continues without gas limit if estimation fails", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));
          vi.mocked(estimateGas).mockRejectedValueOnce(new Error("Gas estimation failed"));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0xabcd" }],
            "atomic-steps",
          );

          expect(estimateGas).toHaveBeenCalled();
          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              to: "0x1111111111111111111111111111111111111111",
              data: "0xabcd",
            }),
          );
          // gas should not be set or be undefined
          const callArgs = vi.mocked(mockClient.sendTransaction).mock.calls[0][0];
          expect(callArgs.gas).toBeUndefined();
        });

        test("passes an explicit nonce fetched from our public RPC", async () => {
          vi.mocked(getTransactionCount).mockResolvedValueOnce(7).mockResolvedValueOnce(8);
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst").mockResolvedValueOnce("0xsecond");
          mockWaitForReceipt
            .mockResolvedValueOnce(createMockReceipt("success", [], "0xfirst" as Hex))
            .mockResolvedValueOnce(createMockReceipt("success", [], "0xsecond" as Hex));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [
              { to: "0x1111111111111111111111111111111111111111", data: "0x" },
              { to: "0x2222222222222222222222222222222222222222", data: "0x" },
            ],
            "atomic-steps",
          );

          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(1, expect.objectContaining({ nonce: 7 }));
          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(2, expect.objectContaining({ nonce: 8 }));
        });

        test("an approval is asked for once more on nonce-too-low, at a refreshed nonce", async () => {
          vi.mocked(getTransactionCount)
            .mockResolvedValueOnce(5) // initial nonce for the only call
            .mockResolvedValueOnce(6); // refreshed nonce after retry
          vi.mocked(mockClient.sendTransaction)
            .mockRejectedValueOnce(new Error("nonce too low"))
            .mockResolvedValueOnce("0xretried");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", [], "0xretried" as Hex));

          const [tx] = await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x095ea7b3" }],
            "atomic-steps",
          );

          expect(tx).toBe("0xretried");
          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(2);
          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(1, expect.objectContaining({ nonce: 5 }));
          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(2, expect.objectContaining({ nonce: 6 }));
        });

        test("rethrows nonce-too-low when refreshed nonce did not advance", async () => {
          vi.mocked(getTransactionCount).mockResolvedValue(5);
          vi.mocked(mockClient.sendTransaction).mockRejectedValueOnce(new Error("nonce too low"));

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x095ea7b3" }],
              "atomic-steps",
            ),
          ).rejects.toThrow("nonce too low");

          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
        });

        test("a payment isn't when nothing shows that the nonce was used by something else", async () => {
          vi.mocked(getTransactionCount).mockResolvedValueOnce(5).mockResolvedValue(6);
          vi.mocked(mockClient.sendTransaction).mockRejectedValue(new Error("nonce too low"));

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
              "atomic-steps",
            ),
          ).rejects.toBeInstanceOf(SendUncertainError);

          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
        });

        test("does not retry on non-nonce errors", async () => {
          vi.mocked(getTransactionCount).mockResolvedValue(5);
          vi.mocked(mockClient.sendTransaction).mockRejectedValueOnce(new Error("user rejected"));

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
              "atomic-steps",
            ),
          ).rejects.toThrow("user rejected");

          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
        });

        test("throws SendCallsError carrying the last broadcast tx hash when waitForReceipt fails", async () => {
          // Simulates the real-world scenario where the wallet successfully
          // broadcasts the swap (we get a hash back) but the RPC poll for the
          // receipt errors out. The caller MUST be able to recover the hash
          // so the verify-before-retry path can reconcile against the chain.
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xbroadcasted");
          mockWaitForReceipt.mockRejectedValueOnce(new Error("RPC poll timed out"));

          let caught: unknown;
          try {
            await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
              "atomic-steps",
            );
          } catch (e) {
            caught = e;
          }

          expect(caught).toBeInstanceOf(SendCallsError);
          expect((caught as SendCallsError).transactionHash).toBe("0xbroadcasted");
          expect((caught as SendCallsError).cause).toBeInstanceOf(Error);
        });

        test("throws SendCallsError with hash when receipt status is reverted", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xreverted");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("reverted", [], "0xreverted" as Hex));

          let caught: unknown;
          try {
            await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
              "atomic-steps",
            );
          } catch (e) {
            caught = e;
          }

          expect(caught).toBeInstanceOf(SendCallsError);
          expect((caught as SendCallsError).transactionHash).toBe("0xreverted");
          expect((caught as SendCallsError).message).toContain("reverted");
        });

        test("returns the replacement hash when viem follows a wallet speed-up", async () => {
          // User sped up the tx from MetaMask. viem's waitForTransactionReceipt
          // follows the replacement (same nonce, higher fees, different signed
          // payload → different hash) and returns the replacement's receipt.
          // sendCalls must surface the replacement's hash so explorer links
          // resolve and the executor's reconcile path probes the right tx.
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xoriginal");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", [], "0xspedup" as Hex));

          const [tx] = await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
            "atomic-steps",
          );

          expect(tx).toBe("0xspedup");
        });

        test("SendCallsError carries the nonce + fees used for the failed broadcast", async () => {
          vi.mocked(getTransactionCount).mockResolvedValueOnce(11);
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xpending");
          mockWaitForReceipt.mockRejectedValueOnce(new Error("RPC poll timed out"));

          let caught: SendCallsError | undefined;
          try {
            await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
              "atomic-steps",
            );
          } catch (e) {
            caught = e as SendCallsError;
          }

          expect(caught).toBeInstanceOf(SendCallsError);
          expect(caught?.transactionHash).toBe("0xpending");
          expect(caught?.nonce).toBe(11);
          // fetchFastFees: bufferedBase 40gwei + priority 2gwei = 42gwei.
          expect(caught?.maxFeePerGas).toBe(42_000_000_000n);
          expect(caught?.maxPriorityFeePerGas).toBe(2_000_000_000n);
        });
      });

      describe("retryHints", () => {
        test("uses hinted nonce and applies max(hint × 2, currentFast × 2) to fees on first call", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xreplaced");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
            "atomic-steps",
            {
              nonce: 42,
              maxFeePerGas: 10000000000n, // 10 gwei, hint × 2 = 20 gwei
              maxPriorityFeePerGas: 500000000n, // 0.5 gwei, hint × 2 = 1 gwei
            },
          );

          // fetchFastFees returns 42gwei / 2gwei (current × 2 = 84gwei / 4gwei).
          // Hint × 2 = 20gwei / 1gwei → current × 2 wins on both fields.
          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              nonce: 42,
              maxFeePerGas: 84_000_000_000n,
              maxPriorityFeePerGas: 4_000_000_000n,
            }),
          );
          // Did not fetch the next nonce — used the hint directly.
          expect(getTransactionCount).not.toHaveBeenCalled();
        });

        test("hinted fee wins when greater than 2× current fast fee", async () => {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xreplaced");
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
            "atomic-steps",
            {
              nonce: 7,
              maxFeePerGas: 80000000000n, // 80 gwei × 2 = 160 gwei (beats current × 2 = 100 gwei)
              maxPriorityFeePerGas: 4000000000n, // 4 gwei × 2 = 8 gwei (beats current × 2 = 5 gwei)
            },
          );

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              nonce: 7,
              maxFeePerGas: 160000000000n,
              maxPriorityFeePerGas: 8000000000n,
            }),
          );
        });

        test("does not auto-refresh on nonce-too-low when retryHints is active", async () => {
          vi.mocked(mockClient.sendTransaction).mockRejectedValueOnce(new Error("nonce too low"));

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
              "test",
              1,
              "0x0000000000000000000000000000000000000000",
              [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
              "atomic-steps",
              { nonce: 3, maxFeePerGas: 10000000000n },
            ),
          ).rejects.toThrow("nonce too low");

          // With hints, we must NOT call getTransactionCount to refresh — the
          // verify-before-retry path handles the case where the original mined.
          expect(getTransactionCount).not.toHaveBeenCalled();
          expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
        });

        test("applies hints only to first call in a multi-call step", async () => {
          vi.mocked(getTransactionCount).mockResolvedValueOnce(99); // second call uses fresh nonce
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfirst").mockResolvedValueOnce("0xsecond");
          mockWaitForReceipt
            .mockResolvedValueOnce(createMockReceipt("success", [], "0xfirst" as Hex))
            .mockResolvedValueOnce(createMockReceipt("success", [], "0xsecond" as Hex));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [
              { to: "0x1111111111111111111111111111111111111111", data: "0x" },
              { to: "0x2222222222222222222222222222222222222222", data: "0x" },
            ],
            "atomic-steps",
            { nonce: 5, maxFeePerGas: 1000000000n },
          );

          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(1, expect.objectContaining({ nonce: 5 }));
          expect(mockClient.sendTransaction).toHaveBeenNthCalledWith(2, expect.objectContaining({ nonce: 99 }));
        });

        test("applies hints in atomic-multicall mode", async () => {
          mockWaitForReceipt.mockResolvedValue(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x3333333333333333333333333333333333333333" as Address,
            [{ to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex }],
            "atomic-multicall",
            { nonce: 17, maxFeePerGas: 10000000000n },
          );

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(expect.objectContaining({ nonce: 17 }));
        });
      });

      describe("value affordability clamp", () => {
        // The node rejects a tx unless balance ≥ value + gasLimit × maxFeePerGas
        // (the worst-case bid, not the expected cost). For max-native sends the
        // value was carved out of the balance against an earlier fee snapshot,
        // so the send-time bid must be capped to what the balance still affords.
        //
        // Numbers with the suite's mocks: estimateGas 100000 → gas 120000;
        // fast fee 42 gwei (40 buffered base + 2 priority); minimum viable fee
        // 22 gwei (20 pending base + 2 priority).
        const SENDER = "0x4444444444444444444444444444444444444444" as Address;
        const VALUE = 10n ** 18n; // 1 ETH
        const CALL = { to: "0x1111111111111111111111111111111111111111" as Address, data: "0x" as Hex, value: VALUE };

        test("caps maxFeePerGas to what the balance affords next to the value", async () => {
          // 0.003 ETH of fee headroom → cap = 3e15 / 120000 = 25 gwei, still
          // above the 22 gwei minimum viable bid.
          mockPublicClient.getBalance.mockResolvedValue(VALUE + 3_000_000_000_000_000n);
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("test", 1, SENDER, [CALL], "atomic-steps");

          expect(mockPublicClient.getBalance).toHaveBeenCalledWith({ address: SENDER });
          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              value: VALUE,
              gas: 120_000n,
              maxFeePerGas: 25_000_000_000n,
              maxPriorityFeePerGas: 2_000_000_000n,
            }),
          );
        });

        test("throws before signing when even the minimum viable fee is unaffordable", async () => {
          // 0.001 ETH headroom → cap ≈ 8.3 gwei < 22 gwei minimum viable: the
          // tx could neither pass the node's balance check at the fast bid nor
          // realistically mine at an affordable one.
          mockPublicClient.getBalance.mockResolvedValue(VALUE + 1_000_000_000_000_000n);

          await expect(
            prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("test", 1, SENDER, [CALL], "atomic-steps"),
          ).rejects.toThrow(/insufficient funds/i);

          expect(mockClient.sendTransaction).not.toHaveBeenCalled();
        });

        test("leaves the fast fee untouched when the balance is ample", async () => {
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("test", 1, SENDER, [CALL], "atomic-steps");

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({ maxFeePerGas: 42_000_000_000n }),
          );
        });

        test("skips the balance read for value-less transactions", async () => {
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            SENDER,
            [{ to: CALL.to, data: "0x" }],
            "atomic-steps",
          );

          expect(mockPublicClient.getBalance).not.toHaveBeenCalled();
        });

        test("clamps the doubled replacement bid on retry", async () => {
          // Retry doubles the bid to 84 gwei; the clamp must run AFTER the
          // doubling so the replacement is still affordable.
          mockPublicClient.getBalance.mockResolvedValue(VALUE + 3_000_000_000_000_000n);
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("test", 1, SENDER, [CALL], "atomic-steps", {
            nonce: 9,
            maxFeePerGas: 42_000_000_000n,
            maxPriorityFeePerGas: 2_000_000_000n,
          });

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({ nonce: 9, maxFeePerGas: 25_000_000_000n, maxPriorityFeePerGas: 4_000_000_000n }),
          );
        });

        test("proceeds with unclamped fees when the balance read fails", async () => {
          mockPublicClient.getBalance.mockRejectedValue(new Error("rpc down"));
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", []));

          await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("test", 1, SENDER, [CALL], "atomic-steps");

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({ maxFeePerGas: 42_000_000_000n }),
          );
        });
      });
    });

    describe("attempt hooks", () => {
      const FROM = "0x1111111111111111111111111111111111111111" as Address;
      const call = (data: Hex) => ({ to: "0x2222222222222222222222222222222222222222" as Address, data, value: 0n });

      test("the gate is asked with the nonce before the wallet is asked", async () => {
        const order: string[] = [];
        vi.mocked(getTransactionCount).mockResolvedValue(7);
        vi.mocked(mockClient.sendTransaction).mockImplementation(async () => {
          order.push("wallet");
          return "0xhash";
        });
        mockWaitForReceipt.mockResolvedValue(createMockReceipt("success"));
        const onAsk = vi.fn(() => void order.push("before"));

        const gate = newGate({ onAsk, onSent: () => void order.push("sent") });
        await prepareSendCalls(mockClient, gate, mockWaitForReceipt)("t", 1, FROM, [call("0x01")], "atomic-steps");

        expect(order).toEqual(["before", "wallet", "sent"]);
        expect(onAsk).toHaveBeenCalledWith(expect.objectContaining({ nonce: 7, from: FROM }));
      });

      test("approve + burn: onSent isFinalCall is false, then true", async () => {
        vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xapprove").mockResolvedValueOnce("0xburn");
        mockWaitForReceipt.mockResolvedValue(createMockReceipt("success"));
        const onSent = vi.fn();

        const calls = [call("0x01"), call("0x02")];
        await prepareSendCalls(mockClient, newGate({ onSent }), mockWaitForReceipt)("burn", 1, FROM, calls);

        expect(onSent.mock.calls.map(([a]) => [a.hash, a.isFinalCall])).toEqual([
          ["0xapprove", false],
          ["0xburn", true],
        ]);
        expect(onSent.mock.calls[0][0]).toMatchObject({
          maxFeePerGas: 42_000_000_000n,
          maxPriorityFeePerGas: 2_000_000_000n,
        });
      });

      test.each(["atomic-steps", "atomic-multicall"] as const)(
        "onSent fires before the receipt arrives (%s)",
        async (mode) => {
          mockWaitForReceipt.mockReturnValue(new Promise(() => {}));
          const onSent = vi.fn();

          void prepareSendCalls(mockClient, newGate({ onSent }), mockWaitForReceipt)(
            "t",
            1,
            FROM,
            [call("0x01")],
            mode,
          );

          await vi.waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
          expect(onSent.mock.calls[0][0]).toMatchObject({ hash: "0xmocktxhash", isFinalCall: true });
        },
      );

      test.each([
        [
          "code 4001",
          Object.assign(new Error("MetaMask Tx Signature: User denied transaction signature."), { code: 4001 }),
        ],
        ["viem's wrapped rejection", new Error("failed", { cause: new UserRejectedRequestError(new Error("no")) })],
      ])("onNotSent fires when the user rejects: %s", async (_name, error) => {
        vi.mocked(mockClient.sendTransaction).mockRejectedValue(error);
        const hooks = { onSent: vi.fn(), onNotSent: vi.fn() };

        await expect(
          prepareSendCalls(mockClient, newGate(hooks), mockWaitForReceipt)("t", 1, FROM, [call("0x01")]),
        ).rejects.toThrow();

        expect(hooks.onNotSent).toHaveBeenCalledTimes(1);
        expect(hooks.onSent).not.toHaveBeenCalled();
      });

      test.each(["request timed out", "Internal JSON-RPC error.", "insufficient funds", "already known"])(
        "onNotSent stays silent when the wallet only says: %s",
        async (message) => {
          vi.mocked(mockClient.sendTransaction).mockRejectedValue(new Error(message));
          const onNotSent = vi.fn();

          await expect(
            prepareSendCalls(mockClient, newGate({ onNotSent }), mockWaitForReceipt)("t", 1, FROM, [call("0x01")]),
          ).rejects.toThrow();

          expect(onNotSent).not.toHaveBeenCalled();
        },
      );

      test.each([
        ["a plain error", new Error("already known")],
        ["viem's NonceTooLowError", new NonceTooLowError({ cause: new BaseError("already known"), nonce: 5 })],
      ])("'already known' is never sent again at the next nonce: %s", async (_name, error) => {
        vi.mocked(getTransactionCount).mockResolvedValueOnce(5).mockResolvedValue(6);
        vi.mocked(mockClient.sendTransaction).mockRejectedValue(error);

        await expect(
          prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("t", 1, FROM, [call("0x01")]),
        ).rejects.toThrow();

        expect(mockClient.sendTransaction).toHaveBeenCalledTimes(1);
      });

      test("a retry without known fees bids twice the current fee, never zero", async () => {
        mockWaitForReceipt.mockResolvedValue(createMockReceipt("success"));

        await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("t", 1, FROM, [call("0x01")], undefined, {
          nonce: 9,
          maxFeePerGas: 0n,
        });
        mockPublicClient.getBlock.mockRejectedValueOnce(new Error("down"));
        mockPublicClient.getGasPrice.mockRejectedValueOnce(new Error("down"));
        await prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)("t", 1, FROM, [call("0x01")], undefined, {
          nonce: 9,
          maxFeePerGas: 0n,
        });

        const sent = vi.mocked(mockClient.sendTransaction).mock.calls.map(([tx]) => tx);
        expect(sent[0]).toMatchObject({ nonce: 9, maxFeePerGas: 84_000_000_000n });
        expect(sent[1]).toMatchObject({ nonce: 9, maxFeePerGas: undefined });
      });
    });

    describe("multicall modes", () => {
      describe("atomic-multicall", () => {
        test("executes all calls successfully via Multicall3", async () => {
          const mockLogs = [
            {
              address: "0x1111111111111111111111111111111111111111" as Address,
              data: "0xdata1" as Hex,
              topics: ["0xtopic1" as Hex],
            },
            {
              address: "0x2222222222222222222222222222222222222222" as Address,
              data: "0xdata2" as Hex,
              topics: ["0xtopic2" as Hex],
            },
          ];
          mockWaitForReceipt.mockResolvedValue(createMockReceipt("success", mockLogs));

          const sendCalls = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);

          const calls = [
            { to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex },
            { to: "0x2222222222222222222222222222222222222222" as Address, data: "0xcalldata2" as Hex },
          ];

          const [txHash, logs] = await sendCalls(
            "test-tx",
            1,
            "0x3333333333333333333333333333333333333333" as Address,
            calls,
            "atomic-multicall",
          );

          expect(txHash).toBe("0xmocktxhash");
          expect(logs).toHaveLength(1);
          expect(logs[0]).toEqual(mockLogs);
          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              to: "0xcA11bde05977b3631167028862bE2a173976CA11",
              data: expect.any(String),
            }),
          );
        });

        test("throws when transaction reverts", async () => {
          mockWaitForReceipt.mockResolvedValue(createMockReceipt("reverted"));

          const sendCalls = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);

          const calls = [{ to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex }];

          await expect(
            sendCalls("test-tx", 1, "0x3333333333333333333333333333333333333333" as Address, calls, "atomic-multicall"),
          ).rejects.toThrow("test-tx transaction reverted");
        });

        test("switches to correct chain", async () => {
          mockWaitForReceipt.mockResolvedValue(createMockReceipt("success", []));

          const sendCalls = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);

          const calls = [{ to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex }];

          await sendCalls(
            "test-tx",
            10,
            "0x3333333333333333333333333333333333333333" as Address,
            calls,
            "atomic-multicall",
          );

          expect(mockClient.switchChain).toHaveBeenCalledWith({ id: 10 });
        });

        test("estimates gas with 20% buffer for multicall transaction", async () => {
          mockWaitForReceipt.mockResolvedValue(createMockReceipt("success", []));
          vi.mocked(estimateGas).mockResolvedValueOnce(300000n);

          const sendCalls = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);

          const calls = [
            { to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex },
            { to: "0x2222222222222222222222222222222222222222" as Address, data: "0xcalldata2" as Hex },
          ];

          await sendCalls(
            "test-tx",
            1,
            "0x3333333333333333333333333333333333333333" as Address,
            calls,
            "atomic-multicall",
          );

          // Estimation runs against our own public RPC, not the wallet provider.
          expect(estimateGas).toHaveBeenCalledWith(
            mockPublicClient,
            expect.objectContaining({
              account: "0x3333333333333333333333333333333333333333",
              to: "0xcA11bde05977b3631167028862bE2a173976CA11",
              data: expect.any(String),
            }),
          );

          expect(mockClient.sendTransaction).toHaveBeenCalledWith(
            expect.objectContaining({
              gas: 360000n, // 300000 * 1.2
            }),
          );
        });

        test("continues without gas limit if estimation fails", async () => {
          mockWaitForReceipt.mockResolvedValue(createMockReceipt("success", []));
          vi.mocked(estimateGas).mockRejectedValueOnce(new Error("Gas estimation failed"));

          const sendCalls = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);

          const calls = [{ to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex }];

          await sendCalls(
            "test-tx",
            1,
            "0x3333333333333333333333333333333333333333" as Address,
            calls,
            "atomic-multicall",
          );

          expect(estimateGas).toHaveBeenCalled();
          expect(mockClient.sendTransaction).toHaveBeenCalled();

          const callArgs = vi.mocked(mockClient.sendTransaction).mock.calls[0][0];
          expect(callArgs.gas).toBeUndefined();
        });

        test.each([
          [
            "its data has the reason",
            encodeErrorResult({ abi: ERROR_STRING, args: ["GS020"] }),
            /would revert: GS020$/,
          ],
          ["its data can't be read", "0x12345678", /would revert: execution reverted$/],
          ["it has no data", undefined, /would revert: execution reverted$/],
        ])("a revert without a reason in its text: %s", async (_name, data, expected) => {
          const cause = new RpcRequestError({
            body: {},
            url: "",
            error: { code: 3, message: "execution reverted", data },
          });
          const revert = new ExecutionRevertedError({ cause, message: "execution reverted" });
          vi.mocked(estimateGas).mockRejectedValueOnce(revert);
          const to = "0x1111111111111111111111111111111111111111" as Address;
          const send = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);
          await expect(send("test-tx", 1, to, [{ to, data: "0x" }], "atomic-steps")).rejects.toThrow(expected);
        });

        test("aborts without sending when estimation says the tx would revert", async () => {
          // viem wraps eth_estimateGas reverts as EstimateGasExecutionError →
          // ExecutionRevertedError; the send path must abort with the revert
          // reason instead of submitting a gasless, guaranteed-to-revert tx.
          const revert = new ExecutionRevertedError({
            cause: new BaseError("execution reverted"),
            message: "execution reverted: Slippage Limit Exceeded",
          });
          vi.mocked(estimateGas).mockRejectedValueOnce(revert);

          const sendCalls = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt);

          const calls = [{ to: "0x1111111111111111111111111111111111111111" as Address, data: "0xcalldata1" as Hex }];

          await expect(
            sendCalls("test-tx", 1, "0x3333333333333333333333333333333333333333" as Address, calls, "atomic-multicall"),
          ).rejects.toThrow(/Transaction would revert: .*Slippage Limit Exceeded/);

          expect(mockClient.sendTransaction).not.toHaveBeenCalled();
        });
      });
    });

    describe("mempool watchdog", () => {
      // These tests drive the 60s watchdog with fake timers. They use the
      // atomic-steps path because it's the simplest single-tx code path.
      beforeEach(() => {
        vi.useFakeTimers();
      });

      // Use afterEach via a beforeEach pattern — vitest resets after each test.
      // Restore real timers in a finalizer per test to avoid bleeding into
      // sibling describes.

      test("rejects with TransactionNotBroadcastError when public RPC never sees the tx", async () => {
        try {
          vi.mocked(getTransactionCount).mockResolvedValueOnce(23);
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xneverseen");
          // Public RPC always reports the tx as missing.
          mockPublicClient.getTransaction.mockReset();
          mockPublicClient.getTransaction.mockResolvedValue(null);
          // Receipt promise never resolves on its own — watchdog must win.
          mockWaitForReceipt.mockReturnValueOnce(new Promise(() => {}));

          const sendPromise = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
            "atomic-steps",
          );

          // Attach an early handler so the rejection (which fires during timer
          // advancement below) isn't briefly flagged as unhandled by Node.
          const caughtP: Promise<unknown> = sendPromise.then(
            () => new Error("expected sendCalls to reject but it resolved"),
            (e) => e,
          );

          // Drain the 60s watchdog window plus a little slack for poll ticks.
          await vi.advanceTimersByTimeAsync(61_000);

          const caught = await caughtP;

          expect(caught).toBeInstanceOf(SendCallsError);
          expect(caught).toBeInstanceOf(TransactionNotBroadcastError);
          expect((caught as TransactionNotBroadcastError).transactionHash).toBe("0xneverseen");
          // Carries the nonce + fees of the failed submission so the retry
          // path can replace it.
          expect((caught as TransactionNotBroadcastError).nonce).toBe(23);
          expect((caught as TransactionNotBroadcastError).maxFeePerGas).toBe(42_000_000_000n);
          expect((caught as TransactionNotBroadcastError).maxPriorityFeePerGas).toBe(2_000_000_000n);
          expect(mockPublicClient.getTransaction).toHaveBeenCalledWith({ hash: "0xneverseen" });
        } finally {
          vi.useRealTimers();
        }
      });

      test("returns receipt normally when public RPC sees the tx during polling", async () => {
        try {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xvisible");
          // First two polls miss, then the tx becomes visible.
          mockPublicClient.getTransaction.mockReset();
          mockPublicClient.getTransaction
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValue({ hash: "0xvisible" });
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", [], "0xvisible" as Hex));

          const sendPromise = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
            "atomic-steps",
          );

          await vi.advanceTimersByTimeAsync(15_000);
          const [tx] = await sendPromise;

          expect(tx).toBe("0xvisible");
        } finally {
          vi.useRealTimers();
        }
      });

      test("returns receipt normally when receipt resolves before watchdog deadline", async () => {
        try {
          vi.mocked(mockClient.sendTransaction).mockResolvedValueOnce("0xfast");
          // Even if mempool never reports the tx, a fast receipt wins the race.
          mockPublicClient.getTransaction.mockReset();
          mockPublicClient.getTransaction.mockResolvedValue(null);
          mockWaitForReceipt.mockResolvedValueOnce(createMockReceipt("success", [], "0xfast" as Hex));

          const sendPromise = prepareSendCalls(mockClient, newGate(), mockWaitForReceipt)(
            "test",
            1,
            "0x0000000000000000000000000000000000000000",
            [{ to: "0x1111111111111111111111111111111111111111", data: "0x" }],
            "atomic-steps",
          );

          await vi.advanceTimersByTimeAsync(1_000);
          const [tx] = await sendPromise;

          expect(tx).toBe("0xfast");
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });
});
