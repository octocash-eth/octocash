// First: it replaces what the imports below use.
import "../../test/double-sends-mocks";

import { type Address, encodeFunctionData, erc20Abi, type Hex, zeroAddress } from "viem";
import { getTransactionCount } from "viem/actions";
import { describe, expect, test, vi } from "vitest";
import { answerOf, withRetry, withSkip } from "~/hooks/use-consolidation-execution";
import { forgetUnsavedConsolidations, getSnapshot, removeConsolidationRecord } from "~/lib/consolidation-store";
import { importOldSends, isSameToken } from "~/lib/earlier-sends";
import { toHistoryEntry } from "~/lib/history-entry";
import {
  acceptIncomplete,
  allSends,
  forgetUnsavedSends,
  noteHeard,
  noteOwnNonces,
  type OpenSend,
  openSends,
  retireSends,
  usesOwnNonces,
} from "~/lib/open-sends";
import { withAlreadyPaid, withSendAgain } from "~/lib/payment-topup";
import { getPublicClient } from "~/lib/public-client";
import { runOutcome } from "~/lib/run-outcome";
import { safeExecutionHooks } from "~/lib/send-fate";
import { settleProposal } from "~/lib/settle-proposal";
import { sleep } from "~/lib/sleep";
import type { ConsolidationState, SafeStepExecution, SendAttempt, TransactionStep } from "~/lib/types";
import { DAI, FAR_USDC, type Tx, USDC } from "../../test/chain-model";
import {
  asBefore,
  countOf,
  disk,
  FAR_CHAIN,
  finishedSends,
  forgetFinished,
  type Kind,
  MORE_KINDS,
  OTHER,
  RECEIVER,
  SAFE_KINDS,
  type Script,
  SECOND,
  SMART_KINDS,
  Story,
  type setItem,
  WALLET_KINDS,
  type Will,
  YOU,
} from "../../test/double-sends-story";

