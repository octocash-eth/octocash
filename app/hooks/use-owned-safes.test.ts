// @vitest-environment node
import { madeSafe, PLAIN_INFO, REAL_CREATIONS, setupToL2, V130, V141, V150 } from "test/safe-creations";
import { type Address, getAddress, type Hex, keccak256, size, zeroAddress } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { getSafeInfo, getSafesByOwner, type SafeCreation, type SafeInfo } from "~/lib/api/safe-transaction-service";
import { isAtItsAddress } from "~/lib/safe-ownership";
import {
  discoverSafesForOwner,
  isOnlyYours,
  keepKnown,
  lastKnown,
  probeFailedChains,
  probeSafeAccount,
} from "./use-owned-safes";

vi.mock("~/lib/api/safe-transaction-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/api/safe-transaction-service")>()),
  getSafesByOwner: vi.fn(),
  getSafeInfo: vi.fn(),
}));

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const STRANGER = "0x9999999999999999999999999999999999999999" as Address;
const SAFE = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa" as Address;

beforeEach(() => {
  vi.mocked(getSafesByOwner).mockReset();
  vi.mocked(getSafeInfo).mockReset();
});

describe("discoverSafesForOwner", () => {
  test("dedupes across chains and probes every chain, flagging uncontrolled deployments", async () => {
    // The owner's Safe shows up in the by-owner query on mainnet and Base.
    vi.mocked(getSafesByOwner).mockImplementation(async (chainId) => (chainId === 1 || chainId === 8453 ? [SAFE] : []));
    // Deployments: mainnet + Base controlled; Gnosis is a replayed deployment
    // with a different owner set (never surfaced by getSafesByOwner there).
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
      if (chainId === 1 || chainId === 8453) {
        return { address: SAFE, owners: [OWNER], threshold: 1, nonce: 4, version: "1.4.1" };
      }
      if (chainId === 100) {
        return { address: SAFE, owners: [STRANGER], threshold: 2, nonce: 0, version: "1.3.0" };
      }
      return null;
    });

    const { safes, failedChainIds } = await discoverSafesForOwner(OWNER, [OWNER], 123);

    expect(safes).toHaveLength(1);
    expect(failedChainIds).toEqual([]);
    const [{ safe }] = safes;
    expect(safe).toMatchObject({ kind: "safe", address: SAFE, ownerAddress: OWNER, fetchedAt: 123 });
    expect(
      Object.keys(safe.deployments)
        .map(Number)
        .sort((a, b) => a - b),
    ).toEqual([1, 100, 8453]);
    expect(safe.deployments[1]).toMatchObject({ controlled: true, threshold: 1, version: "1.4.1" });
    expect(safe.deployments[100]).toMatchObject({ controlled: false, threshold: 2, owners: [STRANGER] });
  });

  test("a chain whose service errors is excluded from deployments (fail closed)", async () => {
    vi.mocked(getSafesByOwner).mockImplementation(async (chainId) => {
      if (chainId === 10) throw new Error("ExternalAPIError: 503");
      return chainId === 1 ? [SAFE] : [];
    });
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
      if (chainId === 10) throw new Error("ExternalAPIError: 503");
      if (chainId === 1) return { address: SAFE, owners: [OWNER], threshold: 1, nonce: 0, version: "1.4.1" };
      return null;
    });

    const { safes, failedChainIds } = await discoverSafesForOwner(OWNER, [OWNER]);
    const [{ safe }] = safes;
    expect(failedChainIds).toEqual([10]);
    expect(safe.deployments[10]).toBeUndefined();
    expect(safe.deployments[1]).toBeDefined();
  });

  test("throws when every by-owner request fails — throttling is not 'no safes'", async () => {
    vi.mocked(getSafesByOwner).mockRejectedValue(new Error("ExternalAPIError: 429"));

    await expect(discoverSafesForOwner(OWNER, [OWNER])).rejects.toThrow("ExternalAPIError: 429");
    expect(getSafeInfo).not.toHaveBeenCalled();
  });

  test("partial by-owner failures still return the safes the other chains found", async () => {
    vi.mocked(getSafesByOwner).mockImplementation(async (chainId) => {
      if (chainId === 1) return [SAFE];
      throw new Error("ExternalAPIError: 429");
    });
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) =>
      chainId === 1 ? { address: SAFE, owners: [OWNER], threshold: 1, nonce: 0, version: "1.4.1" } : null,
    );

    const { safes, failedChainIds } = await discoverSafesForOwner(OWNER, [OWNER]);
    expect(failedChainIds).not.toContain(1);
    expect(failedChainIds).toContain(10);
    expect(safes).toHaveLength(1);
    expect(safes[0].safe.address).toBe(SAFE);
  });

  test("names the networks that list a Safe for this owner but didn't give its owners", async () => {
    vi.mocked(getSafesByOwner).mockImplementation(async (chainId) => (chainId === 1 || chainId === 10 ? [SAFE] : []));
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
      if (chainId === 10 || chainId === 100) throw new Error("ExternalAPIError: 429");
      return chainId === 1 ? { address: SAFE, owners: [OWNER], threshold: 1, nonce: 0, version: "1.4.1" } : null;
    });

    const { safes, failedChainIds } = await discoverSafesForOwner(OWNER, [OWNER]);
    expect(safes[0].unreadChainIds).toEqual([10]);
    expect(safes[0].failedChainIds).toEqual([10, 100]);
    expect(failedChainIds).toEqual([10, 100]);
  });
});

