// @vitest-environment node
import { describe, expect, test } from "vitest";
import { FAQ_ITEMS } from "./homepage";

describe("homepage fee FAQ", () => {
  test("homepage fee FAQ explains the one-time fee and conditional Delora fee", () => {
    const item = FAQ_ITEMS.find((i) => i.question === "Are there fees when consolidating?");
    expect(item?.answer).toContain("0.2% once per amount");
    expect(item?.answer).toContain("the next eligible swap or bridge");
    expect(item?.answer).toContain("0.15% on Delora swaps");
  });
});
