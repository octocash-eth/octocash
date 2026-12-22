// @vitest-environment node
import type { Address, Hex, PublicClient } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { makeToken, USDC_ETHEREUM, WALLET } from "../../test/test-helpers";
import type { Attestation } from "./cctp";

// Mock the public-client module
vi.mock("./public-client", () => ({
  getPublicClient: vi.fn(() => ({
    multicall: vi.fn(),
    readContract: vi.fn().mockResolvedValue(0n), // Default: no allowance
  })),
}));

// Mock external dependencies BEFORE imports
vi.mock("viem", async () => {
  const actual = await vi.importActual<typeof import("viem")>("viem");
  return {
    ...actual,
    encodeFunctionData: vi.fn((config) => {
      // Return a simple mock based on function name
      return `0x${config.functionName}_encoded` as Hex;
    }),
  };
});

// Mock data imports
vi.mock("~/data/cctp-contracts", () => ({
  chainIdToDomain: {
    1: 0, // Ethereum
    137: 7, // Polygon
    10: 2, // Optimism
    42161: 3, // Arbitrum
    8453: 6, // Base
  },
  messageTransmitter: {
    1: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
    137: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
    10: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
  },
  tokenAddresses: {
    1: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    137: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    10: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  },
  tokenMessenger: {
    1: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
    137: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
    10: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
  },
}));

vi.mock("~/data/supported-chains", () => ({
  chains: {
    1: {
      id: 1,
      name: "Ethereum",
      contracts: {
        multicall3: {
          address: "0xcA11bde05977b3631167028862bE2a173976CA11",
        },
      },
    },
    137: {
      id: 137,
      name: "Polygon",
      contracts: {
        multicall3: {
          address: "0xcA11bde05977b3631167028862bE2a173976CA11",
        },
      },
    },
    10: {
      id: 10,
      name: "Optimism",
      contracts: {
        multicall3: {
          address: "0xcA11bde05977b3631167028862bE2a173976CA11",
        },
      },
    },
    42161: {
      id: 42161,
      name: "Arbitrum",
      contracts: {
        multicall3: {
          address: "0xcA11bde05977b3631167028862bE2a173976CA11",
        },
      },
    },
  },
  transports: {
    1: {},
    137: {},
    10: {},
    42161: {},
  },
}));

import {
  _clearFeeCacheForTests,
  AttestationTimeoutError,
  executeCCTPBurn,
  executeCCTPMint,
  getBridgeFee,
  getMintUsdcCalls,
  retrieveAttestations,
} from "./cctp";
import { getPublicClient } from "./public-client";

/** Mock Circle's fee endpoint to return a fixed bps for fast/standard. */
const mockCircleFeeApi = (fastBps = 1, standardBps = 0) => {
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes("/v2/burn/USDC/fees/")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { finalityThreshold: 1000, minimumFee: fastBps },
            { finalityThreshold: 2000, minimumFee: standardBps },
          ],
        }),
      } as Response);
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
};

