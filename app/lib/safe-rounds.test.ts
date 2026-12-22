// @vitest-environment node
import { bySafe, safePayment, safeRun } from "test/safe-records";
import { describe, expect, test } from "vitest";
import { ownersText, roundsLeft, sharesSignature, signatureNeeds, signatureRounds } from "./safe-rounds";
import type { ConsolidationState } from "./types";

describe("signatureRounds", () => {
  test("steps of one batch share a signature, and a claim needs none", () => {
    expect(signatureRounds(safeRun().plan)).toBe(2);
    expect(signatureRounds(safePayment().plan)).toBe(1);
  });

  test("one signature needed: none", () => {
    expect(signatureRounds(safeRun({}, 1).plan)).toBe(0);
  });

  test("an account and an empty plan: none", () => {
    expect(signatureRounds([])).toBe(0);
    expect(signatureRounds(safeRun().plan.map((step) => ({ ...step, execution: undefined })))).toBe(0);
  });
});

describe("sharesSignature", () => {
  test("only with the step right above it", () => {
    const { plan } = safeRun();
    expect(plan.map((_, index) => sharesSignature(plan, index))).toEqual([false, true, false, false]);
  });

  test("not when one signature is needed", () => {
    const { plan } = safeRun({}, 1);
    expect(plan.some((_, index) => sharesSignature(plan, index))).toBe(false);
  });
});

test("roundsLeft counts what comes after a step, without its own batch", () => {
  const { plan } = safeRun();
  expect(plan.map((step) => roundsLeft(plan, step))).toEqual([1, 1, 0, 0]);
});

describe("signatureNeeds", () => {
  test("the same owners on every network are one line", () => {
    expect(signatureNeeds(safeRun())).toMatchObject([{ threshold: 2, owners: { length: 3 }, rounds: 2 }]);
  });

  test("another number on one network is a line of its own", () => {
    const state = safeRun();
    const plan = state.plan.map((step) =>
      step.id === "bridge" ? { ...step, execution: bySafe("bridge", 3) } : step,
    ) as ConsolidationState["plan"];
    expect(signatureNeeds({ ...state, plan })).toMatchObject([
      { threshold: 2, rounds: 1, chainIds: [8453] },
      { threshold: 3, rounds: 1, chainIds: [10] },
    ]);
  });
});

test("ownersText", () => {
  expect(ownersText(2, 3)).toBe("2 of 3 owners sign");
  expect(ownersText(1, 1)).toBe("Only you need to sign");
  expect(ownersText(1, 3)).toBe("Any of 3 owners can sign alone");
  // Somebody else is the one owner.
  expect(ownersText(1, 1, false)).toBe("1 owner signs");
});
