// @vitest-environment node
import { describe, expect, test } from "vitest";
import { FAQ_ITEMS } from "./homepage";

describe("homepage fee FAQ", () => {
  test("homepage fee FAQ mentions 0.1% and conditional Delora fee", () => {
    const item = FAQ_ITEMS.find((i) => i.question === "Are there fees when consolidating?");
    expect(item?.answer).toContain(
      "Yes. On top of gas fees, you'll pay: 0.1% on token swaps supporting Octocash, plus a 0.15% Delora protocol fee only when a swap is routed through Delora, around 0.01-0.02% for USDC bridges (0.13% when bridging out of Linea), as quoted live from Circle, and 0.25% when shielding into Railgun (charged by the Railgun protocol).",
    );
  });
});
