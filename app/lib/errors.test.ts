// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTransactionError,
  EarlierSendLandedError,
  EarlierSendOpenError,
  ERROR_MESSAGES,
  getErrorMessage,
  isSurelyNotSent,
  RunNotSavedError,
  SendUncertainError,
} from "./errors";
import { RouteLegConflictError } from "./routing/route-calls";
import { SafeConfirmationTimeoutError, SafeQueueBlockedError, SafeSignatureRefusedError } from "./safe";
import { ERROR_CODES, type ErrorCode } from "./types";

describe("errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("ERROR_MESSAGES", () => {
    it("should have messages for all error codes", () => {
      for (const code of Object.values(ERROR_CODES)) {
        expect(ERROR_MESSAGES[code]).toBeDefined();
        expect(ERROR_MESSAGES[code]).toHaveLength(2);
        expect(typeof ERROR_MESSAGES[code][0]).toBe("string");
        expect(typeof ERROR_MESSAGES[code][1]).toBe("string");
      }
    });

    it("should have non-empty messages", () => {
      for (const [title, message] of Object.values(ERROR_MESSAGES)) {
        expect(title.length).toBeGreaterThan(0);
        expect(message.length).toBeGreaterThan(0);
      }
    });
  });

  describe("getErrorMessage", () => {
    it("should return correct message for USER_REJECTED", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.USER_REJECTED);
      expect(title).toBe("Transaction cancelled");
      expect(message).toBe("Click retry to try again.");
    });

    it("should return correct message for INSUFFICIENT_GAS", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.INSUFFICIENT_GAS);
      expect(title).toBe("Insufficient funds for gas");
      expect(message).toBe("Add more ETH and retry.");
    });

    it("should return correct message for SLIPPAGE_EXCEEDED", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.SLIPPAGE_EXCEEDED);
      expect(title).toBe("Price changed too much");
      expect(message).toBe("Retry for new quote.");
    });

    it("should return correct message for RPC_ERROR", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.RPC_ERROR);
      expect(title).toBe("Network error");
      expect(message).toBe("Check connection and retry.");
    });

    it("should return correct message for TIMEOUT", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.TIMEOUT);
      expect(title).toBe("Transaction took too long");
      expect(message).toBe("It may still be processing. Check again to see if it went through.");
    });

    it("should return correct message for ATTESTATION_TIMEOUT", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.ATTESTATION_TIMEOUT);
      expect(title).toBe("Bridge attestation not received within 20 minutes");
      expect(message).toBe("The money may be stuck in CCTPv2, use Resume from History to continue the transaction.");
    });

    it("should return correct message for PLANNING_ERROR", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.PLANNING_ERROR);
      expect(title).toBe("Failed to plan transaction");
      expect(message).toBe("Please try again.");
    });

    it("should return correct message for UNSUPPORTED_ROUTE", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.UNSUPPORTED_ROUTE);
      expect(title).toBe("This route is not supported");
      expect(message).toBe("Please try with different tokens.");
    });

    it("should return correct message for EXTERNAL_API_ERROR", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.EXTERNAL_API_ERROR);
      expect(title).toBe("External service error");
      expect(message).toBe("Please retry.");
    });

    it("should return correct message for EXECUTION_ERROR", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.EXECUTION_ERROR);
      expect(title).toBe("Transaction failed");
      expect(message).toBe("Please try again.");
    });

    it("should return correct message for UNEXPECTED_ERROR", () => {
      const [title, message] = getErrorMessage(ERROR_CODES.UNEXPECTED_ERROR);
      expect(title).toBe("An unexpected error occurred");
      expect(message).toBe("Please try again.");
    });

    it("should fallback to UNEXPECTED_ERROR for unknown code", () => {
      const [title, message] = getErrorMessage("UNKNOWN_CODE" as ErrorCode);
      expect(title).toBe("An unexpected error occurred");
      expect(message).toBe("Please try again.");
    });
  });

  describe("createTransactionError", () => {
    describe("error code detection", () => {
      it("maps a blocked Safe queue by its name, whatever the message says, and it can be retried", () => {
        const error = new SafeQueueBlockedError(10, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        error.message += " user rejected, network, timed out";
        expect(createTransactionError(error)).toMatchObject({
          code: "SAFE_QUEUE_BLOCKED",
          title: "Waiting for an earlier transaction",
          // Also true when the transactions before it were deleted, and nothing is waiting.
          message:
            "It isn't this transaction's turn yet. The Safe has to use the numbers before it first. Retry after that.",
          recoverable: true,
        });
      });

      it("waiting for the other owners of a Safe is described as a normal state, not as a failure", () => {
        expect(createTransactionError(new SafeConfirmationTimeoutError("0xaa", 1, 2))).toMatchObject({
          code: "SAFE_CONFIRMATION_TIMEOUT",
          title: "Waiting for signatures",
          message: "Other owners still have to sign this in Safe.",
          recoverable: true,
        });
      });

      it("says that a Safe refused a signature, and what the owners can do", () => {
        expect(createTransactionError(new SafeSignatureRefusedError("0xaa", "0xbb"))).toMatchObject({
          code: "SAFE_SIGNATURE_REFUSED",
          title: "The Safe didn't accept a signature",
          message: "The owners can execute or reject this request in Safe. Continue here after that.",
          recoverable: true,
        });
      });

      it("should detect USER_REJECTED from message", () => {
        const error = new Error("user rejected the transaction");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.USER_REJECTED);
        expect(result.recoverable).toBe(true);
      });

      it("should detect USER_REJECTED from code in message (case-insensitive)", () => {
        const error = new Error("Error: USER_REJECTED");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.USER_REJECTED);
      });

      it("should detect INSUFFICIENT_GAS from message", () => {
        const error = new Error("insufficient funds for gas");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.INSUFFICIENT_GAS);
        expect(result.recoverable).toBe(true);
      });

      it("should detect INSUFFICIENT_GAS from code in message (case-insensitive)", () => {
        const error = new Error("Error: INSUFFICIENT_GAS");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.INSUFFICIENT_GAS);
      });

      it("should detect INSUFFICIENT_GAS from 'insufficient funds' phrase", () => {
        const error = new Error("transaction failed: insufficient funds");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.INSUFFICIENT_GAS);
      });

      it("should detect SLIPPAGE_EXCEEDED from message", () => {
        const error = new Error("slippage tolerance exceeded");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.SLIPPAGE_EXCEEDED);
        expect(result.recoverable).toBe(true);
      });

      it("should detect SLIPPAGE_EXCEEDED from 'slippage' keyword", () => {
        const error = new Error("transaction failed due to slippage");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.SLIPPAGE_EXCEEDED);
      });

      it("should detect SLIPPAGE_EXCEEDED from a simulated delivery shortfall", () => {
        const error = new Error(
          "Swap aborted: simulation shows the wallet would receive 9.8 USDT, " +
            "below the quoted minimum of 9.9 USDT. No transaction was sent.",
        );
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.SLIPPAGE_EXCEEDED);
      });

      it("should detect SWAP_ROUTE_FAILED from a simulated swap revert", () => {
        // A venue on the route failing (here Metric's PriceProviderFailed), as
        // viem reports an undecodable custom error.
        const error = new Error(
          'Swap simulation reverted: The contract function "<unknown>" reverted with the following signature:\n' +
            '0x46a14930\n\nUnable to decode signature "0x46a14930" as it was not found on the provided ABI.',
        );
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.SWAP_ROUTE_FAILED);
        expect(result.recoverable).toBe(true);
      });

      it("should detect SWAP_ROUTE_FAILED from a simulated Settler route revert", () => {
        const error = new Error(
          'Route simulation reverted: The contract function "execute" reverted with the following signature:\n0x97a6f3b9',
        );
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.SWAP_ROUTE_FAILED);
        expect(result.recoverable).toBe(true);
      });

      it("should classify a settler-changed pause as PLAN_OUTDATED, not retryable", () => {
        const error = Object.assign(
          new Error(
            "ExecutionError: The 0x Settler contract this route was planned for is no longer the registered one " +
              "(or the registry can't be read right now). Nothing was sent. Plan again to route through the current contract.",
          ),
          { name: "QuoteDriftError", reason: "settler-changed" },
        );
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.PLAN_OUTDATED);
        expect(result.recoverable).toBe(false);
      });

      it("should classify an execution-time leg cycle (RouteLegConflictError) as PLAN_OUTDATED, not retryable", () => {
        const error = new RouteLegConflictError([
          "0x1111111111111111111111111111111111111111",
          "0x2222222222222222222222222222222222222222",
        ]);
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.PLAN_OUTDATED);
        expect(result.recoverable).toBe(false);
        expect(result.message).toMatch(/Plan again/);
      });

      it("should keep a no-route pause retryable", () => {
        const error = Object.assign(
          new Error("ExecutionError: A fresh search found no route for part of this swap right now. Nothing was sent."),
          { name: "QuoteDriftError", reason: "no-route" },
        );
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.EXECUTION_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should keep a simulated slippage revert as SLIPPAGE_EXCEEDED", () => {
        const result = createTransactionError(new Error("Swap simulation reverted: SlippageExceeded"));
        expect(result.code).toBe(ERROR_CODES.SLIPPAGE_EXCEEDED);
      });

      it("should detect RPC_ERROR from message", () => {
        const error = new Error("network connection failed");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.RPC_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should detect RPC_ERROR from code in message (case-insensitive)", () => {
        const error = new Error("RPC_ERROR");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.RPC_ERROR);
      });

      it("should detect RPC_ERROR from MetaMask 'Internal JSON-RPC error'", () => {
        const error = new Error("MetaMask - RPC Error: Internal JSON-RPC error.");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.RPC_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should detect RPC_ERROR from generic 'rpc error' message", () => {
        const error = new Error("An rpc error occurred");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.RPC_ERROR);
      });

      it("should detect ATTESTATION_TIMEOUT before general TIMEOUT (case-insensitive)", () => {
        const error = new Error("ATTESTATION_TIMEOUT occurred");
        const result = createTransactionError(error);
        // ATTESTATION_TIMEOUT is checked before TIMEOUT, so it matches first
        expect(result.code).toBe(ERROR_CODES.ATTESTATION_TIMEOUT);
        expect(result.recoverable).toBe(true);
      });

      it("should detect TIMEOUT from 'timed out' phrase", () => {
        const error = new Error("request timed out");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.TIMEOUT);
        expect(result.recoverable).toBe(true);
      });

      it("should detect TIMEOUT from 'timeout' keyword", () => {
        const error = new Error("connection timeout error");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.TIMEOUT);
      });

      it("should detect PLANNING_ERROR from PlanningError class name (case-insensitive)", () => {
        const error = new Error("PlanningError: failed to create plan");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.PLANNING_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should detect UNSUPPORTED_ROUTE from UnsupportedRouteError class name (case-insensitive)", () => {
        const error = new Error("UnsupportedRouteError: cannot bridge token");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.UNSUPPORTED_ROUTE);
        expect(result.recoverable).toBe(false);
      });

      it("should detect EXTERNAL_API_ERROR from ExternalAPIError class name (case-insensitive)", () => {
        const error = new Error("ExternalAPIError: service unavailable");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.EXTERNAL_API_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should detect EXECUTION_ERROR from ExecutionError class name (case-insensitive)", () => {
        const error = new Error("ExecutionError: transaction reverted");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.EXECUTION_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should default to UNEXPECTED_ERROR for unknown error", () => {
        const error = new Error("something completely unexpected");
        const result = createTransactionError(error);
        expect(result.code).toBe(ERROR_CODES.UNEXPECTED_ERROR);
        expect(result.recoverable).toBe(true);
      });

      it("should use provided default code when error is unknown and contains matching keyword", () => {
        // If the error message contains "ExecutionError" it will match regardless of default
        const error = new Error("ExecutionError in transaction");
        const result = createTransactionError(error, ERROR_CODES.PLANNING_ERROR);
        expect(result.code).toBe(ERROR_CODES.EXECUTION_ERROR);
      });

      it("should use default code when no pattern matches", () => {
        const error = new Error("some completely random error xyz123");
        const result = createTransactionError(error, ERROR_CODES.PLANNING_ERROR);
        // When no pattern matches, it uses the provided default code
        expect(result.code).toBe(ERROR_CODES.PLANNING_ERROR);
      });
    });

    describe("error handling", () => {
      it("should handle Error objects", () => {
        const error = new Error("test error");
        const result = createTransactionError(error);
        expect(result.details).toBe(error);
        expect(result.code).toBe(ERROR_CODES.UNEXPECTED_ERROR);
      });

      it("should handle string errors", () => {
        const result = createTransactionError("string error message");
        expect(result.details).toBe("string error message");
        expect(result.code).toBe(ERROR_CODES.UNEXPECTED_ERROR);
      });

      it("should handle non-string, non-Error objects", () => {
        const error = { custom: "error object" };
        const result = createTransactionError(error);
        expect(result.details).toBe(error);
      });

      it("should handle null", () => {
        const result = createTransactionError(null);
        expect(result.details).toBe(null);
      });

      it("should handle undefined", () => {
        const result = createTransactionError(undefined);
        expect(result.details).toBe(undefined);
      });
    });

    describe("result structure", () => {
      it("should include all required fields", () => {
        const error = new Error("test error");
        const result = createTransactionError(error);

        expect(result).toHaveProperty("code");
        expect(result).toHaveProperty("title");
        expect(result).toHaveProperty("message");
        expect(result).toHaveProperty("details");
        expect(result).toHaveProperty("recoverable");
        expect(result).toHaveProperty("timestamp");
      });

      it("should have correct message from getErrorMessage", () => {
        const error = new Error("user rejected");
        const result = createTransactionError(error);
        const [expectedTitle, expectedMessage] = getErrorMessage(ERROR_CODES.USER_REJECTED);

        expect(result.title).toBe(expectedTitle);
        expect(result.message).toBe(expectedMessage);
      });

      it("should have timestamp near current time", () => {
        const before = Date.now();
        const result = createTransactionError(new Error("test"));
        const after = Date.now();

        expect(result.timestamp).toBeGreaterThanOrEqual(before);
        expect(result.timestamp).toBeLessThanOrEqual(after);
      });

      it("should set recoverable to true by default", () => {
        const error = new Error("user rejected");
        const result = createTransactionError(error);
        expect(result.recoverable).toBe(true);
      });

      it("should set recoverable to false for UNSUPPORTED_ROUTE", () => {
        const error = new Error("UnsupportedRouteError");
        const result = createTransactionError(error);
        expect(result.recoverable).toBe(false);
      });
    });

    describe("console logging", () => {
      it("should log unmatched errors to console", () => {
        const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const error = new Error("completely unknown error type");

        createTransactionError(error);

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          "[Error Detection] Unmatched error:",
          expect.objectContaining({
            errorType: "Error",
            message: "completely unknown error type",
            fullError: error,
            assignedCode: ERROR_CODES.UNEXPECTED_ERROR,
          }),
        );

        consoleErrorSpy.mockRestore();
      });

      it("should not log matched errors to console", () => {
        const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const error = new Error("user rejected");

        createTransactionError(error);

        expect(consoleErrorSpy).not.toHaveBeenCalled();

        consoleErrorSpy.mockRestore();
      });

      it("should log with correct errorType for custom errors", () => {
        const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

        class CustomError extends Error {
          constructor(message: string) {
            super(message);
            this.name = "CustomError";
          }
        }

        const error = new CustomError("custom error");
        createTransactionError(error);

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          "[Error Detection] Unmatched error:",
          expect.objectContaining({
            errorType: "CustomError",
          }),
        );

        consoleErrorSpy.mockRestore();
      });
    });

    describe("case insensitivity", () => {
      it("should detect errors based on lowercased message patterns", () => {
        const testCases = [
          { message: "user rejected transaction", code: ERROR_CODES.USER_REJECTED },
          { message: "insufficient funds for gas", code: ERROR_CODES.INSUFFICIENT_GAS },
          { message: "slippage tolerance exceeded", code: ERROR_CODES.SLIPPAGE_EXCEEDED },
          { message: "network connection failed", code: ERROR_CODES.RPC_ERROR },
          { message: "request timed out", code: ERROR_CODES.TIMEOUT },
        ];

        for (const { message, code } of testCases) {
          const error = new Error(message);
          const result = createTransactionError(error);
          expect(result.code).toBe(code);
        }
      });

      it("should handle mixed case input correctly", () => {
        // All messages are lowercased before checking
        const testCases = [
          { message: "User Rejected Transaction", code: ERROR_CODES.USER_REJECTED },
          { message: "INSUFFICIENT FUNDS for gas", code: ERROR_CODES.INSUFFICIENT_GAS },
          { message: "Slippage Exceeded", code: ERROR_CODES.SLIPPAGE_EXCEEDED },
          { message: "NETWORK ERROR", code: ERROR_CODES.RPC_ERROR },
          { message: "Request TIMED OUT", code: ERROR_CODES.TIMEOUT },
        ];

        for (const { message, code } of testCases) {
          const error = new Error(message);
          const result = createTransactionError(error);
          expect(result.code).toBe(code);
        }
      });
    });
  });
});

