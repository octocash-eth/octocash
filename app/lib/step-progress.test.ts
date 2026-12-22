// @vitest-environment node
import { describe, expect, test } from "vitest";
import {
  attestationStageMessage,
  omnibridgeStageMessage,
  refuelStageMessage,
  safeStageMessage,
  settlingMessage,
  smartStageMessage,
} from "./step-progress";

const refuel = (fromChainId: number, toChainId: number, delivered: boolean) => ({
  fromChainId,
  toChainId,
  delivered,
});

test("settlingMessage says what it waits for, without a count", () => {
  expect(settlingMessage(1)).toBe("Waiting until Ethereum has confirmed an earlier transaction for good…");
});

describe("refuelStageMessage", () => {
  test("no refuels yet → generic delivering", () => {
    expect(refuelStageMessage([])).toBe("Waiting for enough gas…");
  });

  test("pending refuel names the destination chain", () => {
    expect(refuelStageMessage([refuel(1, 8453, false)])).toMatch(/^Waiting for enough gas on .+…$/);
  });

  test("laggard destinations drive the message across refuels", () => {
    // One leg landed, another still in flight — only the pending one is named.
    const msg = refuelStageMessage([refuel(1, 8453, true), refuel(1, 10, false)]);
    expect(msg).toBe("Waiting for enough gas on OP Mainnet…");
  });

  test("multiple pending destinations are joined", () => {
    const msg = refuelStageMessage([refuel(1, 8453, false), refuel(1, 10, false)]);
    expect(msg).toBe("Waiting for enough gas on Base + OP Mainnet…");
  });

  test("all delivered → confirmation copy", () => {
    expect(refuelStageMessage([refuel(1, 8453, true), refuel(1, 10, true)])).toBe("Enough gas available");
  });
});

describe("the other stages", () => {
  test("labels have no counters", () => expect(attestationStageMessage()).toBe("Waiting for Circle attestation…"));

  test("the Omnibridge, in both directions", () => {
    expect(omnibridgeStageMessage("exit")).toBe("Waiting for Omnibridge signatures…");
    expect(omnibridgeStageMessage("enter")).toBe("Waiting for delivery on Gnosis…");
  });

  test("a smart wallet that is asked several times", () => {
    expect(smartStageMessage("sending")).toBe("Approve the batch in your smart wallet…");
    expect(smartStageMessage("confirming")).toBe("Waiting for the wallet to confirm…");
  });

  test("a Safe says how many owners have signed, because that tells who you are waiting for", () => {
    expect(safeStageMessage("signing", 0, 2)).toBe("Sign the Safe transaction in your wallet…");
    expect(safeStageMessage("proposed", 1, 2)).toBe("1 of 2 owners have signed");
    expect(safeStageMessage("executing", 2, 2)).toBe("Executing the Safe transaction…");
  });
});
