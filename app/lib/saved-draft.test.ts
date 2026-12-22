import { DAI_ADDRESS, makeToken, USDC_ETHEREUM, WALLET } from "test/test-helpers";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EMPTY_FORM, type RunRequest } from "./run-record";
import { forgetDraft, saveDraft, savedDraft } from "./saved-draft";

const request: RunRequest = {
  id: "run-1",
  kind: "payment",
  scope: { kind: "accounts" },
  sourceTokens: [makeToken(DAI_ADDRESS, 2n ** 90n, 1)],
  destinationToken: makeToken(USDC_ETHEREUM, 0n, 1),
  accounts: new Map([[WALLET.toLowerCase(), { kind: "eoa", address: WALLET } as never]]),
  form: { ...EMPTY_FORM, selection: ["a"], amounts: { a: "1.5" } },
  payment: { recipient: WALLET, amount: 5n },
};

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

test("comes back as it was, amounts and accounts included, but only under its own id", () => {
  saveDraft(request);
  expect(savedDraft("run-1")).toEqual(request);
  expect(savedDraft("run-2")).toBeNull();
  saveDraft({ ...request, id: "run-2" });
  expect(savedDraft("run-1")).toBeNull();
  forgetDraft();
  expect(savedDraft("run-2")).toBeNull();
});

test("what can't be read is no draft", () => {
  for (const raw of ["", "{", "null", '{"json":{"version":0,"request":{"id":"run-1"}}}', '{"json":{"version":1}}']) {
    sessionStorage.setItem("octocash:draft", raw);
    expect(savedDraft("run-1")).toBeNull();
  }
});

test("when it can't be saved, the one from before doesn't come back", () => {
  saveDraft(request);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  saveDraft({ ...request, sourceTokens: [makeToken(DAI_ADDRESS, 7n, 1)] });
  expect(savedDraft("run-1")).toBeNull();
});