describe("known cases", () => {
  const start = (script: Script) => {
    const story = new Story(1, script);
    story.install();
    vi.mocked(sleep).mockClear();
    const { chain } = story;
    const save = (id: string) => story.runs.get(id) as ConsolidationState;
    const said = (id: string, index = 0) => {
      const step = save(id).plan[index];
      return save(id).results[step.id]?.error?.code ?? step.error?.code ?? step.status;
    };
    let count = 0;
    /** A run for these wishes, each of which may move money once. */
    const run = async (kind: Kind, ...wishes: number[]) => {
      const id = `run-${++count}`;
      for (const wish of wishes) if (!story.tokens.has(wish)) story.tokens.set(wish, DAI);
      story.wishesOf.set(id, { kind, wishes });
      story.note(`new ${kind} ${id} for ${wishes}`);
      await story.execute(story.build(kind, wishes, id));
      return id;
    };
    const retry = (id: string, goOnAnyway = false) =>
      story.execute(withRetry(save(id)) as ConsolidationState, undefined, goOnAnyway ? answerOf(save(id)) : undefined);
    /** "Continue anyway" or "Send again anyway", by a person who knows of everything that was sent. */
    const goOn = async (id: string) => {
      const all = story.issued.map(({ hash }) => hash);
      for (const wish of story.wishesOf.get(id)?.wishes ?? []) story.agree(id, wish, all);
      await retry(id, true);
    };
    /** The main button when the same payment had arrived already. */
    const closeAsPaid = (id: string) => {
      const closed = withAlreadyPaid(save(id)) as ConsolidationState;
      story.save(closed);
      const paidBefore = closed.payment?.paidBefore ?? [];
      noteHeard(id, paidBefore, true, true);
      return closed;
    };
    const skip = (id: string) => story.execute(withSkip(save(id)) as ConsolidationState);
    const resume = (id: string) => story.execute(save(id));
    const moved = (wish: number) => chain.moves().filter((one) => one.wish === wish).length;
    /** Something else of the person's own uses the next nonce. */
    const spendNonce = () => chain.mine(chain.add({ from: YOU, nonce: chain.nonceOf(YOU), to: YOU, data: "0x" }));
    const will = (next: Partial<Will>) => {
      story.script = { ...script, will: next };
    };
    return { story, chain, save, said, run, retry, goOn, closeAsPaid, skip, resume, moved, spendNonce, will };
  };
  const PENDING = { mines: false };
  const onRequest = (story: Story, nth: number, will: Partial<Will>) => {
    let count = 0;
    const wrap =
      <T extends unknown[], R>(send: (...args: T) => Promise<R>) =>
      async (...args: T): Promise<R> => {
        const { script } = story;
        if (++count === nth) story.script = { ...(script as Script), will };
        try {
          return await send(...args);
        } finally {
          if (count === nth) story.script = script;
        }
      };
    story.sendTransaction = wrap(story.sendTransaction.bind(story));
    const wallet = story.wallet as unknown as { sendCalls: (request: never) => Promise<unknown> };
    wallet.sendCalls = wrap(wallet.sendCalls);
  };
  const errorOf = (state: ConsolidationState, index = 0) => {
    const step = state.plan[index];
    return state.results[step.id]?.error ?? step.error;
  };
  const ALL_KINDS = [
    [...SAFE_KINDS, ...MORE_KINDS.safe],
    [...WALLET_KINDS, ...MORE_KINDS.wallet],
    [...SMART_KINDS, ...MORE_KINDS.smart],
  ];
  const kindsOf = (kind: Kind) => ALL_KINDS.find((list) => list.includes(kind)) as Kind[];

  describe("a stuck step of its own", () => {
    const KINDS: Kind[] = ["swap", "safe-swap", "smart-swap", "pay", "safe-pay", "smart-pay"];
    test.each(KINDS)("%s: Check again never sends, however often", async (kind) => {
      const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      will({});
      for (let i = 0; i < 3; i++) {
        await retry("run-1");
        expect([said("run-1") === "success", story.asked]).toEqual([false, 1]);
      }
    });

    test.each<Kind>(["swap", "safe-swap"])(
      "%s: Send again anyway sends it once, and is no yes to the next",
      async (kind) => {
        const { story, run, retry, said, will } = start({ kinds: kindsOf(kind), will: PENDING });
        await run(kind, 1);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        // The person rejects it in the wallet: then the same answer isn't taken from the memory.
        will({ rejects: true });
        story.agree("run-1", 1, story.issuedIn("run-1"));
        await retry("run-1", true);
        expect([said("run-1"), story.asked]).toEqual(["USER_REJECTED", 2]);
        will(PENDING);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
        await retry("run-1", true);
        expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 3]);
        will({});
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 3]);
      },
    );
  });

  describe("Send again anyway, when nobody can ever tell what became of the first try", () => {
    // R6-1 (mixed seed 91002762): the step's result still named the first try, and the rebuild took that for what
    // finished it. So the try that was set aside wasn't taken back after its entry in the list was damaged.
    const _setAside = async (isDamaged: boolean, isCleared = false) => {
      const s = start({ kinds: SAFE_KINDS, will: { mines: false } });
      const { story, chain } = s;
      await s.run("safe-swap", 1);
      story.down.add("receipt");
      const two = await s.run("safe-swap", 1);
      await s.retry("run-1");
      story.reload();
      chain.setThreshold(2);
      await s.goOn(two);
      await s.goOn("run-1"); // run-1's first try is set aside here
      expect(s.save("run-1").plan[0].earlierTries).toHaveLength(1);
      if (isDamaged) {
        const value = JSON.parse(localStorage.getItem("octocash:sends") as string);
        expect(value.sends[0].runId).toBe("run-1");
        localStorage.setItem("octocash:sends", JSON.stringify({ ...value, sends: [null, ...value.sends.slice(1)] }));
        story.isDamaged = true;
        await s.retry(two);
        expect(s.said(two)).toBe("EARLIER_SENDS_UNREADABLE");
      }
      chain.executeOther(OTHER);
      chain.executeOther(OTHER);
      await s.goOn(two);
      if (isCleared) story.clearHistory();
      chain.setThreshold(1);
      story.down.add("service");
      story.down.delete("receipt");
      const asked = story.asked;
      const three = await s.run("safe-swap", 1);
      return { ...s, three, asked };
    };

    test("a step that failed, and was sent again once, is no question for a later run after damage", async () => {
      const { story, chain, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: { fails: true } });
      await run("swap", 1);
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      chain.mineEmpty(400);
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      await run("swap", 1);
      await retry("run-2", true); // the yes to the damage
      expect([said("run-2"), moved(1)]).toEqual(["success", 2]);
    });

    const WILLS: Record<string, Partial<Will>> = {
      "the tab closed before it was sent": { mines: false, closes: true, neverSends: true },
      "the tab closed after it was sent": { mines: false, closes: true },
      "the wallet gave an unclear error": { breaks: true, mines: false },
      "no node ever showed it": { mines: false, isVisible: false },
    };
    const CASES: [Kind, string][] = [
      ...(["safe-swap", "safe-bridge", "safe-batch"] as Kind[]).flatMap((kind) =>
        Object.keys(WILLS).map((why): [Kind, string] => [kind, why]),
      ),
      ["swap", "no node ever showed it"],
      ["bridge", "no node ever showed it"],
    ];
    const begin = async (kind: Kind, why: string) => {
      const known = start({ kinds: kindsOf(kind), will: WILLS[why] });
      const { story, chain, run, resume, retry, said, spendNonce, will } = known;
      const wishes = countOf(kind) === 2 ? [1, 2] : [1];
      await run(kind, ...wishes);
      if (story.isClosed) story.reload();
      spendNonce();
      chain.mineEmpty(400);
      will({});
      await (said("run-1") === "executing" ? resume("run-1") : retry("run-1"));
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      return { ...known, wishes };
    };

    test.each(CASES)("%s: %s, and the nonce went to something else: it is sent, once", async (kind, why) => {
      const { story, goOn, said, moved, wishes } = await begin(kind, why);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
      story.finish();
      expect(wishes.map(moved)).toEqual(wishes.map(() => 1));
    });

    test.each<Kind>(["safe-swap", "swap", "bridge"])(
      "%s: the yes counts for one request, also after a reload",
      async (kind) => {
        const { story, goOn, resume, retry, said, will } = await begin(kind, "no node ever showed it");
        will({ closes: true, neverSends: true });
        await goOn("run-1");
        expect(story.asked).toBe(2);
        story.reload();
        will({});
        await resume("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
      },
    );

    const ENDS: Record<string, Partial<Will>> = {
      "is rejected": { rejects: true },
      fails: { fails: true },
      "is skipped": { rejects: true },
    };
    test.each(
      (["safe-swap", "safe-bridge", "swap", "bridge"] as Kind[]).flatMap((kind) =>
        Object.keys(ENDS).map((end) => [kind, end] as const),
      ),
    )(
      "%s: the second one %s: nothing says that the first wasn't sent, and Retry finds it when it went through",
      async (kind, end) => {
        const known = start({ kinds: kindsOf(kind), will: { mines: false, isVisible: false } });
        const { story, chain, run, retry, goOn, skip, save, said, moved, spendNonce, will } = known;
        const outcome = () => runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id);
        await run(kind, 1);
        const [first] = chain.waiting;
        spendNonce();
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        will(ENDS[end]);
        await goOn("run-1");
        expect(story.asked).toBe(2);
        if (end === "is skipped") await skip("run-1");
        expect(save("run-1").plan[0].earlierTries).toHaveLength(1);
        expect(outcome()?.mayBeSent).toBe(true);
        // The network undoes what used the nonce, and the first one goes through after all.
        chain.undo(end === "fails" ? 2 : 1);
        expect(chain.mine(first)).toBe(true);
        will({});
        if (end !== "is skipped") {
          await retry("run-1");
          expect([said("run-1"), story.asked]).toEqual(["success", 2]);
        }
        expect(moved(1)).toBe(1);
      },
    );

    test("two owners sign, and the second try is rejected: the same request is told when others execute it", async () => {
      const { story, chain, run, retry, goOn, save, said, moved, spendNonce, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: {},
      });
      await run("safe-swap", 1);
      const [request] = chain.requests.values();
      chain.sign(request, OTHER);
      will({ mines: false, isVisible: false });
      await retry("run-1");
      spendNonce();
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      will({ rejects: true });
      await goOn("run-1");
      // It is the request for the same number of the Safe, so only one of them can be executed.
      expect([said("run-1"), story.asked, chain.requests.size]).toEqual(["USER_REJECTED", 2, 1]);
      expect(runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id)?.mayBeSent).toBe(true);
      expect(chain.executeRequest(request, OTHER)).toBe(true);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked, moved(1)]).toEqual(["success", 2, 1]);
    });

    test("safe-swap: the tab closed after it was sent, and the memory is damaged: it is sent, once", async () => {
      const { story, run, resume, goOn, said, will } = start({ kinds: SAFE_KINDS, will: { closes: true } });
      await run("safe-swap", 1);
      localStorage.setItem("octocash:sends", "[]");
      story.forgotten();
      story.reload();
      will({});
      await resume("run-1");
      expect([said("run-1"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
      await goOn("run-1");
      // It went through, and nothing says any more for which run.
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    // Seed 60020889
    test("safe-swap: the memory is damaged, and the wallet's answer comes late: it is sent again, once", async () => {
      const { story, run, goOn, said, will } = start({ kinds: SAFE_KINDS, will: {} });
      localStorage.setItem("octocash:sends", "[]");
      story.forgotten();
      story.reload();
      await run("safe-swap", 1);
      expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
      will({ answersLate: true });
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      will({});
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    describe("a Safe whose tab closed, so that its first try has no hash", () => {
      const closed = async (kind: Kind = "safe-swap") => {
        const known = start({ kinds: SAFE_KINDS, will: { mines: false, closes: true } });
        await known.run(kind, 1);
        known.story.reload();
        const [first] = known.chain.waiting;
        known.spendNonce();
        known.will({});
        await known.resume("run-1");
        expect(known.story.asked).toBe(1);
        return { ...known, first };
      };

      test("it went through between the question and the answer: that is told, and nothing goes out", async () => {
        const { story, chain, goOn, save, said, moved, first } = await closed();
        story.undo(1);
        chain.mine(first);
        story.down.add("nonce"); // so only what the Safe executed tells it
        // The gate would stop the new one too, so this is asked here by itself.
        const step = { ...save("run-1").plan[0], sendAgain: ["any"] };
        const copy = structuredClone(save("run-1"));
        const looked = await settleProposal(step, step.execution as SafeStepExecution, copy, undefined, true);
        expect(looked).toEqual({ kind: "settled", hash: first.hash });
        await goOn("run-1");
        expect([said("run-1"), story.asked, moved(1)]).toEqual(["success", 1, 1]);
      });

      test("the Safe can't be read: nothing is set aside, and the question stays", async () => {
        const { story, goOn, save, said } = await closed();
        story.down.add("safe");
        await goOn("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        expect(save("run-1").plan[0].earlierTries).toBeUndefined();
      });

      test("something else used the Safe's number, for good: nothing says that the first try wasn't sent", async () => {
        const { chain, goOn, save, said, will } = await closed();
        chain.executeOther(OTHER);
        chain.mineEmpty(400);
        will({ rejects: true });
        await goOn("run-1");
        expect(said("run-1")).toBe("USER_REJECTED");
        expect(save("run-1").plan[0].earlierTries).toHaveLength(1);
        expect(runOutcome(save("run-1")).steps.get(save("run-1").plan[0].id)?.mayBeSent).toBe(true);
      });

      test("a payment has its own way to send again, so its request isn't set aside here", async () => {
        const { save } = await closed("safe-pay");
        const step = { ...save("run-1").plan[0], sendAgain: ["any"] };
        const copy = structuredClone(save("run-1"));
        expect(await settleProposal(step, step.execution as SafeStepExecution, copy)).toEqual({ kind: "uncertain" });
      });
    });

    describe("a Safe's request was executed, and damage took whose it was", () => {
      const damaged = async () => {
        const known = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
        const { story, chain, run, retry, goOn, said } = known;
        await run("safe-swap", 1);
        const [request] = chain.requests.values();
        chain.sign(request, OTHER);
        expect(chain.executeRequest(request, OTHER)).toBe(true);
        localStorage.setItem("octocash:sends", "[]");
        story.forgotten();
        story.reload();
        await retry("run-1");
        expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
        await goOn("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["SEND_UNCERTAIN", 1]);
        return known;
      };

      test("with other owners: the yes makes a new request, after a question about what our wallet may have sent", async () => {
        const { chain, goOn, said } = await damaged();
        await goOn("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["SEND_UNCERTAIN", 1]);
        await goOn("run-1");
        expect([said("run-1"), chain.requests.size]).toEqual(["SAFE_CONFIRMATION_TIMEOUT", 2]);
      });

      test("its record said that it was replaced: once it is set aside that isn't said any more", async () => {
        const { story, goOn, save } = await damaged();
        const recordOf = (state = save("run-1")) => Object.values(state.metadata?.safe?.proposals ?? {})[0];
        const state = structuredClone(save("run-1"));
        recordOf(state).outcome = "replaced";
        story.runs.set("run-1", state);
        await goOn("run-1");
        expect(save("run-1").plan[0].earlierTries).toHaveLength(1);
        expect(recordOf()).toMatchObject({ status: "superseded" });
        expect(recordOf().outcome).toBeUndefined();
      });

      test("only a request that was set aside, with a yes, is passed over on the way to the wallet", async () => {
        const { save } = await damaged();
        const [step] = save("run-1").plan;
        const record = Object.values(save("run-1").metadata?.safe?.proposals ?? {})[0];
        const look = (sendAgain: string[] | undefined, status: typeof record.status) =>
          safeExecutionHooks({ ...step, sendAgain }, save("run-1")).findExecution({ ...record, status });
        await expect(look(undefined, "superseded")).rejects.toThrow("Can't tell for which request");
        await expect(look(["any"], "proposed")).rejects.toThrow("Can't tell for which request");
        expect(await look(["any"], "superseded")).toEqual({ kind: "none" });
      });
    });

    /** The person speeds up what waits in their wallet, so it goes through under another hash. */
    const speedUp = (story: Story, found: Tx) => {
      const { from, nonce, to, data, value } = found;
      const tx = story.chain.add({ from, nonce, to, data, value });
      story.spedUp.set(tx.hash, story.rootOf(found.hash));
      for (const one of [...story.issued]) if (one.hash === found.hash) story.issued.push({ ...one, hash: tx.hash });
      story.chain.mine(tx);
      return tx.hash;
    };

    // Seed 60030245. A record of an earlier version doesn't say which of two payments it was.
    test("two payments: the first goes through after it was sent again, and the second still has to go out", async () => {
      const { story, chain, run, retry, goOn, save, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      story.tokens.set(2, USDC);
      await run("multi", 1, 2);
      await retry("run-1");
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      const sends = stored.sends.map(({ part: _, ...send }: OpenSend) => send);
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends }));
      story.reload();
      speedUp(story, chain.waiting[0]);
      will({});
      await goOn("run-1");
      // What is left has its own yes.
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await goOn("run-1");
      expect([said("run-1"), save("run-1").status, moved(1), moved(2)]).toEqual(["success", "completed", 1, 1]);
    });

    test("a receipt can't be read: nothing is set aside, and the question stays", async () => {
      const { story, run, retry, goOn, save, said, spendNonce } = start({
        kinds: WALLET_KINDS,
        will: { mines: false, isVisible: false },
      });
      await run("swap", 1);
      spendNonce();
      await retry("run-1");
      story.down.add("receipt");
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      expect(save("run-1").plan[0].earlierTries).toBeUndefined();
    });

    test("two payments: one is set aside, and the new one takes the nonce of the other, which is still free", async () => {
      const { story, chain, run, retry, goOn, spendNonce } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { mines: false, isVisible: false });
      await run("multi", 1, 2);
      const [second] = chain.waiting;
      story.undo(1);
      for (const tx of chain.waiting) tx.isVisible = false;
      spendNonce();
      await retry("run-1");
      for (let i = 0; i < 3 && story.asked === 2; i++) await goOn("run-1");
      expect(story.asked).toBeGreaterThan(2);
      expect(chain.mine(second)).toBe(false);
    });

    // Seed 36011105
    test.each<Kind>(["safe-swap", "swap"])(
      "%s: another run saw that it is over: it isn't remembered or asked about",
      async (kind) => {
        const { story, chain, run, retry, goOn, save, said, spendNonce, will } = start({
          kinds: kindsOf(kind),
          will: { mines: false, isVisible: false },
        });
        await run(kind, 1);
        spendNonce();
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        chain.mineEmpty(10);
        retireSends(({ runId }) => runId === "run-1");
        will({});
        await goOn("run-1");
        expect([said("run-1"), story.asked]).toEqual(["success", 2]);
        expect(save("run-1").plan[0].earlierTries).toBeUndefined();
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 3]);
      },
    );

    test("others execute it together with another request: only its own money counts", async () => {
      const { story, chain, run, retry, goOn, save, said, spendNonce, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: {},
      });
      for (const wish of [1, 2]) {
        const id = await run("safe-swap", wish);
        if (said(id) === "EARLIER_SEND_OPEN") await retry(id, true);
      }
      const requests = [...chain.requests.values()].sort((a, b) => a.nonce - b.nonce);
      for (const request of requests) chain.sign(request, OTHER);
      will({ mines: false, isVisible: false });
      await retry("run-1");
      await goOn("run-1"); // it asks about the other run first
      expect(story.asked).toBe(1);
      const [tx] = chain.waiting;
      spendNonce();
      await retry("run-1");
      will({});
      // The first try was set aside, and the new one has another request, as with another quote.
      const state = structuredClone(save("run-1"));
      const record = Object.values(state.metadata?.safe?.proposals ?? {})[0];
      expect(chain.requests.get(record.safeTxHash)).toBe(requests[0]);
      record.safeTxHash = `0x${"77".repeat(32)}`;
      const sends = allSends().flatMap(({ id, runId, isPosted }) => (runId === "run-1" && !isPosted ? [id] : []));
      expect(sends).toHaveLength(1);
      const first = { at: Date.now(), hashes: [tx.hash], sameNonce: false, isListed: true as const, sends };
      state.plan[0] = { ...state.plan[0], attempt: undefined, transactionHash: undefined, earlierTries: [first] };
      story.runs.set("run-1", state);
      expect(chain.executeTogether(requests, OTHER)).not.toBeNull();
      chain.mineEmpty(10);
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      const { plan, results } = save("run-1");
      expect(results[plan[0].id].actualOutput?.amount).toBe(900n);
    });

    test("two deposits: the step notes which one it set aside", async () => {
      const { story, run, retry, goOn, save, spendNonce } = start({ kinds: WALLET_KINDS, will: {} });
      onRequest(story, 2, { mines: false, isVisible: false });
      await run("gas", 1, 2);
      spendNonce();
      await retry("run-1");
      await goOn("run-1");
      expect(save("run-1").plan[0].earlierTries).toMatchObject([{ item: 1 }]);
    });

    // Seed 60034238
    test("there is no room for the list: the step doesn't say that its first try is on it", async () => {
      const { story, run, retry, save, said, spendNonce, goOn } = start({
        kinds: WALLET_KINDS,
        will: { mines: false, isVisible: false },
      });
      await run("swap", 1);
      spendNonce();
      await retry("run-1");
      localStorage.setItem(
        "octocash:consolidations",
        asBefore(localStorage.getItem("octocash:consolidations") as string),
      );
      localStorage.removeItem("octocash:sends");
      story.reload();
      story.show(["run-1"]);
      disk.isTooMuch = (key) => key === "octocash:sends";
      await retry("run-1");
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["RUN_NOT_SAVED", 1]);
      expect(save("run-1").plan[0].earlierTries?.some(({ isListed }) => isListed)).not.toBe(true);
    });

    // Seeds 53002074 and 53004259: what used the Safe's number shows that its request is over, and says nothing about
    // the transaction that nobody can find.
    test.each<Kind>(["safe-swap", "safe-batch"])(
      "%s: another wallet sends from now on, and the Safe's number is used: nothing says that the first wasn't sent",
      async (kind) => {
        const { story, chain, run, retry, goOn, skip, save, said, will } = start({
          kinds: SAFE_KINDS,
          will: { mines: false, isVisible: false },
        });
        await run(kind, ...(countOf(kind) === 2 ? [1, 2] : [1]));
        await retry("run-1");
        expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
        const sayUnsure = () => {
          const { steps } = runOutcome(save("run-1"));
          const said = save("run-1").plan.map(({ id }) => steps.get(id)?.mayBeSent);
          expect(said).toEqual(said.map(() => true));
          const entry = toHistoryEntry(save("run-1"), { connected: [YOU], isRunning: () => false });
          expect(entry?.statusLine).not.toMatch(/nothing|wasn't|not sent/i);
        };
        const state = structuredClone(save("run-1"));
        for (const { execution } of state.plan) if (execution?.via === "safe") execution.executorAddress = SECOND;
        story.save(state);
        chain.executeOther(OTHER);
        will({ rejects: true });
        for (let i = 0; i < 2; i++) {
          await goOn("run-1");
          // The owner signs first, for the other wallet to send.
          expect(said("run-1")).toBe("USER_REJECTED");
          sayUnsure();
          await retry("run-1"); // that yes was for one request
          expect(said("run-1")).toBe("SEND_UNCERTAIN");
          sayUnsure();
        }
        await skip("run-1");
        sayUnsure();
      },
    );

    // As before this: the same question, and what was asked of the wallet.
    test.each<[Kind, string, number]>([
      ["pay", "PAYMENT_UNCERTAIN", 1],
      ["safe-pay", "TIMEOUT", 2],
      ["smart-pay", "BUNDLE_NOT_CONFIRMED", 1],
      ["smart-swap", "BUNDLE_NOT_CONFIRMED", 1],
    ])("%s: a payment or a smart wallet keeps nothing on the step", async (kind, code, asked) => {
      const { run, retry, goOn, save, said, story } = start({
        kinds: kindsOf(kind),
        will: { mines: false, isVisible: false },
      });
      await run(kind, 1);
      await retry("run-1");
      await goOn("run-1");
      expect([kind, said("run-1"), story.asked]).toEqual([kind, code, asked]);
      expect(save("run-1").plan.map(({ earlierTries }) => earlierTries)).toEqual(
        save("run-1").plan.map(() => undefined),
      );
    });
  });

  describe("the same payment on another network", () => {
    const _PAIRS: [Kind, Kind][] = [
      ["pay", "far-pay"],
      ["far-pay", "pay"],
      ["far-pay", "safe-pay"],
      ["safe-pay", "far-pay"],
      ["smart-pay", "far-pay"],
      ["pay", "smart-far-pay"],
    ];
    const begin = (first: Kind, second: Kind, will: Partial<Will>, threshold?: number) =>
      start({ kinds: [first, second], threshold, will });
    const _networkOf = (kind: Kind) => (kind.includes("far") ? "Base" : "Ethereum");

    test.each<[string, Kind, number, Partial<Will>]>([
      ["it arrived, as the page of the first run said", "far-pay", 1, {}],
      ["another amount waits", "far-pay", 2, PENDING],
      ["something else waits that spends the same token there", "bridge", 2, PENDING],
    ])("no question when %s", async (_name, first, wish, then) => {
      const { story, run, said, will } = begin(first, "pay", then);
      const [second, other] = first === "bridge" ? (["far-pay", first] as const) : (["pay", first] as const);
      await run(other, wish);
      will({});
      await run(second, 1);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
    });

    test("only what the app lists as the same token counts as that", () => {
      const weth = "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619" as Address;
      expect(isSameToken(1, USDC, FAR_CHAIN, FAR_USDC)).toBe(true);
      expect(isSameToken(1, USDC, FAR_CHAIN, FAR_USDC.toLowerCase() as Address)).toBe(true);
      expect(isSameToken(1, zeroAddress, 137, weth)).toBe(true);
      // POL is the native coin of Polygon, and xDAI that of Gnosis.
      expect(isSameToken(1, zeroAddress, 137, zeroAddress)).toBe(false);
      expect(isSameToken(1, zeroAddress, 100, zeroAddress)).toBe(false);
      expect(isSameToken(1, DAI, FAR_CHAIN, DAI)).toBe(false);
      expect(isSameToken(1, DAI, 1, DAI)).toBe(true);
      expect(isSameToken(1, USDC, 1, DAI)).toBe(false);
    });
  });

  describe("the same again in another run is what the person wants: nothing asks about the first one", () => {
    const KINDS: Kind[] = ["swap", "smart-swap", "safe-swap", "pay", "smart-pay", "safe-pay"];

    test.each(KINDS)("%s: the first one just went through", async (kind) => {
      const { chain, run, said, moved, will } = start({ kinds: kindsOf(kind), will: PENDING });
      await run(kind, 1);
      const [tx] = chain.waiting;
      if (tx.bundle) chain.mineBundle(tx);
      else chain.mine(tx);
      will({});
      await run(kind, 1);
      expect([said("run-2"), moved(1)]).toEqual(["success", 2]);
    });

    test.each<[Kind, boolean]>([
      ["swap", true],
      ["swap", false],
      ["pay", true],
      ["pay", false],
    ])(
      "%s: the first one still waits (a node shows it: %s), so this one goes out after it",
      async (kind, isVisible) => {
        const { story, chain, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          will: { ...PENDING, isVisible },
        });
        await run(kind, 1);
        await run(kind, 1);
        expect(story.asked).toBe(2);
        expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 6]);
        for (const tx of [...chain.waiting]) chain.mine(tx);
        chain.mineEmpty(10);
        will({});
        // Each finds its own one, and sends nothing more.
        for (const id of ["run-1", "run-2"]) await retry(id);
        expect([said("run-1"), said("run-2"), story.asked, moved(1)]).toEqual(["success", "success", 2, 2]);
      },
    );

    test("a run that an earlier version stopped with such a question goes on with Retry", async () => {
      const { story, run, retry, save, said, moved, will } = start({ kinds: WALLET_KINDS, will: { rejects: true } });
      await run("swap", 1);
      const state = save("run-1");
      const error = { code: "EARLIER_SEND_LANDED" as const, title: "An earlier transaction went through after all" };
      const plan = state.plan.map((step) => ({ ...step, error: { ...step.error, ...error } }));
      story.save({ ...state, plan, results: {} } as ConsolidationState);
      will({});
      await retry("run-1");
      expect([said("run-1"), moved(1)]).toEqual(["success", 1]);
    });
  });

  describe("a skipped step whose transaction can still go through", () => {
    test("a payment in other tokens after a skipped swap goes behind it: neither is cancelled", async () => {
      const { story, chain, run, skip, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await skip("run-1");
      will({});
      await run("pay", 2);
      expect(said("run-2")).toBe("TIMEOUT"); // the first one still keeps it waiting
      expect(chain.waiting.map(({ nonce }) => nonce)).toEqual([5, 6]);
      story.finish();
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });
  });

  describe("a Safe's payment that others executed", () => {
    test("another payment, or a swap, isn't held up", async () => {
      const { chain, run } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-pay", 1);
      const [request] = chain.requests.values();
      chain.sign(request, SECOND);
      chain.executeRequest(request, OTHER);
      await run("safe-pay", 2);
      await run("safe-swap", 3);
      expect(chain.requests.size).toBe(3);
    });
  });

  describe("Send again", () => {
    test("asks the wallet to take the nonce of the first try", async () => {
      const { story, save, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      await retry("run-1"); // it looks first, and can't tell
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      will({});
      await story.sendAgain(save("run-1"), 1);
      expect(said("run-1")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });
  });

  test("what one owner of a Safe sent at nonce 5 says nothing about the nonce 5 of another", async () => {
    const { run, save } = start({ kinds: SAFE_KINDS, will: { ...PENDING, closes: true } });
    await run("safe-swap", 1);
    expect(allSends().map(({ wallet, nonce }) => [wallet, nonce])).toEqual([[YOU, 5]]);
    // As an earlier version saved it, after the other owner was asked.
    const state = structuredClone(save("run-1"));
    const record = state.metadata?.safe?.proposals?.["batch-0"];
    if (record) record.executor = SECOND;
    for (const { execution } of state.plan) if (execution?.via === "safe") execution.executorAddress = SECOND;
    importOldSends([state], true);
    expect(allSends().map(({ wallet, nonce }) => [wallet, nonce])).toEqual([
      [YOU, 5],
      [SECOND, 5],
    ]);
  });

  describe("the network says that the nonce was used already", () => {
    test.each<Kind>(["swap", "pay", "safe-swap"])(
      "%s: by this very transaction, so it isn't sent twice",
      async (kind) => {
        const { story, run, retry, said, moved, will } = start({ kinds: kindsOf(kind), will: { answersLate: true } });
        await run(kind, 1);
        expect(story.asked).toBe(1);
        // A Safe's number shows it at once.
        const stops = { swap: "SEND_UNCERTAIN", pay: "PAYMENT_UNCERTAIN" };
        expect(said("run-1")).toBe(stops[kind as keyof typeof stops] ?? "success");
        will({});
        if (kind in stops) await retry("run-1");
        expect(said("run-1")).toBe("success");
        expect([story.asked, moved(1)]).toEqual([1, 1]);
      },
    );

    test("by something else: it goes out at the next one, without a question", async () => {
      const { story, run, said, moved, spendNonce } = start({ kinds: WALLET_KINDS, will: {} });
      const send = story.sendTransaction.bind(story);
      vi.spyOn(story, "sendTransaction").mockImplementationOnce((request) => {
        spendNonce(); // while the wallet was asking
        return send(request);
      });
      await run("swap", 1);
      expect([story.asked, said("run-1"), moved(1)]).toEqual([2, "success", 1]);
      expect(sleep).toHaveBeenCalled(); // until that counts for good
    });

    test.each<[Kind, string, boolean, boolean]>([
      ["swap", "known for that", true, true],
      ["pay", "known for that", true, true],
      ["swap", "and the answer shows it", false, false],
      ["pay", "and the answer shows it", false, false],
      ["swap", "and nothing shows it", false, true],
      ["pay", "and nothing shows it", false, true],
    ])("%s: the wallet chose its own nonce, %s: it isn't sent twice", async (kind, _what, isKnown, hidesNonce) => {
      const will = { answersLate: true, hidesNonce };
      const { story, chain, run, retry, said, moved, ...rest } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will,
      });
      if (isKnown) noteOwnNonces(YOU);
      // The node doesn't show it, so the app asks for its nonce. It is mined there, and ours at the next one.
      chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run(kind, 1);
      expect([story.asked, moved(1)]).toEqual([1, 1]);
      expect(said("run-1")).toBe(kind === "pay" ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN");
      expect(usesOwnNonces(YOU)).toBe(isKnown || !hidesNonce);
      rest.will({});
      await retry("run-1");
      expect([story.asked, said("run-1")]).toEqual([1, kind === "pay" ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN"]);
    });

    test.each<Kind>(["safe-pay", "safe-swap"])(
      "%s: its request is the one that an undone run was done by: it isn't sent a second time",
      async (kind) => {
        const late = { answersLate: true, hidesNonce: false };
        const { story, run, said, moved, spendNonce } = start({ kinds: SAFE_KINDS, will: late });
        await run(kind, 1);
        expect(said("run-1")).toBe("success");
        story.undo(1);
        spendNonce(); // so that one is over, and the Safe is at the same number again
        await run(kind, 1);
        expect([story.asked, moved(1)]).toEqual([2, 1]);
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test.each<Kind>(["swap", "pay"])("%s: by something else, but the network undoes that", async (kind) => {
      const { story, chain, run, retry, said, moved, will } = start({
        kinds: WALLET_KINDS,
        will: { losesNonce: true },
      });
      vi.mocked(sleep).mockImplementationOnce(async () => {
        const ours = chain.waiting[0];
        chain.undo(1);
        chain.mine(ours);
      });
      await run(kind, 1);
      will({});
      await retry("run-1");
      story.finish();
      expect([story.asked, said("run-1"), moved(1)]).toEqual([1, "success", 1]);
    });

    test("by something else, and that takes long to count for good: the run stops, and Retry goes on waiting", async () => {
      const { story, run, retry, said, moved, will } = start({ kinds: WALLET_KINDS, will: { losesNonce: true } });
      vi.mocked(sleep).mockImplementation(async () => {});
      await run("pay", 1);
      expect([story.asked, said("run-1")]).toEqual([1, "PAYMENT_UNCERTAIN"]);
      expect(vi.mocked(sleep).mock.calls.length).toBeLessThanOrEqual(10); // a minute: what it would send gets old
      will({});
      vi.mocked(sleep).mockImplementation(async () => story.chain.mineEmpty());
      await retry("run-1");
      expect([story.asked, said("run-1"), moved(1)]).toEqual([2, "success", 1]);
    });
  });

  describe("two equal payments: one transaction counts for one of them", () => {
    const equal = {
      from: YOU,
      to: USDC,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [RECEIVER, 1001n] }),
    };
    /** A send whose nonce nobody is sure of: the wallet refused it without saying which one it had. */
    const unsure = async () => {
      const started = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING });
      started.chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      vi.spyOn(started.story, "sendTransaction").mockImplementationOnce(async (request) => {
        const { from, to, data } = { from: request.account, to: request.to, data: request.data as Hex };
        expect({ from, to, data }).toEqual(equal);
        started.story.askedIn.add(started.story.now);
        started.chain.add({ from, to, data, nonce: 6 });
        throw new Error("nonce too low");
      });
      await started.run("pay", 1);
      expect(openSends()).toMatchObject([{ nonce: 5, isNonceUnsure: true }]);
      // The other one never got to the network.
      started.chain.waiting = started.chain.waiting.filter(({ nonce }) => nonce !== 5);
      return started;
    };

    test("an equal one failed at the nonce we asked for, and ours can still go through", async () => {
      const { story, chain, retry, said, moved, will } = await unsure();
      const { hash } = chain.add({ ...equal, nonce: 5 });
      chain.breakNext();
      chain.mine(chain.waiting.find((tx) => tx.hash === hash) as Tx);
      expect(chain.mined(hash)?.tx.status).toBe("reverted");
      chain.mineEmpty(10);
      will({});
      await retry("run-1");
      expect([story.asked, said("run-1")]).toEqual([0, "PAYMENT_UNCERTAIN"]);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("an equal one of another run went through at the nonce we asked for, and ours can still", async () => {
      const { chain, save, story, retry, said } = await unsure();
      const { hash } = chain.add({ ...equal, nonce: 5 });
      chain.mine(chain.waiting.find((tx) => tx.hash === hash) as Tx);
      const other = save("run-1");
      const step = { ...other.plan[0], status: "success" as const, attempt: undefined, transactionHash: hash };
      story.save({ ...other, id: "run-9", plan: [step], status: "completed" });
      story.now = "run-1";
      await retry("run-1");
      expect([story.asked, said("run-1")]).toEqual([0, "PAYMENT_UNCERTAIN"]);
    });

    test("the same request of a Safe, whose run is done and was cleared from History", async () => {
      const { story, run, retry, said, moved, will } = start({ kinds: SAFE_KINDS, will: { rejects: true } });
      await run("safe-pay", 1);
      will({});
      await run("safe-pay", 1);
      expect(said("run-2")).toBe("success");
      const first = story.runs.get("run-1") as ConsolidationState;
      story.clearHistory();
      story.save(first);
      await retry("run-1");
      if (said("run-1") !== "success") await story.execute(withRetry(story.runs.get("run-1") as never) as never);
      const hashes = ["run-1", "run-2"].map((id) => story.runs.get(id)?.results.w1?.transactionHash);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(said("run-1") === "success" ? 2 : 1).toBe(moved(1));
    });
  });

  test("an approval replaced the first swap, and the network undoes it for that swap", async () => {
    const script = { kinds: WALLET_KINDS, will: PENDING };
    const { story, chain, run, retry, goOn, said, moved } = start(script);
    await run("swap", 1);
    const [swap] = chain.waiting;
    story.script = { ...script, approves: true, will: {} };
    vi.mocked(sleep).mockImplementationOnce(async () => {
      chain.undo(4);
      expect(chain.mine(swap)).toBe(true);
      chain.mineEmpty(10);
    });
    await retry("run-1"); // only looks
    await goOn("run-1");
    expect([story.asked, said("run-1")]).toEqual([2, "SEND_UNCERTAIN"]);
    story.finish();
    expect(moved(1)).toBe(1);
  });

  describe("one transaction that executes several requests of a Safe", () => {
    const together = async (wishes: number[], kind: Kind = "safe-pay", isFinal = true) => {
      const started = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      const { chain, run, retry, said } = started;
      for (const wish of wishes) {
        const id = await run(kind, wish);
        // It asks first when the other one spends the same.
        if (said(id) === "EARLIER_SEND_OPEN") await retry(id, true);
      }
      const requests = [...chain.requests.values()].sort((a, b) => a.nonce - b.nonce);
      expect(requests.map(({ nonce }) => nonce)).toEqual([7, 8]);
      for (const request of requests) chain.sign(request, OTHER);
      const tx = chain.executeTogether(requests, OTHER, !isFinal) as Tx;
      if (isFinal) chain.mineEmpty(10);
      return { ...started, tx };
    };

    test.each([
      ["two payments", [1, 2], "safe-pay", false],
      ["two equal payments", [1, 1], "safe-pay", false],
      ["two swaps", [1, 2], "safe-swap", false],
      ["two payments, and the service is down", [1, 2], "safe-pay", true],
      ["two equal payments, and the service is down", [1, 1], "safe-pay", true],
      ["two swaps, and the service is down", [1, 2], "safe-swap", true],
    ] as const)("%s: both runs count it, whichever is opened first", async (_name, wishes, kind, isDown) => {
      for (const order of [
        ["run-1", "run-2"],
        ["run-2", "run-1"],
      ]) {
        const { story, chain, tx, retry, said } = await together([...wishes], kind);
        if (isDown) story.down.add("service");
        for (const id of order) {
          await retry(id);
          expect([id, said(id)]).toEqual([id, "success"]);
          expect(Object.values(story.runs.get(id)?.results ?? {})[0].transactionHash).toBe(tx.hash);
        }
        expect([story.asked, chain.moves().length]).toEqual([0, 2]);
      }
    });
  });

  describe("a wallet that chooses its own nonce", () => {
    test("one that never got an answer isn't forgotten when its replacement got another nonce", async () => {
      const script = { kinds: WALLET_KINDS, ignoresNonce: true };
      const will = { mines: false, closes: true, isVisible: false };
      const { story, chain, run, resume, retry, goOn, save, said, moved } = start({ ...script, will });
      await run("swap", 1);
      await resume("run-1");
      story.script = { ...script, approves: true, will: PENDING };
      await goOn("run-1");
      expect(said("run-1")).toBe("NONCE_IGNORED");
      for (const tx of [...chain.waiting].sort((a, b) => a.nonce - b.nonce)) chain.mine(tx);
      await retry("run-1"); // it turns out that the first one went through
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(runOutcome(save("run-1")).steps.get("w1")?.mayBeSent).toBe(true);
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("one that is stuck gives the wallet away, also when it had nothing to replace", async () => {
      const { story, chain, run } = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING });
      // Something of the person's own that the node doesn't show: the app asks for the same nonce.
      chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      await run("swap", 1);
      expect(story.log.join()).toContain("at nonce 6 instead of 5");
      expect(usesOwnNonces(YOU)).toBe(true);
    });

    test("cancelled in the wallet: it waits for the block of the cancellation, not for the nonce we asked for", async () => {
      const will = { mines: false, isVisible: false };
      const { story, chain, run, retry, said, moved, ...rest } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will,
      });
      const other = chain.add({ from: YOU, nonce: 5, to: YOU, data: "0x", isVisible: false });
      const receipt = story.receipt.bind(story);
      vi.spyOn(story, "receipt").mockImplementationOnce((...args) => {
        chain.mine(other);
        chain.mineEmpty(10);
        chain.mine(chain.add({ from: YOU, nonce: 6, to: YOU, data: "0x" }));
        return receipt(...args);
      });
      await run("swap", 1);
      expect(usesOwnNonces(YOU)).toBe(true);
      rest.will({});
      const ours = chain.waiting[0];
      vi.mocked(sleep).mockImplementationOnce(async () => {
        chain.undo(1);
        chain.mine(ours);
      });
      await retry("run-1");
      story.finish();
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test("with nothing earlier open it is no problem", async () => {
      const { run, said } = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: {} });
      await run("two-swaps", 1, 2);
      expect([said("run-1"), said("run-1", 1)]).toEqual(["success", "success"]);
    });
  });

  describe("a run of an earlier version", () => {
    /** As such a version saved it: no prices, no attempt, and no note about what was sent for the request before. */
    const asOld = (state: ConsolidationState): ConsolidationState => ({
      ...state,
      metadata: {
        ...state.metadata,
        safe: {
          proposals: Object.fromEntries(
            Object.entries(state.metadata?.safe?.proposals ?? {}).map(([id, { sentBefore: _, ...record }]) => [
              id,
              record,
            ]),
          ),
        },
      },
      prices: undefined,
      plan: state.plan.map(({ attempt: _, ...step }) => ({
        ...step,
        transactionHash: undefined,
        retryHints: undefined,
      })),
    });

    const withoutList = (story: Story) => {
      const runs = localStorage.getItem("octocash:consolidations") as string;
      localStorage.setItem("octocash:consolidations", asBefore(runs));
      localStorage.removeItem("octocash:sends");
      story.reload();
      story.show([...story.runs.keys()]);
    };

    test.each<[string, Partial<Will>]>([
      ["rejected", { rejects: true }],
      ["closed the tab on", { closes: true, neverSends: true }],
    ])("a Safe's payment that they %s when it was sent again: the next try needs its own yes", async (_name, then) => {
      const { story, chain, run, retry, resume, save, said, will } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-pay", 1);
      await retry("run-1");
      will(then);
      const state = save("run-1");
      await story.execute(withSendAgain(state) as ConsolidationState, undefined, answerOf(state));
      expect(story.asked).toBe(2);
      chain.executeOther(OTHER);
      chain.mineEmpty(100);
      will({});
      // What is known of the request doesn't settle it either, apart from what the gate asks.
      const step = save("run-1").plan[0];
      const copy = { ...structuredClone(save("run-1")) };
      const sent = {
        ...step,
        sendAgain: undefined,
        attempt: undefined,
        transactionHash: undefined,
        retryHints: undefined,
      };
      expect(await settleProposal(sent, step.execution as SafeStepExecution, copy)).toEqual({ kind: "uncertain" });
      if (save("run-1").status === "executing") await resume("run-1");
      else await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 2]);
    });

    test("a shared Safe without a record of its request: Check again never makes another one", async () => {
      const { story, run, retry, save, said } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
      await run("safe-swap", 1);
      const { safe: _, ...metadata } = save("run-1").metadata ?? {};
      story.save({ ...asOld(save("run-1")), metadata } as ConsolidationState);
      withoutList(story);
      const { size } = story.chain.requests;
      for (let i = 0; i < 3; i++) {
        await retry("run-1");
        expect([said("run-1"), story.chain.requests.size]).toEqual(["SEND_UNCERTAIN", size]);
      }
    });

    test("what its step sent is only known after the first answer, and the page says so", async () => {
      const { story, run, retry, save, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      await retry("run-1");
      withoutList(story);
      will({});
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      // That is a new question, so it can be answered at once.
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    describe("a smart wallet's bundle that never got an answer, with another one sent after it", () => {
      const _TITLE = "An older transaction may still be waiting";
      /** The first bundle still waits, the person agreed to a second one, and the record only has that. */
      const begin = async (kind: Kind, isOld = true) => {
        const all = start({ kinds: kindsOf(kind), will: { ...PENDING, closes: true, neverSends: false } });
        await all.run(kind, 1);
        all.will({});
        await all.resume("run-1");
        await all.goOn("run-1");
        expect([all.said("run-1"), all.story.asked]).toEqual(["success", 2]);
        if (isOld) withoutList(all.story);
        return all;
      };

      test.each<[string, (all: Awaited<ReturnType<typeof begin>>) => Promise<string>]>([
        ["for other tokens", ({ run }) => run("smart-bridge", 2)],
        ["for another wallet", ({ run }) => run("swap", 1)],
        [
          "a day later",
          ({ run }) => {
            vi.setSystemTime(Date.now() + 86_400_000);
            return run("smart-swap", 1);
          },
        ],
      ])("no question %s", async (_name, then) => {
        const { story, said, ...all } = await begin("smart-swap");
        await then({ story, said, ...all });
        expect([said("run-2"), story.asked]).toEqual(["success", 3]);
      });

      test.each<Kind>(["swap", "safe-swap"])("no question for a %s of an earlier version", async (kind) => {
        const { story, run, said } = start({ kinds: kindsOf(kind), will: {} });
        await run(kind, 1);
        withoutList(story);
        await run(kind, 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 2]);
      });

      test("no question for a run of this version: the list has the first one, or it was over", async () => {
        const { story, run, said } = start({ kinds: SMART_KINDS, will: {} });
        await run("smart-swap", 1);
        story.reload();
        await run("smart-swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 2]);
      });

      test.each([
        ["it paid", false, 0, true],
        ["it only approved, so nothing that pays can be missing", true, 0, false],
        ["it was done a day ago", false, 86_400_001, false],
      ])("noted only for what paid in the last day: %s", async (_name, isApproval, later, isNoted) => {
        const { story, run } = start({ kinds: SMART_KINDS, will: {} });
        await run("smart-swap", 1);
        withoutList(story);
        const { metadata, ...state } = story.runs.get("run-1") as ConsolidationState;
        const bundles = Object.entries(metadata?.smart?.bundles ?? {}).map(([key, bundle]) => [
          key,
          { ...bundle, ...(isApproval ? { isApproval } : {}) },
        ]);
        expect(bundles.length).toBeGreaterThan(0);
        localStorage.removeItem("octocash:sends");
        vi.setSystemTime(Date.now() + later);
        importOldSends([{ ...state, metadata: { ...metadata, smart: { bundles: Object.fromEntries(bundles) } } }]);
        expect(allSends().some(({ isGuess }) => isGuess)).toBe(isNoted);
      });
    });

    test("the same run goes on with its second swap, and nothing more is asked", async () => {
      const { story, run, retry, said, moved } = start({ kinds: SMART_KINDS, isLoose: true, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { rejects: true });
      await run("smart-multi", 1, 2);
      expect(said("run-1")).toBe("USER_REJECTED");
      withoutList(story);
      await retry("run-1");
      expect([said("run-1"), moved(1), moved(2)]).toEqual(["success", 1, 1]);
    });

    test("a swap whose calls weren't saved lost its nonce to an approval: that is no swap, so it is over", async () => {
      const { story, chain, run, said, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      expect(stored.sends).toMatchObject([{ nonce: 5, isNonceSeen: true }]);
      const sends = stored.sends.map((one: OpenSend) => ({ ...one, content: undefined }));
      localStorage.setItem("octocash:sends", JSON.stringify({ ...stored, sends }));
      chain.waiting = [];
      const data = `0x095ea7b3${"0".repeat(128)}` as Hex;
      chain.mine(chain.add({ from: YOU, nonce: 5, to: DAI, data }));
      chain.mineEmpty(10);
      will({});
      await run("swap", 1);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
    });

    test("two swaps: its approval isn't taken for a payment", async () => {
      const { story, chain, run, said, will } = start({ kinds: WALLET_KINDS, approves: true, will: PENDING });
      story.tokens.set(2, USDC);
      await run("multi", 1, 2);
      expect(chain.waiting.map(({ data }) => data.slice(0, 10))).toEqual(["0x095ea7b3"]);
      chain.mine(chain.waiting[0]);
      chain.mineEmpty(10);
      withoutList(story);
      will({});
      await run("multi", 1, 2);
      expect(said("run-2")).toBe("success");
    });

    describe("a step with two payments is done, the list is gone, and the network undoes both", () => {
      test("a step with one payment saves nothing more than its hash", async () => {
        const { save, run } = start({ kinds: WALLET_KINDS, will: {} });
        await run("swap", 1);
        expect(save("run-1").results.w1).not.toHaveProperty("alsoSent");
      });
    });

    test.each<Kind>(["safe-pay", "safe-swap"])("%s: our own wallet executed it, so nothing is asked", async (kind) => {
      const { story, run, said } = start({ kinds: SAFE_KINDS, will: {} });
      await run(kind, 1);
      withoutList(story);
      await run(kind, 2);
      expect([said("run-2"), story.asked]).toEqual(["success", 2]);
    });

    test("a Safe with one signature: with only its record left, it goes out again after the answer", async () => {
      const { story, run, retry, said } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-swap", 1);
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      withoutList(story);
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
    });

    test.each([true, false])(
      "an approval took the nonce of the swap, and is no payment (in the record: %s)",
      async (isNamed) => {
        const { story, chain, save, run, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
        await run("swap", 1);
        const data = `0x095ea7b3${"0".repeat(128)}` as Hex;
        const approval = chain.add({ from: YOU, nonce: 5, to: DAI, data });
        chain.mine(approval);
        const state = save("run-1");
        const [step] = state.plan;
        const attempt = step.attempt as SendAttempt;
        const sent = [...attempt.sent, ...(isNamed ? [{ hash: approval.hash, isFinalCall: false, item: 0 }] : [])];
        story.save({ ...state, plan: [{ ...step, attempt: { ...attempt, sent } }] });
        chain.mineEmpty(chain.lag + 1);
        withoutList(story);
        will({});
        await run("swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["success", 2]);
        story.finish();
        expect(moved(1)).toBe(1);
      },
    );

    test("a Safe's request with the sender's mark isn't over when its number is used", async () => {
      const { story, chain, run, save, retry, said, moved } = start({ kinds: SAFE_KINDS, will: PENDING });
      await run("safe-swap", 1);
      localStorage.clear();
      story.save(asOld(save("run-1")));
      chain.executeOther(OTHER);
      chain.mineEmpty(5);
      story.script = { kinds: SAFE_KINDS, will: {} };
      await retry("run-1");
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(story.asked).toBe(1);
      story.finish();
      expect(moved(1)).toBe(1);
    });

    test("one where nothing was asked goes on as before", async () => {
      const { story, run, save, retry, said } = start({ kinds: SAFE_KINDS, will: { rejects: true } });
      await run("safe-swap", 1);
      localStorage.clear();
      story.save({ ...asOld(save("run-1")), metadata: undefined });
      story.script = { kinds: SAFE_KINDS, will: {} };
      await retry("run-1");
      expect(said("run-1")).toBe("success");
    });
  });

  test("the sender approved on chain, somebody else executes, and one signature becomes enough", async () => {
    const { story, chain, save, run, retry, moved, will } = start({ kinds: SAFE_KINDS, threshold: 2, will: {} });
    await run("safe-swap", 1);
    const [request] = chain.requests.values();
    chain.approve(request, SECOND);
    // That wallet sends it as well.
    for (const { execution } of save("run-1").plan) {
      if (execution?.via === "safe") execution.executorAddress = SECOND;
    }
    will(PENDING);
    await retry("run-1");
    expect(story.asked).toBe(1);
    expect(chain.waiting).toHaveLength(1);
    expect(chain.executeRequest(request, OTHER)).toBe(true);
    chain.setThreshold(1);
    expect(chain.tryOut(chain.waiting[0])).toEqual([]); // ours can't do anything at the next number
    story.finish();
    expect(moved(1)).toBe(1);
  });

  describe("one gate for every request", () => {
    /** The wallet gets only the nth request from now on as `will` says. */
    const _land = ({ chain }: Story) => {
      while (chain.waiting.some((tx) => (tx.bundle ? chain.mineBundle(tx) : chain.mine(tx))));
    };
    const DAY = 86_400_000;

    test("R2: a first swap that was seen to work isn't news for a later run", async () => {
      const { story, run, said, skip } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      onRequest(story, 2, { rejects: true });
      await run("multi", 1, 2);
      await skip("run-1");
      vi.setSystemTime(Date.now() + DAY);
      await run("swap", 3);
      expect(said("run-2")).toBe("success");
    });

    test.each(["{oops", "[]", '{"sends":[null]}', '{"sends":[{"id":"x"}]}', '{"sends":"gone"}'])(
      "R3: damaged memory %s isn't an empty one",
      async (raw) => {
        const { story, run, retry, said, moved, will } = start({
          kinds: WALLET_KINDS,
          will: { ...PENDING, isVisible: false },
        });
        await run("swap", 1);
        localStorage.setItem("octocash:sends", raw);
        story.isDamaged = true;
        will(PENDING);
        await run("swap", 1);
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        await retry("run-2"); // that alone is no answer
        expect([said("run-2"), story.asked]).toEqual(["EARLIER_SENDS_UNREADABLE", 1]);
        // The question comes once.
        await retry("run-2", true);
        expect(said("run-2")).not.toBe("EARLIER_SENDS_UNREADABLE");
        story.finish();
        expect(moved(1)).toBe(2); // once for each run
        await run("swap", 2);
        expect(said("run-3")).not.toBe("EARLIER_SENDS_UNREADABLE");
      },
    );

    test("R3: with damaged memory a step isn't called done before the question", async () => {
      const { story, chain, run, retry, said, moved } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      chain.mine(chain.waiting[0]);
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      await retry("run-1");
      expect(said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
      await retry("run-1", true);
      expect(said("run-1")).not.toBe("EARLIER_SENDS_UNREADABLE");
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test("nor is one of a step that never asked a wallet", async () => {
      const { story, chain, run, retry, said, save } = start({ kinds: kindsOf("safe-pay"), will: { refuses: true } });
      chain.setThreshold(2);
      await run("safe-pay", 1);
      chain.executeOther(OTHER);
      story.down.add("safe");
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 0]);
      await story.sendAgain(save("run-1"), 1);
      expect(save("run-1").payment?.earlierTries).toMatchObject([{ isListed: true, hashes: [] }]);
    });

    describe("a step is done, and full storage can't say so", () => {
      const KINDS: Kind[] = ["swap", "pay", "smart-swap", "smart-pay", "safe-swap", "safe-pay"];
      /** There is no room to store a run as done, until the returned function is called. */
      const keepOut = () => {
        const original = vi.mocked(Storage.prototype.setItem).getMockImplementation() as typeof setItem;
        vi.mocked(Storage.prototype.setItem).mockImplementation(function (this: Storage, key, value) {
          const isDone = key === "octocash:consolidations" && value.includes('"status":"success"');
          if (isDone) throw new DOMException("full", "QuotaExceededError");
          original.call(this, key, value);
        });
        return () => void vi.mocked(Storage.prototype.setItem).mockImplementation(original);
      };
      const reload = (story: Story) => {
        forgetUnsavedSends();
        forgetUnsavedConsolidations();
        for (const [id, state] of Object.entries(getSnapshot())) story.runs.set(id, structuredClone(state));
      };

      test.each(KINDS)("%s: nobody is asked in the same tab, nor once it is stored", async (kind) => {
        const { story, run, said } = start({ kinds: kindsOf(kind), will: {} });
        const makeRoom = keepOut();
        await run(kind, 1);
        await run(kind, 2);
        expect(said("run-2")).toBe("success");
        makeRoom();
        await run(kind, 3);
        reload(story);
        await run(kind, 4);
        expect([said("run-3"), said("run-4")]).toEqual(["success", "success"]);
      });
    });

    test("R4: when there is no room at all nothing is deleted", async () => {
      const { story, run, save } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      const old = save("run-1");
      const [step] = old.plan;
      if (step.attempt) delete step.attempt.isListed;
      localStorage.clear();
      story.save(old);
      const before = { ...localStorage };
      const original = vi.mocked(Storage.prototype.setItem).getMockImplementation() as typeof setItem;
      vi.mocked(Storage.prototype.setItem).mockImplementation(function (this: Storage, key, value) {
        if (key === "octocash:sends") throw new DOMException("full", "QuotaExceededError");
        original.call(this, key, value);
      });
      expect(story.clearHistory()).toBe(false);
      vi.mocked(Storage.prototype.setItem).mockImplementation(original);
      expect({ ...localStorage }["octocash:consolidations"]).toBe(before["octocash:consolidations"]);
      expect(Object.keys(getSnapshot())).toEqual(["run-1"]);
    });

    test("R6: a swap that failed doesn't hold up a payment in another token", async () => {
      const { chain, run, said } = start({ kinds: WALLET_KINDS, will: {} });
      chain.breakNext();
      await run("swap", 1);
      vi.mocked(sleep).mockClear();
      await run("pay", 2);
      expect([said("run-2"), vi.mocked(sleep).mock.calls.length]).toEqual(["success", 0]);
    });

    test("R7: a swap leaves a payment in another token that waits alone", async () => {
      const { story, run, said, moved, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("pay", 1);
      will(PENDING);
      await run("swap", 2);
      expect(said("run-2")).toBe("TIMEOUT");
      story.finish();
      expect([moved(1), moved(2)]).toEqual([1, 1]);
    });

    test("a wallet that refuses a replacement doesn't take back the first request", async () => {
      const { story, run, said, retry, goOn, will } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      will({ rejects: true });
      await retry("run-1"); // only looks
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["USER_REJECTED", 2]);
      const [step] = (story.runs.get("run-1") as ConsolidationState).plan;
      expect(step.attempt?.sent).toHaveLength(1);
      expect(openSends()).toHaveLength(1);
    });

    test("a Safe's swap that its own run executed is over, and no other run hears of it", async () => {
      const { story, chain, run, retry, said, will } = start({
        kinds: SAFE_KINDS,
        threshold: 2,
        will: { rejects: true },
      });
      await run("safe-swap", 2);
      will({});
      await run("safe-swap", 1);
      will({ rejects: true });
      await retry("run-1"); // it takes over what run-2 posted
      expect(openSends().filter(({ isPosted }) => isPosted)).toHaveLength(1);
      will({});
      chain.setThreshold(1);
      await retry("run-2");
      expect([said("run-2"), story.asked > 0, openSends()]).toEqual(["success", true, []]);
    });

    test("a request without an answer may still go through after its replacement failed", async () => {
      const { save, run, goOn, resume, will } = start({ kinds: WALLET_KINDS, will: { ...PENDING, closes: true } });
      await run("swap", 1);
      await resume("run-1");
      will({ fails: true });
      await goOn("run-1");
      const [{ id, attempt }] = save("run-1").plan;
      expect(attempt?.reverted).toHaveLength(1);
      expect(runOutcome(save("run-1")).steps.get(id)?.mayBeSent).toBe(true);
    });

    test("a nonce that no node shows proves nothing about the earlier ones", async () => {
      const { story, run, retry, will } = start({ kinds: WALLET_KINDS, ignoresNonce: true, will: PENDING });
      await run("swap", 1);
      will({ ...PENDING, isVisible: false });
      await run("swap", 1);
      await retry("run-2", true);
      expect(openSends().map(({ isNonceRefused }) => isNonceRefused)).toEqual([undefined, undefined]);
      expect(story.asked).toBe(2);
    });

    test("with the claims lost, nobody takes an equal payment for its own", async () => {
      const { story, run, resume, said, will } = start({
        kinds: WALLET_KINDS,
        will: { closes: true, isVisible: false },
      });
      await run("pay", 1);
      const first = story.runs.get("run-1") as ConsolidationState;
      will({});
      await run("pay", 1);
      story.clearHistory();
      story.save(first);
      localStorage.setItem("octocash:sends", "{oops");
      story.isDamaged = true;
      acceptIncomplete();
      const { asked } = story;
      await resume("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", asked]);
    });
  });

  test.each([false, true])(
    "a node that can't be read doesn't show that something was undone (asked about the same tokens: %s)",
    async (isSame) => {
      const { story, run, said, will } = start({ kinds: SAFE_KINDS, will: { answersLate: true } });
      await run("safe-pay", 1); // its answer had no hash, so its entry stays beside what did the step
      expect(allSends()).toMatchObject([{ isBeside: true }]);
      story.forgetBlocks();
      const stored = JSON.parse(localStorage.getItem("octocash:sends") as string);
      for (const one of stored.sends) one.doneBy = { hash: one.doneBy.hash };
      localStorage.setItem("octocash:sends", JSON.stringify(stored));
      will({});
      story.tokens.set(2, isSame ? DAI : USDC);
      story.down.add("nonce");
      await run("safe-pay", 2);
      story.down.clear();
      await run("safe-pay", 3);
      expect(said("run-3")).toBe("success");
    },
  );

  test("two deposits of a smart wallet that were only seen to work later are no news to the next run", async () => {
    const { story, chain, run, retry, said, will } = start({ kinds: SMART_KINDS, will: { mines: false } });
    const mineAll = () => {
      for (const tx of [...chain.waiting]) chain.mineBundle(tx);
    };
    await run("smart-gas", 1, 2);
    mineAll();
    await retry("run-1");
    mineAll();
    await retry("run-1");
    expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    expect(openSends()).toEqual([]);
    will({});
    await run("smart-gas", 3, 4);
    expect(said("run-2")).toBe("success");
  });

  describe("the page is reloaded before it could say what the gate found", () => {
    /** The state with the message is never stored, and nobody sees it. */
    const unseen = async (story: Story, act: () => Promise<unknown>) => {
      const save = story.save.bind(story);
      story.save = (state) => {
        if (state.plan.every(({ status }) => status !== "failed")) return save(state);
        story.closeTab();
        return true;
      };
      await act();
      story.save = save;
    };

    test("a step that can't tell what it sent still asks first", async () => {
      const { story, resume, run, said, will } = start({ kinds: SMART_KINDS, will: { closes: true, mines: false } });
      await run("smart-swap", 1);
      will({});
      await unseen(story, () => resume("run-1"));
      await resume("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(story.asked).toBe(1);
    });
  });

  describe("a finished step whose block is undone", () => {
    type Finish = { kind: Kind; threshold?: number };
    /** A run that is done for `wishes`. With co-owners the second one signs, and then you send it. */
    const finished = async ({ kind, threshold = 1 }: Finish, ...wishes: number[]) => {
      const started = start({ kinds: kindsOf(kind), threshold, will: {} });
      const { chain, run, retry, save, said } = started;
      const complete = async (...own: number[]) => {
        const id = await run(kind, ...own);
        if (threshold === 2 && said(id) !== "success") {
          for (const request of chain.requests.values()) chain.sign(request, SECOND);
          await retry(id);
        }
        return id;
      };
      const id = await complete(...wishes);
      expect(save(id).status).toBe("completed");
      return { ...started, complete };
    };
    const reload = () => {
      forgetUnsavedSends();
      forgetUnsavedConsolidations();
    };
    /** `isReplaced`: its wallet is asked to give the new one the same nonce. */
    const CASES: [string, Finish, boolean][] = [
      ["a normal wallet", { kind: "pay" }, true],
      ["a smart wallet", { kind: "smart-pay" }, false],
      ["a Safe with one signature", { kind: "safe-pay" }, true],
      ["a Safe with co-owners", { kind: "safe-pay", threshold: 2 }, false],
      ["a swap", { kind: "swap" }, true],
      ["a swap of a smart wallet", { kind: "smart-swap" }, false],
      ["a swap of a Safe", { kind: "safe-swap" }, true],
      ["a swap of a Safe with co-owners", { kind: "safe-swap", threshold: 2 }, false],
    ];

    test.each(CASES)("%s: while nothing is undone there is no question and no wait", async (_name, how) => {
      const { story, chain, complete, save } = await finished(how, 1);
      const requests = story.asked;
      const node = story.node();
      const getTransactionReceipt = vi.fn(node.getTransactionReceipt);
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getTransactionReceipt } as never);
      const old = chain.mined(save("run-1").plan[0].transactionHash as Hex)?.tx.hash;
      const looks = () => getTransactionReceipt.mock.calls.filter(([{ hash }]) => hash === old).length;
      await complete(2);
      expect(save("run-2").status).toBe("completed");
      expect(story.asked).toBe(requests * 2);
      expect(sleep).not.toHaveBeenCalled();
      expect(openSends()).toEqual([]);
      expect(looks()).toBe(0);
    });

    test("other tokens aren't held up, and nothing is asked about it", async () => {
      const { story, run, said } = await finished({ kind: "pay" }, 1);
      const getPublic = story.node();
      const getBlock = vi.fn(getPublic.getBlock);
      vi.mocked(getPublicClient).mockReturnValue({ ...getPublic, getBlock } as never);
      await run("swap", 2);
      expect(said("run-2")).toBe("success");
      expect(getBlock).not.toHaveBeenCalled();
    });

    describe("of an earlier version, so nobody knows its block", () => {
      /** As an earlier version left it: only the record of its run tells that it is done. */
      const imported = async (how: Finish) => {
        const started = await finished(how, 1);
        forgetFinished();
        reload();
        const mineAgain = () => {
          for (const tx of [...started.chain.waiting]) if (!tx.bundle) started.chain.mine(tx);
        };
        return { ...started, mineAgain };
      };
      const WALLETS: [string, Finish][] = [
        ["a normal wallet", { kind: "pay" }],
        ["a Safe", { kind: "safe-pay" }],
        ["a Safe with co-owners", { kind: "safe-pay", threshold: 2 }],
      ];

      test.each(WALLETS)("%s: one that was never missing raises no question", async (_name, how) => {
        const { complete, save } = await imported(how);
        for (const wish of [2, 3]) expect(save(await complete(wish)).status).toBe("completed");
        expect(sleep).not.toHaveBeenCalled();
      });
    });

    test("a node that can't give the final block: it stays on the list, without a question", async () => {
      const { story, chain, run, said } = await finished({ kind: "pay" }, 1);
      const before = finishedSends();
      chain.mineEmpty(10);
      const down = async () => {
        throw new Error("the node is down");
      };
      vi.mocked(getPublicClient).mockReturnValue({ ...story.node(), getBlock: down, getBlockNumber: down } as never);
      await run("pay", 2);
      expect(said("run-2")).toBe("success");
      expect(finishedSends()).toContainEqual(before[0]);
    });

    test("the next step of the same run isn't held up", async () => {
      const { story, save, run } = start({ kinds: WALLET_KINDS, will: {} });
      const node = story.node();
      const getBlock = vi.fn(node.getBlock);
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getBlock } as never);
      await run("two-swaps", 1, 2);
      expect(save("run-1").status).toBe("completed");
      expect(getBlock).not.toHaveBeenCalled();
    });
  });

  describe("what a wallet does with nonces", () => {
    /** The person clears the activity of the wallet: it goes by the last block again, while the nodes still have it. */
    const clearActivity = (chain: Story["chain"]) => {
      const forgotten = new Set(chain.waiting.map(({ hash }) => hash));
      const own = chain.nextNonce.bind(chain);
      chain.nextNonce = (wallet: Address) => {
        const all = chain.waiting;
        chain.waiting = all.filter(({ hash }) => !forgotten.has(hash));
        try {
          return own(wallet);
        } finally {
          chain.waiting = all;
        }
      };
    };

    test("the same in one run: after the first yes the next one asks again", async () => {
      const { story, chain, run, retry, goOn, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      clearActivity(chain);
      await goOn("run-1");
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
    });

    test("the same with Retry only: the last two don't both go through without a question", async () => {
      const { story, chain, run, retry, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      chain.waiting = [];
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      will({});
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
      story.finish();
    });

    test.each<Kind>([
      "swap",
      "two-swaps",
      "multi",
      "gas",
      "bridge",
      "safe-swap",
      "safe-batch",
      "safe-two",
      "safe-bridge",
    ])("%s is stuck: the page says that it waits, and only its own button goes on", async (kind) => {
      const wishes = countOf(kind) === 2 ? [1, 2] : [1];
      const { story, run, retry, save, said, will } = start({
        kinds: kindsOf(kind),
        threshold: 1,
        will: PENDING,
      });
      await run(kind, ...wishes);
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      const { title, message, isWaiting } = errorOf(save("run-1")) ?? {};
      expect([title, isWaiting]).toEqual(["Your transaction is still waiting", true]);
      expect(message).toMatch(/both can go through/);
      const { asked } = story;
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", asked]);
      await retry("run-1", true);
      expect(said("run-1")).toBe("success");
      expect(story.asked).toBeGreaterThan(asked);
    });

    test.each<Kind>(["pay", "far-pay", "safe-pay"])("%s is stuck: Check again and Send again", async (kind) => {
      const { story, run, retry, save, said, will } = start({
        kinds: kindsOf(kind),
        threshold: 1,
        will: PENDING,
      });
      await run(kind, 1);
      will({});
      await retry("run-1");
      expect(errorOf(save("run-1"))).toMatchObject({
        code: "PAYMENT_UNCERTAIN",
        title: "This payment is still waiting",
        isWaiting: true,
      });
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      await story.sendAgain(save("run-1"), 1);
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });

    test("of two payments one can never be told, and the nonce went to something else: it is sent again", async () => {
      const { story, run, retry, save, said, spendNonce } = start({
        kinds: WALLET_KINDS,
        will: PENDING,
      });
      await run("gas", 1, 2);
      await retry("run-1");
      expect(said("run-1")).toBe("SEND_UNCERTAIN");
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
      spendNonce();
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["TIMEOUT", 2]);
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
    });

    test("it was sent again, and can't be told either: the page doesn't say that nothing was sent", async () => {
      const { story, run, retry, save, said } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      await run("swap", 1);
      await retry("run-1");
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["NONCE_IGNORED", 2]);
      expect(errorOf(save("run-1"))?.isRepeated).toBeUndefined();
    });

    test("both tries paid the first of two: what is left can't be told, and the page says that nothing was sent", async () => {
      const { story, chain, run, retry, skip, save, said, will } = start({
        kinds: WALLET_KINDS,
        ignoresNonce: true,
        will: PENDING,
      });
      story.tokens.set(2, USDC);
      await run("multi", 1, 2);
      await retry("run-1");
      await retry("run-1", true);
      expect(story.asked).toBe(2);
      for (const tx of [...chain.waiting]) chain.mine(tx);
      will({});
      await retry("run-1", true);
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 2]);
      expect(errorOf(save("run-1"))).toMatchObject({ isRepeated: true, isPartUnknown: true });
      // Skipping the step is the way on.
      await skip("run-1");
      expect([save("run-1").status, story.asked]).toEqual(["partial", 2]);
    });

    test("no node shows it: then the page only says that it can't tell", async () => {
      const { run, retry, save } = start({
        kinds: WALLET_KINDS,
        will: { ...PENDING, isVisible: false },
      });
      await run("swap", 1);
      await retry("run-1");
      expect(errorOf(save("run-1"))).toMatchObject({ code: "SEND_UNCERTAIN", title: "We can't tell if this was sent" });
    });

    // "in time" and "asked" are controls.
    test.each<[Kind, string]>([
      ["pay", "behind"],
      ["safe-pay", "behind"],
      ["swap", "behind"],
      ["pay", "in time"],
      ["pay", "asked"],
    ])("%s is mined, the answer is that its nonce was used, and one node is %s", async (kind, how) => {
      const { story, run, moved, will } = start({
        kinds: kindsOf(kind),
        ignoresNonce: how !== "asked",
        will: { answersLate: true, hidesNonce: false },
      });
      const read = vi.mocked(getPublicClient).getMockImplementation() as typeof getPublicClient;
      let isBehind = how !== "in time";
      vi.mocked(getPublicClient).mockImplementation((chainId) => {
        const client = read(chainId);
        const getCount = client.getTransactionCount;
        return {
          ...client,
          getTransactionCount: async (args: never) => {
            const count = await getCount(args);
            if (!isBehind || story.asked === 0 || count !== 6) return count;
            isBehind = false;
            will({});
            return 5; // a block behind, once
          },
        } as unknown as typeof client;
      });
      await run(kind, 1);
      story.finish();
      expect([story.asked, moved(1)]).toEqual([1, 1]);
    });

    test.each<[Kind, string]>([
      ["pay", "its own nonce"],
      ["swap", "its own nonce"],
      ["safe-pay", "its own nonce"],
      ["safe-swap", "its own nonce"],
      ["pay", "as asked"],
      ["safe-pay", "as asked"],
    ])("%s: the tab closes before the answer, and Resume with a wallet that chooses %s", async (kind, how) => {
      const { story, run, resume, said, moved, will } = start({
        kinds: kindsOf(kind),
        ignoresNonce: how !== "as asked",
        will: { closes: true, neverSends: false, mines: false },
      });
      await run(kind, 1);
      story.reload();
      will({});
      await resume("run-1");
      if (how !== "as asked") expect(said("run-1")).toBe(kind.endsWith("pay") ? "PAYMENT_UNCERTAIN" : "SEND_UNCERTAIN");
      story.finish();
      expect(moved(1)).toBeLessThanOrEqual(1);
    });

    test("a node that is a moment behind an approval doesn't stop the run", async () => {
      const { story, chain, run, said, will } = start({ kinds: WALLET_KINDS, approves: true, will: {} });
      Object.assign(chain, { lag: 60 }); // Ethereum: longer than the minute that the gate waits
      chain.mineEmpty(60);
      will({});
      const read = vi.mocked(getTransactionCount).getMockImplementation() as typeof getTransactionCount;
      let count = 0;
      vi.mocked(getTransactionCount).mockImplementation((...args) =>
        ++count === 2 ? Promise.resolve(5) : read(...args),
      );
      await run("swap", 1);
      expect([said("run-1"), story.asked]).toEqual(["success", 2]);
    });
  });

  describe("an equal request that waits in the Safe, or an equal payment of another account", () => {
    const SHARED = { kinds: SAFE_KINDS, threshold: 2 };

    test("a payment of another amount doesn't ask", async () => {
      const { chain, run } = start({ ...SHARED, will: {} });
      await run("safe-pay", 1);
      await run("safe-pay", 2);
      expect(chain.requests.size).toBe(2);
    });

    const _PAIRS: [Kind, Kind][] = [
      ["pay", "safe-pay"],
      ["safe-pay", "pay"],
      ["pay", "smart-pay"],
      ["smart-pay", "pay"],
      ["safe-pay", "smart-pay"],
    ];
  });

  describe("a finished transaction that was undone, and its nonce is free again", () => {
    /** Undone, and no node shows it, so the nonce looks unused. */
    const undo = (story: Story) => {
      story.undo(1);
      for (const tx of story.chain.waiting) tx.isVisible = false;
    };
    const _UNDONE = "The network undid an earlier transaction";
    const _entryOf = (state: ConsolidationState) => toHistoryEntry(state, { connected: [YOU], isRunning: () => false });

    test("nobody can read whether it is still there: it waits, and takes no nonce", async () => {
      const { story, run, said } = start({ kinds: WALLET_KINDS, will: {} });
      story.tokens.set(2, USDC);
      await run("pay", 1);
      undo(story);
      story.down.add("receipt");
      await run("swap", 2);
      expect([said("run-2"), story.asked]).toEqual(["NOT_FINAL", 1]);
    });

    test("it is still there, and the node that gives the nonce is behind: nothing is asked, and the next one is used", async () => {
      const { story, run, said, moved } = start({ kinds: WALLET_KINDS, will: {} });
      await run("pay", 1);
      const read = vi.mocked(getTransactionCount).getMockImplementation() as typeof getTransactionCount;
      vi.mocked(getTransactionCount).mockImplementation(async (...args) => Math.max((await read(...args)) - 1, 5));
      await run("swap", 2);
      expect([said("run-2"), story.asked, moved(1), moved(2)]).toEqual(["success", 2, 1, 1]);
    });
  });

  test("another tab sent it, with no room to save that in the run: this tab doesn't say that it wasn't sent", async () => {
    const { save, run } = start({ kinds: WALLET_KINDS, will: PENDING });
    await run("swap", 1);
    const state = save("run-1");
    const [{ attempt: _, transactionHash: __, retryHints: ___, ...step }] = state.plan;
    const results = { [step.id]: { ...state.results[step.id], transactionHash: undefined } };
    const error = { ...step.error, code: "RUN_NOT_SAVED" } as TransactionStep["error"];
    const older = { ...state, results, plan: [{ ...step, status: "skipped" as const, error }] };
    expect(runOutcome(older).steps.get(step.id)?.mayBeSent).toBe(true);
    localStorage.removeItem("octocash:sends");
    expect(runOutcome(older).steps.get(step.id)?.mayBeSent).toBe(false);
  });

  test("another tab did the step after this one only approved: this tab doesn't say that it wasn't sent", async () => {
    const { save, run } = start({ kinds: WALLET_KINDS, will: {} });
    await run("swap", 1);
    const state = save("run-1");
    expect(state.status).toBe("completed");
    const [{ transactionHash: _, executedAt: __, ...step }] = state.plan;
    const approval = {
      hash: `0x${"ab".repeat(32)}` as Hex,
      isFinalCall: false,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    };
    const attempt = { nonce: 5, startedAt: 1, sent: [approval], isListed: true } as TransactionStep["attempt"];
    const error = { code: "TIMEOUT", title: "", message: "" } as TransactionStep["error"];
    const stale = { ...state, results: {}, plan: [{ ...step, status: "skipped" as const, attempt, error }] };
    expect(runOutcome(stale).steps.get(step.id)?.mayBeSent).toBe(true);
    localStorage.removeItem("octocash:sends");
    expect(runOutcome(stale).steps.get(step.id)?.mayBeSent).toBe(false);
  });

  describe("what the memory lost or gave away", () => {
    describe("a payment that went out unseen, and then the list of what was sent was lost", () => {
      /** The tab closes after the wallet sent it, so it has no hash. Then the list is damaged as a whole. */
      const lose = async (raw: string, sent: Partial<Will>, between?: (s: ReturnType<typeof start>) => void) => {
        const s = start({ kinds: WALLET_KINDS, will: { closes: true, ...sent } });
        await s.run("pay", 1);
        between?.(s);
        localStorage.setItem("octocash:sends", raw);
        s.story.isDamaged = true;
        s.will({});
        await s.resume("run-1");
        expect(s.said("run-1")).toBe("EARLIER_SENDS_UNREADABLE");
        await s.retry("run-1", true);
        return s;
      };
      const DAMAGE = ["{oops", "[]", '{"sends":"gone"}'];

      // Minor 1 of review 5: the yes to "can't tell" sent it a second time.
      test.each(DAMAGE)("%s: what used its nonce shows that it went through, and nothing is asked", async (raw) => {
        const { said, moved, story } = await lose(raw, {});
        expect([said("run-1"), moved(1), story.asked]).toEqual(["success", 1, 1]);
      });

      test.each(DAMAGE)("%s: something else used its nonce, and it still asks", async (raw) => {
        const { said, moved, story } = await lose(raw, { neverSends: true }, ({ spendNonce }) => spendNonce());
        expect([said("run-1"), moved(1), story.asked]).toEqual(["PAYMENT_UNCERTAIN", 0, 1]);
      });

      test.each(DAMAGE)("%s: another run asked for that nonce too, and it still asks", async (raw) => {
        const { said, moved } = await lose(raw, {}, ({ story }) => {
          const other = story.build("pay", [1], "run-2");
          const attempt = { nonce: 5, startedAt: Date.now(), sent: [] };
          story.save({ ...other, status: "paused", plan: [{ ...other.plan[0], status: "failed", attempt }] });
        });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      });

      test.each(DAMAGE)("%s: it failed at its nonce, and it isn't taken for paid", async (raw) => {
        const { said, moved } = await lose(raw, { fails: true });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 0]);
      });

      test.each(DAMAGE)("%s: another run waits for an answer at another nonce, and it still asks", async (raw) => {
        const { said, moved } = await lose(raw, {}, ({ story }) => {
          const other = story.build("pay", [1], "run-2");
          const attempt = { nonce: 6, startedAt: Date.now(), sent: [] };
          story.save({ ...other, status: "paused", plan: [{ ...other.plan[0], status: "failed", attempt }] });
        });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      });

      test.each(DAMAGE)("%s: a run went from History since, and it still asks", async (raw) => {
        const { said, moved } = await lose(raw, {}, ({ story }) => {
          story.save({ ...story.build("pay", [1], "run-2"), status: "completed" });
          removeConsolidationRecord("run-2");
        });
        expect([said("run-1"), moved(1)]).toEqual(["PAYMENT_UNCERTAIN", 1]);
      });
    });

    describe("a storage that can't be read", () => {
      const deny = () =>
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
          throw new DOMException("denied", "SecurityError");
        });

      test("the page of a run still shows", async () => {
        const { run, save } = start({ kinds: WALLET_KINDS, will: {} });
        await run("swap", 1);
        const denied = deny();
        try {
          expect(runOutcome(save("run-1")).steps.get("w1")).toBeDefined();
        } finally {
          denied.mockRestore();
        }
      });

      test.each<Kind>(["swap", "pay", "safe-pay", "smart-swap"])(
        "%s: nothing is sent, and that is said",
        async (kind) => {
          const { story, run, save, said } = start({ kinds: kindsOf(kind), will: {} });
          const denied = deny();
          try {
            await run(kind, 1);
            expect([said("run-1"), save("run-1").status, story.asked]).toEqual(["RUN_NOT_SAVED", "paused", 0]);
          } finally {
            denied.mockRestore();
          }
        },
      );
    });

    test.each<Kind>(["smart-swap", "smart-pay", "pay", "safe-pay"])(
      "%s: all of it is gone, and History isn't",
      async (kind) => {
        const { story, run, said, will } = start({ kinds: kindsOf(kind), will: { mines: false, isVisible: false } });
        await run(kind, 1);
        localStorage.removeItem("octocash:sends");
        story.isDamaged = true;
        story.reload();
        will({});
        await run(kind, 1);
        expect(said("run-2")).toBe("EARLIER_SENDS_UNREADABLE");
        expect(story.asked).toBe(1);
      },
    );

    test("a swap that failed, and then an approval that waits: a new run doesn't ask about the swap", async () => {
      const { story, run, retry, said, will } = start({ kinds: SMART_KINDS, isLoose: true, will: { fails: true } });
      await run("smart-swap", 1);
      const [{ hash }] = story.issued;
      story.script = { kinds: SMART_KINDS, isLoose: true, approves: true, will: PENDING };
      for (let turn = 0; turn < 4 && story.asked < 2; turn++) await retry("run-1");
      expect([story.asked, story.issued[1].wishes]).toEqual([2, []]);
      await retry("run-1");
      will({});
      await run("smart-swap", 1);
      expect(said("run-2")).toBe("success");
      expect(allSends().some((one) => one.hashes.includes(hash))).toBe(false);
    });

    test("the question didn't fit in the run's record, so after a reload it is no yes", async () => {
      const { story, run, retry, goOn, resume, said } = start({ kinds: WALLET_KINDS, will: PENDING });
      await run("swap", 1);
      disk.isTooMuch = (key, value) => key === "octocash:consolidations" && value.includes("SEND_UNCERTAIN");
      await retry("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      disk.isTooMuch = undefined;
      story.reload();
      await resume("run-1");
      expect([said("run-1"), story.asked]).toEqual(["SEND_UNCERTAIN", 1]);
      await goOn("run-1");
      expect(story.asked).toBe(2);
    });

    test("a run that only asked for an approval has nothing that can be gone", async () => {
      const { story, run, said, will } = start({ kinds: WALLET_KINDS, approves: true, will: { closes: true } });
      await run("swap", 1);
      story.reload();
      will({});
      await run("pay", 2);
      expect(said("run-2")).toBe("success");
    });
  });

  describe("an equal payment that another run made after this one was planned", () => {
    const PAIRS: [Kind, Kind][] = [
      ["pay", "pay"],
      ["safe-pay", "safe-pay"],
      ["smart-pay", "smart-pay"],
      ["pay", "far-pay"],
    ];
    const HOW = ["rejected, then Retry", "planned, and started later"] as const;
    /** Run-1 or run-9 pays w1, made before run-2 pays it. Then the older one goes on. */
    const _older = async (first: Kind, second: Kind, how: (typeof HOW)[number]) => {
      const s = start({ kinds: kindsOf(first), will: how === "rejected, then Retry" ? { rejects: true } : {} });
      let id = "run-1";
      if (how === "rejected, then Retry") await s.run(first, 1);
      else {
        id = "run-9";
        s.story.wishesOf.set(id, { kind: first, wishes: [1] });
        s.story.runs.set(id, s.story.build(first, [1], id));
      }
      s.will({});
      vi.setSystemTime(Date.now() + 60_000);
      expect(s.said(await s.run(second, 1))).toBe("success");
      s.chain.mineEmpty(400);
      vi.setSystemTime(Date.now() + 60_000);
      const next = async () => {
        const state = s.save(id);
        await (state.status === "paused" ? s.retry(id) : s.story.execute(state));
      };
      return { ...s, id, next };
    };

    test.each(PAIRS.map(([, kind]) => kind))(
      "rent each month: a %s planned after the first one arrived asks nothing",
      async (kind) => {
        const { run, said, moved, story } = start({ kinds: kindsOf(kind), will: {} });
        await run(kind, 1);
        vi.setSystemTime(Date.now() + 30 * 86_400_000);
        const asked = story.asked;
        await run(kind, 1);
        expect([said("run-2"), moved(1), story.asked]).toEqual(["success", 2, asked + 1]);
      },
    );
  });

  describe("a run with nothing in its way", () => {
    test.each<[Kind, number[], number]>([
      ["swap", [1], 1],
      ["two-swaps", [1, 2], 2],
      ["pay", [1], 1],
      ["safe-swap", [1], 1],
      ["safe-batch", [1, 2], 1],
      ["safe-two", [1, 2], 2],
      ["safe-pay", [1], 1],
      ["smart-swap", [1], 1],
      ["smart-pay", [1], 1],
    ])("%s: no question, no wait, and nothing is left to remember", async (kind, wishes, requests) => {
      const { story, save, run } = start({ kinds: kindsOf(kind), will: {} });
      const node = story.node();
      const getBlock = vi.fn(node.getBlock);
      vi.mocked(getPublicClient).mockReturnValue({ ...node, getBlock } as never);
      for (let i = 0; i < 2; i++) {
        const id = await run(kind, ...wishes.map((wish) => wish + i * 10));
        expect(save(id).status).toBe("completed");
      }
      expect(story.asked).toBe(requests * 2);
      expect(sleep).not.toHaveBeenCalled();
      expect(getBlock).not.toHaveBeenCalled();
      expect(openSends()).toEqual([]);
    });

    test("Retry after the wallet refused asks nothing else", async () => {
      const { story, run, retry, said, will } = start({ kinds: WALLET_KINDS, will: { rejects: true } });
      await run("pay", 1);
      expect(openSends()).toEqual([]);
      will({});
      await retry("run-1");
      expect(said("run-1")).toBe("success");
      expect(story.asked).toBe(2);
      expect(sleep).not.toHaveBeenCalled();
    });
  });
});