describe("SendUncertainError", () => {
  it("SendUncertainError maps to SEND_UNCERTAIN and is recoverable", () => {
    const error = createTransactionError(new SendUncertainError("no hash was saved"));
    expect(error.code).toBe(ERROR_CODES.SEND_UNCERTAIN);
    expect(error.recoverable).toBe(true);
    expect(error.title).toBe("We can't tell if this was sent");
    expect(error.message).toBe(
      "Check your wallet's activity. If the request is still open in your wallet, reject it first.",
    );
  });

  it("maps by name even when the message looks like another error", () => {
    const error = createTransactionError(new SendUncertainError("user rejected the network timeout"));
    expect(error.code).toBe(ERROR_CODES.SEND_UNCERTAIN);
  });
});

describe("RunNotSavedError", () => {
  it("maps to RUN_NOT_SAVED and is recoverable", () => {
    expect(createTransactionError(new RunNotSavedError())).toMatchObject({
      code: ERROR_CODES.RUN_NOT_SAVED,
      recoverable: true,
      title: "We couldn't save this run",
      message: "Your browser's storage is full, so nothing was sent. Delete old runs in History, then try again.",
    });
  });
});
it("preserves the manual gas shortfall on timeout", () => {
  expect(createTransactionError(new Error("GAS_TOPUP_TIMEOUT: Still short 0.00002 ETH")).message).toContain(
    "0.00002 ETH",
  );
});

