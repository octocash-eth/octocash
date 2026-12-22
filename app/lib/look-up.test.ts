// First: it replaces what the imports below use.
import "../../test/double-sends-mocks";

import { describe, expect, test } from "vitest";
import { withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { toHistoryEntry } from "~/lib/history-entry";
import { lookUpStep, stepsToLookUp, withAnswers } from "~/lib/look-up";
import { withoutOutcome } from "~/lib/payment-topup";
import { runOutcome } from "~/lib/run-outcome";
import { runTotals } from "~/lib/run-totals";
import type { ConsolidationState } from "~/lib/types";
import { DAI, USDC } from "../../test/chain-model";
import { type Kind, SMART_KINDS, Story, WALLET_KINDS, type Will, YOU } from "../../test/double-sends-story";

/** A run whose first step got no answer in time and was skipped, or closed: the page can't tell from what was saved. */
async function skipped(kind: Kind, will: Partial<Will> = { mines: false }, wishes = [1]) {
  const story = new Story(1, { kinds: kind.startsWith("smart") ? SMART_KINDS : WALLET_KINDS, will });
  story.install();
  for (const [index, wish] of wishes.entries()) story.tokens.set(wish, index === 0 ? DAI : USDC);
  story.wishesOf.set("run-1", { kind, wishes });
  await story.execute(story.build(kind, wishes, "run-1"));
  const paused = story.runs.get("run-1") as ConsolidationState;
  if (paused.payment) {
    // It can be closed once the app looked and couldn't tell.
    await story.execute(withRetry(paused) as ConsolidationState);
    story.save(withoutOutcome(story.runs.get("run-1") as ConsolidationState) as ConsolidationState);
  } else await story.execute(withSkip(paused) as ConsolidationState);
  const state = story.runs.get("run-1") as ConsolidationState;
  const [step] = stepsToLookUp(state);
  const { chain } = story;
  const look = (isConnected = true) => lookUpStep(step, state, async () => (isConnected ? story.wallet : undefined));
  const spendNonce = () => chain.mine(chain.add({ from: YOU, nonce: chain.nonceOf(YOU), to: YOU, data: "0x" }));
  return { story, chain, state, step, look, spendNonce };
}
const FINAL = 100;

describe("a skipped step", () => {
  test("it went through later: sent, with its hash and what it gave", async () => {
    const { chain, state, step, look } = await skipped("swap");
    expect(state.status).toBe("partial");
    expect(await look()).toEqual({ kind: "waiting" });

    chain.mine(chain.waiting[0]);
    const answer = await look();
    const [move] = chain.moves();
    expect(answer).toEqual({ kind: "sent", hash: move.hash, output: move.out, isFinal: false });
    chain.mineEmpty(FINAL);
    expect(await look()).toMatchObject({ kind: "sent", isFinal: true });

    // The run shows it, and nothing is left to ask about.
    const shown = withAnswers(state, { [step.id]: answer });
    expect(shown.status).toBe("completed");
    expect(runOutcome(shown).steps.get(step.id)).toMatchObject({ fate: "done", mayBeSent: false, hash: move.hash });
    expect(runOutcome(shown).received).toEqual({ amount: move.out, certainty: "exact" });
    expect(runOutcome(shown).leftovers).toEqual([]);
    expect(toHistoryEntry(shown, { connected: [], isRunning: () => false })).toMatchObject({
      status: "completed",
      statusLine: null,
      transactionHash: move.hash,
    });
  });

  test("something else used its nonce: not sent, but only once that is final", async () => {
    const { chain, state, step, look, spendNonce } = await skipped("swap");
    spendNonce();
    expect(await look()).toEqual({ kind: "waiting" });
    chain.mineEmpty(FINAL);
    expect(await look()).toEqual({ kind: "not-sent" });

    const shown = withAnswers(state, { [step.id]: { kind: "not-sent" } });
    expect(shown.status).toBe("partial");
    expect(runOutcome(shown).steps.get(step.id)).toMatchObject({ fate: "not-sent", mayBeSent: false });
    expect(runTotals(shown)).toBeDefined();
    expect(toHistoryEntry(shown, { connected: [], isRunning: () => false })?.statusLine).not.toMatch(/if it was sent/);
  });

  test("it failed on the chain: not sent once that is final", async () => {
    const { chain, look } = await skipped("swap");
    chain.mine({ ...chain.waiting[0], failures: 1 });
    chain.waiting.length = 0;
    expect((await look()).kind).not.toBe("sent");
    chain.mineEmpty(FINAL);
    expect(await look()).toEqual({ kind: "not-sent" });
  });

  test("a payment that arrived is completed", async () => {
    const { chain, state, step, look } = await skipped("pay");
    chain.mine(chain.waiting[0]);
    const shown = withAnswers(state, { [step.id]: await look() });
    expect(runOutcome(shown).payment?.fate).toBe("done");
  });

  test("a wallet that gave an error sent it at another number: found by the money that left", async () => {
    const { story, chain, look, spendNonce } = await skipped("swap", { breaks: true });
    spendNonce();
    chain.mineEmpty(FINAL);
    // Nothing proves that it can't come any more, so it isn't called not sent.
    expect(await look()).toEqual({ kind: "waiting" });
    expect(story.asked).toBe(1);
  });

  test("a smart wallet doesn't have to be connected", async () => {
    const { chain, look } = await skipped("smart-swap");
    expect(await look(false)).toEqual({ kind: "waiting" });
    chain.mineBundle(chain.waiting[0]);
    expect(await look(false)).toMatchObject({ kind: "sent", hash: chain.moves()[0].hash });
  });

  test("a deposit of ETH from a smart wallet that isn't connected", async () => {
    const { chain, look } = await skipped("smart-gas");
    expect(await look(false)).toEqual({ kind: "waiting" });
    chain.mineBundle(chain.waiting[0]);
    expect(await look(false)).toMatchObject({ kind: "sent", hash: chain.moves()[0].hash });
  });

  test("one of two payments went through: each token has its own answer", async () => {
    const { chain, state, step, look, spendNonce } = await skipped("multi", { mines: false }, [1, 2]);
    chain.mine(chain.waiting[0]);
    spendNonce();
    chain.mineEmpty(FINAL);
    expect(chain.moves()).toHaveLength(1);
    const answer = await look();
    expect(answer).toEqual({ kind: "part", moved: [{ token: DAI, amount: 1001n }] });
    const [dai, usdc] = runOutcome(
      withAnswers({ ...state, sourceTokens: step.inputTokens }, { [step.id]: answer }),
    ).sources;
    expect(dai).toMatchObject({ used: 1001n, unsure: 0n });
    expect(usdc).toMatchObject({ used: 0n, unsure: 1002n, look: "waiting" });
  });

  test("the list of what was sent is lost: found all the same, and never called not sent", async () => {
    const { story, chain, look } = await skipped("swap");
    const [tx] = chain.waiting;
    story.loseList();
    story.reload();
    chain.mineEmpty(FINAL);
    expect(await look()).toEqual({ kind: "waiting" });
    chain.mine(tx);
    expect(await look()).toMatchObject({ kind: "sent", hash: tx.hash });
  });

  test("two equal ones were asked for and one is there: it counts for the first", async () => {
    const { chain, state, step } = await skipped("smart-swap");
    const later = { ...state, id: "run-2", createdAt: state.createdAt + 1 };
    const laterStep = { ...step, attempt: step.attempt && { ...step.attempt, startedAt: step.attempt.startedAt + 1 } };
    later.plan = state.plan.map((one) => (one.id === step.id ? laterStep : one));
    chain.mineBundle(chain.waiting[0]);
    expect(await lookUpStep(step, state)).toMatchObject({ kind: "sent" });
    expect(await lookUpStep(laterStep, later)).toEqual({ kind: "waiting" });
  });

  test("the same amount that left before it was asked for isn't it", async () => {
    const { story, chain, state, step } = await skipped("smart-swap");
    chain.mineBundle(chain.waiting[0]);
    story.loseList();
    const day = 24 * 60 * 60_000;
    const moved = { ...state, createdAt: Date.now() + day };
    const asked = { ...step, attempt: step.attempt && { ...step.attempt, startedAt: Date.now() + day } };
    moved.plan = state.plan.map((one) => (one.id === step.id ? asked : one));
    expect(await lookUpStep(asked, moved)).toEqual({ kind: "waiting" });
  });

  test("the network can't be read: that is no answer", async () => {
    const { story, chain, look } = await skipped("smart-swap");
    chain.mineEmpty(1);
    story.down.add("logs");
    await expect(look(false)).rejects.toThrow("down");
  });

  test("looking asks no wallet to send, and leaves the run as it was", async () => {
    const { story, chain, state, look } = await skipped("swap");
    const before = localStorage.getItem("octocash:consolidations");
    chain.mine(chain.waiting[0]);
    const { asked } = story;
    await look();
    expect(story.asked).toBe(asked);
    expect(localStorage.getItem("octocash:consolidations")).toBe(before);
    expect(state.answers).toBeUndefined();
  });
});

test("a run that isn't over isn't looked up: its own page does that", async () => {
  const { state } = await skipped("swap");
  expect(stepsToLookUp({ ...state, status: "paused" })).toEqual([]);
});