describe("probeSafeAccount", () => {
  test("hydrates a safe from its address alone, computing controlled against the connected set", async () => {
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
      if (chainId === 1) return { address: SAFE, owners: [OWNER, STRANGER], threshold: 2, nonce: 7, version: "1.4.1" };
      if (chainId === 100) return { address: SAFE, owners: [STRANGER], threshold: 1, nonce: 0, version: "1.3.0" };
      return null;
    });

    const { safe } = await probeSafeAccount(SAFE, [OWNER], 42);

    expect(safe).toMatchObject({ kind: "safe", address: SAFE, ownerAddress: OWNER, fetchedAt: 42 });
    expect(safe.deployments[1]).toMatchObject({ controlled: true, threshold: 2 });
    expect(safe.deployments[100]).toMatchObject({ controlled: false });
    expect(getSafesByOwner).not.toHaveBeenCalled();
  });

  test("falls back to the provided owner when no deployment is controlled", async () => {
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) =>
      chainId === 1 ? { address: SAFE, owners: [STRANGER], threshold: 1, nonce: 0, version: "1.4.1" } : null,
    );

    const { safe } = await probeSafeAccount(SAFE, [OWNER], 42);
    expect(safe.ownerAddress).toBe(OWNER);
    expect(safe.deployments[1]).toMatchObject({ controlled: false });
  });
});

