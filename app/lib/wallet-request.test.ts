import { expect, test } from "vitest";
import { isWalletAsking, watchWalletRequest } from "./wallet-request";

test("the wallet is asking until every request is answered, also with a refusal", async () => {
  let approve = () => {};
  let refuse = () => {};
  const first = new Promise<void>((resolve) => (approve = resolve));
  const second = new Promise<void>((_, reject) => (refuse = () => reject(new Error("rejected"))));
  watchWalletRequest(first);
  watchWalletRequest(second);
  expect(isWalletAsking()).toBe(true);

  approve();
  await first;
  expect(isWalletAsking()).toBe(true);

  refuse();
  await expect(second).rejects.toThrow("rejected");
  expect(isWalletAsking()).toBe(false);
});