describe("isSurelyNotSent", () => {
  const coded = (code: number, message = "no") => Object.assign(new Error(message), { code });
  it.each([4001, 4100, 4200, 4902, -32601, -32602, 5700, 5710, 5740, 5750, 5760])(
    "%d: the wallet did nothing",
    (code) => {
      expect(isSurelyNotSent(coded(code))).toBe(true);
      expect(isSurelyNotSent(new Error("outer", { cause: new Error("middle", { cause: coded(code) }) }))).toBe(true);
    },
  );

  it.each([
    coded(-32000, "nonce too low"),
    coded(-32603, "internal error"),
    new Error("insufficient funds"),
    new Error("failed to fetch"),
    undefined,
    null,
  ])("anything else may have gone out: %s", (error) => {
    expect(isSurelyNotSent(error)).toBe(false);
  });
});

describe("how many earlier transactions a question is about", () => {
  const [a, b, c] = ["0xaa", "0xbb", "0xcc"] as const;
  const open = (id: string, hashes: string[], kind: "tokens" | "replacing" | "forgotten" = "tokens") => ({
    id,
    hashes,
    kind,
  });
  const landed = (id: string, hash: `0x${string}`) => ({ id, hash, isLanded: true });

  it.each<[string, Error]>([
    ["An earlier transaction may still go through", new EarlierSendOpenError([open("1", [a])])],
    ["Two earlier transactions may still go through", new EarlierSendOpenError([open("1", [a]), open("2", [b])])],
    [
      "3 earlier transactions may still go through",
      new EarlierSendOpenError([a, b, c].map((hash) => open(hash, [hash]))),
    ],
    [
      "Two earlier transactions may still go through",
      new EarlierSendOpenError([open("1", [a], "replacing"), open("2", [b])]),
    ],
    // The same one was asked for twice.
    ["An earlier transaction may still go through", new EarlierSendOpenError([open("1", [a]), open("2", [a])])],
    ["An older transaction may still be waiting", new EarlierSendOpenError([open("2", [], "forgotten")])],
    ["An earlier transaction went through after all", new EarlierSendLandedError([landed("1", a), landed("2", a)])],
    ["Two earlier transactions went through after all", new EarlierSendLandedError([landed("1", a), landed("2", b)])],
  ])("%s", (title, error) => expect(createTransactionError(error).title).toBe(title));
});