describe("a Safe that was read before", () => {
  let down: number[];
  const read = { address: SAFE, owners: [OWNER], threshold: 1, nonce: 0, version: "1.4.1" };
  beforeEach(() => {
    down = [];
    vi.mocked(getSafeInfo).mockImplementation(async (chainId) => {
      if (down.includes(chainId)) throw new Error("ExternalAPIError: 503");
      return chainId === 1 || chainId === 10 ? read : null;
    });
  });

  test("a network that fails now keeps what it said, only to show: the checked facts don't have it", async () => {
    const before = await probeSafeAccount(SAFE, [OWNER], 1);
    down = [10, 100];
    const now = keepKnown(before, await probeSafeAccount(SAFE, [OWNER], 2));
    expect(Object.keys(now.safe.deployments)).toEqual(["1"]);
    expect(now.failedChainIds).toEqual([10, 100]);
    expect(Object.keys(lastKnown(now).deployments)).toEqual(["1", "10"]);
    // It said that the Safe isn't there.
    expect(now.kept[100]).toBeNull();

    // And when it fails a second time.
    const later = keepKnown(now, await probeSafeAccount(SAFE, [OWNER], 3));
    expect(Object.keys(lastKnown(later).deployments)).toEqual(["1", "10"]);
  });

  test("a network that answers now wins from what was kept", async () => {
    const before = await probeSafeAccount(SAFE, [OWNER], 1);
    vi.mocked(getSafeInfo).mockResolvedValue(null);
    expect(lastKnown(keepKnown(before, await probeSafeAccount(SAFE, [OWNER], 2))).deployments).toEqual({});
  });

  test("when all fail, the wallet that signs for it stays known", async () => {
    const before = await probeSafeAccount(SAFE, [STRANGER, OWNER], 1);
    vi.mocked(getSafeInfo).mockRejectedValue(new Error("down"));
    const now = keepKnown(before, await probeSafeAccount(SAFE, [STRANGER, OWNER], 2));
    expect(now.safe.deployments).toEqual({});
    expect(lastKnown(now).ownerAddress).toBe(OWNER);
  });

  test("asking again asks only the networks that failed", async () => {
    down = [10];
    const before = await probeSafeAccount(SAFE, [OWNER], 1);
    down = [];
    vi.mocked(getSafeInfo).mockClear();
    const now = await probeFailedChains(before, [OWNER]);
    expect(vi.mocked(getSafeInfo).mock.calls.map(([chainId]) => chainId)).toEqual([10]);
    expect(Object.keys(now.safe.deployments)).toEqual(["1", "10"]);
    expect(now.failedChainIds).toEqual([]);
    // As old as its oldest part.
    expect(now.safe.fetchedAt).toBe(1);
  });
});