describe("cctp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _clearFeeCacheForTests();
    // Reset fetch mock
    global.fetch = vi.fn();
  });

  describe("getBridgeFee", () => {
    test("returns 0 when source and destination chains match", async () => {
      const fee = await getBridgeFee(1_000_000n, 1, 1);
      expect(fee).toBe(0n);
    });

    test("applies the bps fee from Circle's fee endpoint", async () => {
      mockCircleFeeApi(1 /* 0.01% */);
      const fee = await getBridgeFee(1_000_000n, 1, 137);
      // 1_000_000 * 1 / 10000 = 100
      expect(fee).toBe(100n);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining("/v2/burn/USDC/fees/0/7"));
    });

    test("handles fractional bps from Circle's API", async () => {
      // Circle occasionally returns a non-integer minimumFee. Regression for
      // "1.3 can't be converted to BigInt because it isn't an integer".
      mockCircleFeeApi(1.3);
      const fee = await getBridgeFee(1_000_000n, 1, 137);
      // 1_000_000 * 1.3 / 10000 = 130
      expect(fee).toBe(130n);
    });

    test("caches per-route within the TTL", async () => {
      mockCircleFeeApi(2);
      await getBridgeFee(1_000_000n, 10, 42161);
      await getBridgeFee(2_000_000n, 10, 42161);
      // Only the first call should have hit the API
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test("throws when Circle returns a non-OK response", async () => {
      global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 502 } as Response);
      await expect(getBridgeFee(1_000_000n, 1, 137)).rejects.toThrow(/Failed to fetch CCTP fee/);
    });
  });

  describe("executeCCTPBurn", () => {
    test("executes burn successfully with approve and depositForBurn calls when no allowance", async () => {
      mockCircleFeeApi();
      const tokenIn = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET }); // 1 USDC on Ethereum
      const tokenOut = makeToken(USDC_ETHEREUM, 0n, 137, { walletAddress: WALLET }); // Polygon

      const mockPublicClient = {
        readContract: vi.fn().mockResolvedValue(0n), // No allowance
        multicall: vi.fn(),
      };
      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient as unknown as PublicClient);

      const mockSendCalls = vi.fn().mockResolvedValue(["0xburnhash", []]);

      const [txHash, chainId] = await executeCCTPBurn(tokenIn, tokenOut, mockSendCalls);

      expect(txHash).toBe("0xburnhash");
      expect(chainId).toBe(1);
      expect(mockSendCalls).toHaveBeenCalledWith("burn", 1, WALLET, expect.any(Array), "atomic-steps", undefined);
      expect(mockSendCalls).toHaveBeenCalledTimes(1);

      // Verify the calls structure
      const calls = mockSendCalls.mock.calls[0][3];
      expect(calls).toHaveLength(2); // approve + depositForBurn
      expect(calls[0].to).toBe("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"); // USDC token
      expect(calls[1].to).toBe("0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d"); // Token Messenger
    });

    test("throws error when source and destination chains are the same", async () => {
      const tokenIn = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET });
      const tokenOut = makeToken(USDC_ETHEREUM, 0n, 1, { walletAddress: WALLET }); // Same chain

      const mockSendCalls = vi.fn();

      await expect(executeCCTPBurn(tokenIn, tokenOut, mockSendCalls)).rejects.toThrow(
        "Token is already on the destination chain",
      );
      expect(mockSendCalls).not.toHaveBeenCalled();
    });

    test("correctly pads destination address for EVM chains", async () => {
      mockCircleFeeApi();
      const tokenIn = makeToken(USDC_ETHEREUM, 500000n, 10, { walletAddress: WALLET });
      const tokenOut = makeToken(USDC_ETHEREUM, 0n, 42161, { walletAddress: "0xabcd" as `0x${string}` }); // Short address to test padding

      const mockSendCalls = vi.fn().mockResolvedValue(["0xhash", []]);

      await executeCCTPBurn(tokenIn, tokenOut, mockSendCalls);

      expect(mockSendCalls).toHaveBeenCalledWith("burn", 10, WALLET, expect.any(Array), "atomic-steps", undefined);
    });

    test("skips approval when sufficient allowance already exists", async () => {
      mockCircleFeeApi();
      const tokenIn = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET });
      const tokenOut = makeToken(USDC_ETHEREUM, 0n, 137, { walletAddress: WALLET });

      const mockPublicClient = {
        readContract: vi.fn().mockResolvedValue(tokenIn.amount), // Sufficient allowance
        multicall: vi.fn(),
      };
      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient as unknown as PublicClient);

      const mockSendCalls = vi.fn().mockResolvedValue(["0xburnhash", []]);

      const [txHash, chainId] = await executeCCTPBurn(tokenIn, tokenOut, mockSendCalls);

      expect(txHash).toBe("0xburnhash");
      expect(chainId).toBe(1);

      // Verify the calls structure - should only have depositForBurn, no approve
      const calls = mockSendCalls.mock.calls[0][3];
      expect(calls).toHaveLength(1); // Only depositForBurn
      expect(calls[0].to).toBe("0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d"); // Token Messenger

      // Verify allowance was checked
      expect(mockPublicClient.readContract).toHaveBeenCalledWith({
        address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        abi: expect.any(Array),
        functionName: "allowance",
        args: [WALLET, "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d"],
      });
    });

    test("includes approval when allowance is insufficient", async () => {
      mockCircleFeeApi();
      const tokenIn = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET });
      const tokenOut = makeToken(USDC_ETHEREUM, 0n, 137, { walletAddress: WALLET });

      const mockPublicClient = {
        readContract: vi.fn().mockResolvedValue(500000n), // Insufficient allowance
        multicall: vi.fn(),
      };
      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient as unknown as PublicClient);

      const mockSendCalls = vi.fn().mockResolvedValue(["0xburnhash", []]);

      await executeCCTPBurn(tokenIn, tokenOut, mockSendCalls);

      // Verify the calls structure - should have both approve and depositForBurn
      const calls = mockSendCalls.mock.calls[0][3];
      expect(calls).toHaveLength(2); // approve + depositForBurn
      expect(calls[0].to).toBe("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"); // USDC token
      expect(calls[1].to).toBe("0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d"); // Token Messenger
    });
  });

  describe("retrieveAttestations", () => {
    test("retrieves attestation successfully on first attempt", async () => {
      const mockAttestation: Attestation = {
        message: "0xmessage",
        attestation: "0xattestation",
        status: "complete",
        decodedMessage: {
          nonce: "0xnonce1",
          destinationDomain: "7",
          decodedMessageBody: {
            amount: "1000000",
            feeExecuted: "0",
          },
        },
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ messages: [mockAttestation] }),
      } as Response);

      const result = await retrieveAttestations([["0xtxhash", 1]]);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(mockAttestation);
      expect(global.fetch).toHaveBeenCalledWith("https://iris-api.circle.com/v2/messages/0?transactionHash=0xtxhash", {
        signal: undefined,
      });
    });

    test("retrieves multiple attestations sequentially", async () => {
      const mockAttestation1: Attestation = {
        message: "0xmessage1",
        attestation: "0xattestation1",
        status: "complete",
        decodedMessage: {
          nonce: "0xnonce1",
          destinationDomain: "7",
          decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
        },
      };

      const mockAttestation2: Attestation = {
        message: "0xmessage2",
        attestation: "0xattestation2",
        status: "complete",
        decodedMessage: {
          nonce: "0xnonce2",
          destinationDomain: "2",
          decodedMessageBody: { amount: "2000000", feeExecuted: "0" },
        },
      };

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ messages: [mockAttestation1] }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ messages: [mockAttestation2] }),
        } as Response);

      const result = await retrieveAttestations([
        ["0xtxhash1", 1],
        ["0xtxhash2", 137],
      ]);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual(mockAttestation1);
      expect(result[1]).toEqual(mockAttestation2);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    test("reports (received, total) progress as each attestation resolves", async () => {
      const mk = (n: string): Attestation => ({
        message: `0xmessage${n}`,
        attestation: `0xattestation${n}`,
        status: "complete",
        decodedMessage: {
          nonce: `0xnonce${n}`,
          destinationDomain: "7",
          decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
        },
      });

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ messages: [mk("1")] }) } as Response)
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ messages: [mk("2")] }) } as Response);

      const onProgress = vi.fn();
      await retrieveAttestations(
        [
          ["0xtxhash1", 1],
          ["0xtxhash2", 137],
        ],
        undefined,
        onProgress,
      );

      expect(onProgress.mock.calls).toEqual([
        [0, 2],
        [1, 2],
        [2, 2],
      ]);
    });

    test("retries on 404 and succeeds on second attempt", async () => {
      vi.useFakeTimers();

      const mockAttestation: Attestation = {
        message: "0xmessage",
        attestation: "0xattestation",
        status: "complete",
        decodedMessage: {
          nonce: "0xnonce1",
          destinationDomain: "7",
          decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
        },
      };

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ messages: [mockAttestation] }),
        } as Response);

      const promise = retrieveAttestations([["0xtxhash", 1]]);

      // Fast-forward through first retry delay
      await vi.advanceTimersByTimeAsync(5000);

      const result = await promise;

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(mockAttestation);
      expect(global.fetch).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    test("retries when attestation status is not complete", async () => {
      vi.useFakeTimers();

      const mockAttestationPending: Attestation = {
        message: "0xmessage",
        attestation: "0xattestation",
        status: "pending_confirmations",
        decodedMessage: {
          nonce: "0xnonce1",
          destinationDomain: "7",
          decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
        },
      };

      const mockAttestationComplete: Attestation = {
        ...mockAttestationPending,
        status: "complete",
      };

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ messages: [mockAttestationPending] }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ messages: [mockAttestationComplete] }),
        } as Response);

      const promise = retrieveAttestations([["0xtxhash", 1]]);

      // Fast-forward through retry delay
      await vi.advanceTimersByTimeAsync(5000);

      const result = await promise;

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe("complete");
      expect(global.fetch).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    test("throws error on non-404 API error", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
      } as Response);

      await expect(retrieveAttestations([["0xtxhash", 1]])).rejects.toThrow("Attestation retrieval failed");
    });

    test("throws error on fetch exception", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

      await expect(retrieveAttestations([["0xtxhash", 1]])).rejects.toThrow("Attestation retrieval failed");
    });

    test("times out with AttestationTimeoutError if attestation never completes", async () => {
      vi.useFakeTimers();

      const pending: Attestation = {
        message: "0xmessage",
        attestation: "0xattestation",
        status: "pending_confirmations",
        decodedMessage: {
          nonce: "0xnonce1",
          destinationDomain: "7",
          decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
        },
      };

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ messages: [pending] }),
      } as Response);

      const promise = retrieveAttestations([["0xtxhash", 1]]);
      // Catch the rejection eagerly so node doesn't see it as unhandled while
      // we advance fake timers below.
      const expectation = expect(promise).rejects.toBeInstanceOf(AttestationTimeoutError);

      // Push past the 20-minute deadline
      await vi.advanceTimersByTimeAsync(21 * 60 * 1000);

      await expectation;
      vi.useRealTimers();
    });

    test("aborting the signal mid-poll rejects with AbortError without further fetches", async () => {
      // The manual-claim dialog's Cancel button wires an AbortController.signal
      // through here. Aborting must:
      //   - reject the in-flight or next-pending request promptly,
      //   - skip the 5s inter-poll wait so the user doesn't sit on a closing
      //     dialog while the timer drains, and
      //   - surface the cancellation as AbortError so callers can suppress it
      //     instead of mapping it to "Attestation retrieval failed".
      vi.useFakeTimers();

      const pending: Attestation = {
        message: "0xmessage",
        attestation: "0xattestation",
        status: "pending_confirmations",
        decodedMessage: {
          nonce: "0xnonce1",
          destinationDomain: "7",
          decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
        },
      };

      // First response is "still pending" — the poll will sleep for 5s before
      // the next iteration. We abort during that sleep.
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ messages: [pending] }),
      } as Response);

      const controller = new AbortController();
      const promise = retrieveAttestations([["0xtxhash", 1]], controller.signal);
      // Attach rejection handler before aborting to avoid unhandled-rejection noise.
      const caught = promise.catch((e) => e);

      // Let the first fetch resolve and the sleep start.
      await vi.advanceTimersByTimeAsync(0);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      controller.abort();

      const err = (await caught) as Error;
      expect(err.name).toBe("AbortError");
      // Crucially: no further fetch attempts after abort.
      expect(global.fetch).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });

    test("pre-aborted signal short-circuits before any fetch", async () => {
      const controller = new AbortController();
      controller.abort();
      global.fetch = vi.fn();

      const err = (await retrieveAttestations([["0xtxhash", 1]], controller.signal).catch((e) => e)) as Error;
      expect(err.name).toBe("AbortError");
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test("fetch's own AbortError propagates as AbortError, not 'retrieval failed'", async () => {
      // When the in-flight fetch is the one observing the abort, fetch itself
      // throws DOMException("AbortError"). The catch-all in retrieveAttestation
      // must let it through rather than wrap it into the generic error.
      global.fetch = vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError"));

      const controller = new AbortController();
      const promise = retrieveAttestations([["0xtxhash", 1]], controller.signal);
      const err = (await promise.catch((e) => e)) as Error;
      expect(err.name).toBe("AbortError");
    });
  });

  describe("getMintUsdcCalls", () => {
    test("returns mint calls for unused nonces", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage1",
          attestation: "0xattestation1",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
        {
          message: "0xmessage2",
          attestation: "0xattestation2",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce2",
            destinationDomain: "0",
            decodedMessageBody: { amount: "2000000", feeExecuted: "0" },
          },
        },
      ];

      const mockPublicClient = {
        multicall: vi.fn().mockResolvedValue([{ result: 0n }, { result: 0n }]),
      } as unknown as PublicClient;

      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient);

      const calls = await getMintUsdcCalls(1, mockAttestations);

      expect(calls).toHaveLength(2);
      expect(calls[0].to).toBe("0x81D40F21F12A8F0E3252Bccb954D722d4c464B64");
      expect(calls[1].to).toBe("0x81D40F21F12A8F0E3252Bccb954D722d4c464B64");
      expect(mockPublicClient.multicall).toHaveBeenCalledTimes(1);
    });

    test("filters out already used nonces", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage1",
          attestation: "0xattestation1",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
        {
          message: "0xmessage2",
          attestation: "0xattestation2",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce2",
            destinationDomain: "0",
            decodedMessageBody: { amount: "2000000", feeExecuted: "0" },
          },
        },
      ];

      const mockPublicClient = {
        multicall: vi.fn().mockResolvedValue([
          { result: 1n }, // Used
          { result: 0n }, // Unused
        ]),
      } as unknown as PublicClient;

      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient);

      const calls = await getMintUsdcCalls(1, mockAttestations);

      expect(calls).toHaveLength(1);
      expect(calls[0].data).toContain("receiveMessage");
    });

    test("returns empty array when all nonces are used", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage1",
          attestation: "0xattestation1",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
      ];

      const mockPublicClient = {
        multicall: vi.fn().mockResolvedValue([{ result: 1n }]),
      } as unknown as PublicClient;

      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient);

      const calls = await getMintUsdcCalls(1, mockAttestations);

      expect(calls).toHaveLength(0);
    });

    test("throws error for unsupported chain", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage1",
          attestation: "0xattestation1",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
      ];

      await expect(getMintUsdcCalls(999, mockAttestations)).rejects.toThrow("Chain 999 not supported");
    });
  });

  describe("executeCCTPMint", () => {
    test("executes mint successfully with valid attestations", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage",
          attestation: "0xattestation",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
      ];

      const tokenOut = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET });

      const mockPublicClient = {
        multicall: vi.fn().mockResolvedValue([{ result: 0n }]),
      } as unknown as PublicClient;

      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient);

      const mockSendCalls = vi.fn().mockResolvedValue([
        "0xminthash",
        [
          [
            {
              address: "0x123" as Address,
              data: "0xdata" as Hex,
              topics: ["0xtopic" as Hex],
            },
          ],
        ],
      ]);

      const [txHash, logs] = await executeCCTPMint(mockAttestations, tokenOut, mockSendCalls);

      expect(txHash).toBe("0xminthash");
      expect(logs).toHaveLength(1);
      expect(logs[0]).toHaveLength(1);
      expect(mockSendCalls).toHaveBeenCalledWith("mint", 1, WALLET, expect.any(Array), "atomic-multicall", undefined);
    });

    test("throws error when no attestations provided", async () => {
      const tokenOut = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET });

      const mockSendCalls = vi.fn();

      await expect(executeCCTPMint([], tokenOut, mockSendCalls)).rejects.toThrow("No attestations");
      expect(mockSendCalls).not.toHaveBeenCalled();
    });

    test("returns empty result and warns when all nonces are already used", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage",
          attestation: "0xattestation",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
      ];

      const tokenOut = makeToken(USDC_ETHEREUM, 1000000n, 1, { walletAddress: WALLET });

      const mockPublicClient = {
        multicall: vi.fn().mockResolvedValue([{ result: 1n }]), // Nonce already used
      } as unknown as PublicClient;

      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient);

      const mockSendCalls = vi.fn();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const [txHash, logs] = await executeCCTPMint(mockAttestations, tokenOut, mockSendCalls);

      expect(txHash).toBe("");
      expect(logs).toEqual([]);
      expect(mockSendCalls).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith("CCTP mint skipped: all 1 nonce(s) already used on chain 1");

      warnSpy.mockRestore();
    });

    test("handles multiple attestations with mixed used/unused nonces", async () => {
      const mockAttestations: Attestation[] = [
        {
          message: "0xmessage1",
          attestation: "0xattestation1",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce1",
            destinationDomain: "0",
            decodedMessageBody: { amount: "1000000", feeExecuted: "0" },
          },
        },
        {
          message: "0xmessage2",
          attestation: "0xattestation2",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce2",
            destinationDomain: "0",
            decodedMessageBody: { amount: "2000000", feeExecuted: "0" },
          },
        },
        {
          message: "0xmessage3",
          attestation: "0xattestation3",
          status: "complete",
          decodedMessage: {
            nonce: "0xnonce3",
            destinationDomain: "0",
            decodedMessageBody: { amount: "3000000", feeExecuted: "0" },
          },
        },
      ];

      const tokenOut = makeToken(USDC_ETHEREUM, 6000000n, 1, { walletAddress: WALLET });

      const mockPublicClient = {
        multicall: vi.fn().mockResolvedValue([
          { result: 1n }, // Used
          { result: 0n }, // Unused
          { result: 1n }, // Used
        ]),
      } as unknown as PublicClient;

      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient);

      const mockSendCalls = vi.fn().mockResolvedValue(["0xminthash", [[]]]);

      const [txHash, _logs] = await executeCCTPMint(mockAttestations, tokenOut, mockSendCalls);

      expect(txHash).toBe("0xminthash");
      expect(mockSendCalls).toHaveBeenCalledWith("mint", 1, WALLET, expect.any(Array), "atomic-multicall", undefined);

      // Verify only one call was made (for the unused nonce)
      const calls = mockSendCalls.mock.calls[0][3];
      expect(calls).toHaveLength(1);
    });
  });

  describe("edge cases and integration", () => {
    test("executeCCTPBurn handles large amounts correctly", async () => {
      mockCircleFeeApi();
      const tokenIn = makeToken(USDC_ETHEREUM, 999999999999999n, 1, { walletAddress: WALLET }); // Very large amount
      const tokenOut = makeToken(USDC_ETHEREUM, 0n, 137, { walletAddress: WALLET });

      const mockPublicClient = {
        readContract: vi.fn().mockResolvedValue(0n), // No allowance
        multicall: vi.fn(),
      };
      vi.mocked(getPublicClient).mockReturnValue(mockPublicClient as unknown as PublicClient);

      const mockSendCalls = vi.fn().mockResolvedValue(["0xhash", []]);

      await executeCCTPBurn(tokenIn, tokenOut, mockSendCalls);

      expect(mockSendCalls).toHaveBeenCalledWith("burn", 1, WALLET, expect.any(Array), "atomic-steps", undefined);
    });
  });
});