describe("isOnlyYours", () => {
  type Info = Partial<SafeInfo> | null | "down";
  type Creation = SafeCreation | null | "down";
  const made = madeSafe({ owners: [OWNER] });
  const creationOf = vi.fn<(chainId: number, safe: Address) => Promise<SafeCreation | null>>();

  /** A Safe on mainnet, and on OP Mainnet when `second` has something. Without more it is plain and only theirs. */
  interface Case {
    address?: Address;
    info?: Info;
    creation?: Creation;
    second?: { info?: Info; creation?: Creation };
    others?: Address[];
    connected?: Address[];
  }
  const only = async ({ address = made.address, info = {}, creation = made.creation, second, ...rest }: Case) => {
    const { others = [], connected = [OWNER] } = rest;
    const on = (chainId: number) =>
      chainId === 1 ? { info, creation } : chainId === 10 && second ? { info: {}, creation, ...second } : undefined;
    vi.mocked(getSafeInfo).mockImplementation(async (chainId, safe) => {
      const here = on(chainId)?.info ?? null;
      if (here === "down") throw new Error("down");
      return here && { ...PLAIN_INFO, address: safe, owners: [OWNER], threshold: 1, ...here };
    });
    creationOf.mockReset().mockImplementation(async (chainId) => {
      const here = on(chainId)?.creation ?? null;
      if (here === "down") throw new Error("503");
      return here;
    });
    return isOnlyYours(await probeSafeAccount(address, connected), others, creationOf);
  };

  test("the connected wallet is the only owner, now and when it was made, whoever made it", async () => {
    expect(await only({})).toBe(true);
    expect(await only({ second: {} })).toBe(true);
    expect(creationOf.mock.calls).toEqual([
      [1, made.address],
      [10, made.address],
    ]);
  });

  test.each<[string, Case]>([
    ["1 of 2", { info: { owners: [OWNER, STRANGER] } }],
    ["2 of 3", { info: { owners: [OWNER, STRANGER, SAFE], threshold: 2 } }],
    ["an owner who isn't connected", { connected: [STRANGER] }],
    ["another owner on a second network", { second: { info: { owners: [STRANGER] } } }],
    ["a network that couldn't be read", { second: { info: "down" } }],
    ["a module", { info: { modules: [STRANGER] } }],
    ["a module on a second network", { second: { info: { modules: [STRANGER] } } }],
    ["a guard", { info: { guard: STRANGER } }],
    ["a module guard", { info: { moduleGuard: STRANGER } }],
    ["an unknown implementation", { info: { masterCopy: STRANGER } }],
    ["an unknown handler", { info: { fallbackHandler: STRANGER } }],
    ["an unknown handler on a second network", { second: { info: { fallbackHandler: STRANGER } } }],
    ["no word about modules", { info: { modules: undefined } }],
    ["no word about a guard", { info: { guard: undefined } }],
    ["no word about a module guard", { info: { moduleGuard: undefined } }],
    ["no word about the implementation", { info: { masterCopy: undefined } }],
    ["no word about the handler", { info: { fallbackHandler: undefined } }],
    ["a Safe that isn't anywhere", { info: null }],
    [
      "the same short address as another one",
      { others: [getAddress(`${made.address.slice(0, 6)}${"3".repeat(32)}${made.address.slice(-4)}`.toLowerCase())] },
    ],
  ])("not with %s, and then its creation isn't asked for", async (_, what) => {
    expect(await only(what)).toBe(false);
    expect(creationOf).not.toHaveBeenCalled();
  });

  const changed = (change: Partial<SafeCreation>): Case => ({ creation: { ...made.creation, ...change } });
  const l2Of = (release: typeof V141) => setupToL2(release.l2Implementations[0]);

  test.each<[string, Case]>([
    ["another owner when it was made, who handed it over", madeSafe({ owners: [STRANGER] })],
    ["two owners when it was made", madeSafe({ owners: [OWNER, STRANGER] })],
    ["two owners when it was made who both had to sign", madeSafe({ owners: [OWNER, STRANGER], threshold: 2n })],
    ["a threshold of 0", madeSafe({ owners: [OWNER], threshold: 0n })],
    ["extra setup code", madeSafe({ owners: [OWNER], to: STRANGER, data: "0x12345678" })],
    [
      "an unknown contract that gets the call of the L2 helper",
      madeSafe({ owners: [OWNER], to: STRANGER, data: l2Of(V141) }),
    ],
    ["extra setup code without data", madeSafe({ owners: [OWNER], to: STRANGER })],
    [
      "the L2 helper with an unknown implementation",
      madeSafe({ owners: [OWNER], to: V141.l2Setup, data: setupToL2(STRANGER) }),
    ],
    [
      "the L2 helper with an implementation that isn't for L2",
      madeSafe({ owners: [OWNER], to: V141.l2Setup, data: setupToL2(V141.implementations[0]) }),
    ],
    [
      "the L2 helper with the implementation of another version",
      madeSafe({ owners: [OWNER], to: V141.l2Setup, data: l2Of(V150) }),
    ],
    [
      "the L2 helper with another call",
      madeSafe({ owners: [OWNER], to: V141.l2Setup, data: `0x12345678${l2Of(V141).slice(10)}` }),
    ],
    ["the L2 helper with more than its call", madeSafe({ owners: [OWNER], to: V141.l2Setup, data: `${l2Of(V141)}00` })],
    ["the L2 helper without a call", madeSafe({ owners: [OWNER], to: V141.l2Setup })],
    ["an unknown handler when it was made, and an official one now", madeSafe({ owners: [OWNER], handler: STRANGER })],
    [
      "an unknown implementation when it was made, and an official one now",
      madeSafe({ owners: [OWNER], implementation: STRANGER }),
    ],
    ["a payment to whoever made it", madeSafe({ owners: [OWNER], payment: 1n })],
    ["a setup call with more behind it", madeSafe({ owners: [OWNER], extra: "0x00" })],
    ["an unknown factory", madeSafe({ owners: [OWNER], factory: STRANGER })],
    ["clean data that belongs to another address", { address: madeSafe({ owners: [STRANGER] }).address }],
    ["another number in the creation", changed({ saltNonce: "2" })],
    ["no number in the creation", changed({ saltNonce: null })],
    ["a number that isn't one", changed({ saltNonce: "abc" })],
    ["a number that is too big", changed({ saltNonce: (2n ** 256n).toString() })],
    ["no implementation in the creation", changed({ masterCopy: null })],
    ["no setup call", changed({ setupData: null })],
    ["an empty setup call", changed({ setupData: "0x" })],
    ["a setup call that can't be read", changed({ setupData: "0x12345678" })],
    ["no creation data", { creation: null }],
    ["creation data that doesn't answer", { creation: "down" }],
    ["no creation data on a second network", { second: { creation: null } }],
    ["another creation on a second network", { second: { creation: madeSafe({ owners: [STRANGER] }).creation } }],
    [
      "clean data on a second network that belongs to another address",
      { second: { creation: madeSafe({ owners: [OWNER], saltNonce: 2n }).creation } },
    ],
  ])("not with %s", async (_, what) => {
    expect(await only(what)).toBe(false);
    expect(creationOf).toHaveBeenCalled();
  });

  test.each<[string, Case]>([
    [
      "no handler at all",
      { ...madeSafe({ owners: [OWNER], handler: zeroAddress }), info: { fallbackHandler: zeroAddress } },
    ],
    [
      "the L2 helper, which replaces the implementation",
      {
        ...madeSafe({ owners: [OWNER], to: V141.l2Setup, data: l2Of(V141) }),
        info: { masterCopy: V141.l2Implementations[0] },
      },
    ],
    [
      "the L2 helper of 1.5.0",
      {
        ...madeSafe({
          owners: [OWNER],
          to: V150.l2Setup,
          data: l2Of(V150),
          implementation: V150.implementations[0],
          factory: V150.factories[0],
          handler: V150.fallbackHandlers[0],
        }),
        info: { masterCopy: V150.l2Implementations[0], fallbackHandler: V150.fallbackHandlers[0] },
      },
    ],
    [
      "version 1.3.0 of the other factory",
      {
        ...madeSafe({
          owners: [OWNER],
          implementation: V130.l2Implementations[1],
          factory: V130.factories[1],
          handler: V130.fallbackHandlers[1],
        }),
        info: { masterCopy: V130.l2Implementations[1], fallbackHandler: V130.fallbackHandlers[1] },
      },
    ],
    [
      "addresses in another case",
      {
        info: { owners: [OWNER], masterCopy: PLAIN_INFO.masterCopy.toLowerCase() as Address },
        creation: { ...made.creation, factoryAddress: made.creation.factoryAddress.toLowerCase() as Address },
      },
    ],
    ["another Safe with another short address", { others: [made.address.toLowerCase() as Address, SAFE] }],
  ])("also with %s", async (_, what) => {
    expect(await only(what)).toBe(true);
  });

  test("not when a network failed the second time, also when it answered before", async () => {
    await only({ second: {} });
    const before = await probeSafeAccount(made.address, [OWNER]);
    await only({ second: { info: "down" } });
    const now = keepKnown(before, await probeSafeAccount(made.address, [OWNER]));
    expect(await isOnlyYours(now, [], creationOf)).toBe(false);
  });

  test("asking again for what failed keeps what was read before", async () => {
    await only({ second: { info: "down" } });
    const before = await probeSafeAccount(made.address, [OWNER]);
    await only({ second: {} });
    expect(await isOnlyYours(await probeFailedChains(before, [OWNER]), [], creationOf)).toBe(true);
  });
});

describe("the address of a Safe", () => {
  test.each(REAL_CREATIONS.map((real) => [real.name, real] as const))(
    "real creation: %s",
    (_, { address, creation }) => {
      expect(isAtItsAddress(address, creation)).toBe(true);
      expect(isAtItsAddress(SAFE, creation)).toBe(false);
      expect(isAtItsAddress(address, { ...creation, saltNonce: `${BigInt(creation.saltNonce) + 1n}` })).toBe(false);
    },
  );

  // As read from the factories with proxyCreationCode().
  test.each<[typeof V141, number, Hex]>([
    [V130, 486, "0x44425997c3cd3b9f0cd37ae80e154b1bfc14d921d252ee5368c53f1ccb5c932b"],
    [V141, 486, "0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f"],
    [V150, 438, "0x941b3e88811b2f33b8e26783c7407d2e978404581a21c9f07abf2cad9cb87e12"],
  ])("the creation code of $version", ({ proxyCreationCode }, bytes, hash) => {
    expect(size(proxyCreationCode)).toBe(bytes);
    expect(keccak256(proxyCreationCode)).toBe(hash);
  });
});
