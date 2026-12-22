// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { issuePermission } from "../send-permission";
import {
  getPendingSafeTxs,
  getSafeCreation,
  getSafeInfo,
  getSafesByOwner,
  getSafeTx,
  getSafeTxsAtNonce,
  hasSafeTransactionService,
  proposeSafeTx,
} from "./safe-transaction-service";

const SAFE = "0x8CF60B289f8d31F737049B590b5E4285Ff0Bd1D1" as const;
const OWNER = "0x1111111111111111111111111111111111111111" as const;
const HASH = "0x10e5a5fd6fce284b5c52adeb98830fd78ef8e26eeba363ce8d49aa0d62556f86" as const;

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const json = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

beforeEach(() => {
  fetchMock.mockReset();
});

describe("hasSafeTransactionService", () => {
  test("covers all 8 supported chains, rejects unknown ones", () => {
    for (const chainId of [1, 10, 42161, 8453, 137, 130, 59144, 100]) {
      expect(hasSafeTransactionService(chainId)).toBe(true);
    }
    expect(hasSafeTransactionService(56)).toBe(false);
  });
});

describe("getSafesByOwner", () => {
  test("hits the per-chain host and unwraps the safes array", async () => {
    fetchMock.mockResolvedValueOnce(json({ safes: [SAFE] }));
    expect(await getSafesByOwner(100, OWNER)).toEqual([SAFE]);
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api.safe.global/tx-service/gno/api/v1/owners/${OWNER}/safes/`);
  });

  test("Polygon uses the pol slug (not matic)", async () => {
    fetchMock.mockResolvedValueOnce(json({ safes: [] }));
    await getSafesByOwner(137, OWNER);
    expect(fetchMock.mock.calls[0][0]).toContain("/tx-service/pol/");
  });

  test("throws a chain error for unsupported chains without fetching", async () => {
    await expect(getSafesByOwner(56, OWNER)).rejects.toThrow(/No Safe Transaction Service/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("getSafeInfo", () => {
  test("normalizes string nonces and null versions", async () => {
    fetchMock.mockResolvedValueOnce(json({ address: SAFE, owners: [OWNER], threshold: 2, nonce: "67", version: null }));
    expect(await getSafeInfo(1, SAFE)).toEqual({
      address: SAFE,
      owners: [OWNER],
      threshold: 2,
      nonce: 67,
      version: "unknown",
    });
  });

  test("says which modules and guard it has, and nothing when the service leaves them out", async () => {
    const body = { address: SAFE, owners: [OWNER], threshold: 1, nonce: 0, version: "1.4.1" };
    fetchMock.mockResolvedValueOnce(json({ ...body, modules: [OWNER], guard: SAFE }));
    expect(await getSafeInfo(1, SAFE)).toMatchObject({ modules: [OWNER], guard: SAFE });
    fetchMock.mockResolvedValueOnce(json(body));
    const info = await getSafeInfo(1, SAFE);
    expect(info?.modules).toBeUndefined();
    expect(info?.guard).toBeUndefined();
  });

  test("404 means not deployed there — returns null, not an error", async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: "Not found" }, 404));
    expect(await getSafeInfo(1, SAFE)).toBeNull();
  });

  test("5xx surfaces as a retryable ExternalAPIError", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await expect(getSafeInfo(1, SAFE)).rejects.toThrow(/ExternalAPIError/);
  });
});

describe("proposeSafeTx", () => {
  const payload = {
    to: SAFE,
    value: "0",
    data: "0x" as const,
    operation: 0 as const,
    safeTxGas: "0",
    baseGas: "0",
    gasPrice: "0",
    gasToken: "0x0000000000000000000000000000000000000000" as const,
    refundReceiver: "0x0000000000000000000000000000000000000000" as const,
    nonce: 66,
    contractTransactionHash: HASH,
    sender: OWNER,
    signature: "0xdeadbeef" as const,
  };

  const what = { chainId: 1, wallet: OWNER, safe: SAFE, number: 66, safeTxHash: HASH } as const;
  const allowed = () => issuePermission({ kind: "post", ...what });

  test("posts nothing without permission for this very request", async () => {
    const others = [
      issuePermission({ kind: "sign", ...what }),
      issuePermission({ kind: "post", ...what, chainId: 10 }),
      issuePermission({ kind: "post", ...what, number: 67 }),
      undefined as never,
    ];
    for (const permission of others) {
      await expect(proposeSafeTx(1, SAFE, payload, permission)).rejects.toThrow("Refused to ask for a post");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("POSTs the payload to the propose endpoint", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 201));
    await proposeSafeTx(1, SAFE, payload, allowed());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.safe.global/tx-service/eth/api/v1/safes/${SAFE}/multisig-transactions/`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toMatchObject({ contractTransactionHash: HASH, nonce: 66 });
  });

  test("a duplicate proposal (same safeTxHash already on the service) counts as success", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      text: async () => '{"nonFieldErrors":["Tx with safe-tx-hash ... already exists"]}',
    });
    await expect(proposeSafeTx(1, SAFE, payload, allowed())).resolves.toBeUndefined();
  });

  test("other rejections throw a SafeServiceError", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 422, text: async () => "Invalid signature" });
    await expect(proposeSafeTx(1, SAFE, payload, allowed())).rejects.toThrow(/SafeServiceError.*Invalid signature/);
  });

  test("without an answer it stops after 30 seconds, with an error that doesn't say it was refused", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const onError = vi.fn();
    proposeSafeTx(1, SAFE, payload, allowed()).catch(onError);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/^ExternalAPIError.*in time/) }),
    );
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe("getSafeTx / getSafeTxsAtNonce", () => {
  test("normalizes confirmations and nonce", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        safeTxHash: HASH,
        nonce: "66",
        isExecuted: true,
        isSuccessful: true,
        transactionHash: "0x9e7e",
        confirmations: null,
        confirmationsRequired: 3,
      }),
    );
    const tx = await getSafeTx(1, HASH);
    expect(tx).toMatchObject({ nonce: 66, confirmations: [], isExecuted: true });
  });

  test("getSafeTxsAtNonce queries by nonce and unwraps results", async () => {
    fetchMock.mockResolvedValueOnce(json({ results: [{ safeTxHash: HASH, nonce: 66, confirmations: null }] }));
    const txs = await getSafeTxsAtNonce(1, SAFE, 66);
    expect(fetchMock.mock.calls[0][0]).toContain(`/v1/safes/${SAFE}/multisig-transactions/?nonce=66`);
    expect(txs).toHaveLength(1);
    expect(txs[0].confirmations).toEqual([]);
  });
});

describe("getPendingSafeTxs", () => {
  const tx = (nonce: number, id = nonce) => ({ safeTxHash: `0x${id}`, nonce: String(nonce), confirmations: null });

  test("asks for what isn't executed, from a number on, with a checksummed address", async () => {
    fetchMock.mockResolvedValueOnce(json({ next: null, results: [tx(7), tx(8)] }));
    const txs = await getPendingSafeTxs(1, SAFE.toLowerCase() as typeof SAFE, 7);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.safe.global/tx-service/eth/api/v1/safes/${SAFE}/multisig-transactions/?executed=false&trusted=true&nonce__gte=7&ordering=nonce&limit=100`,
    );
    expect(txs).toMatchObject([
      { nonce: 7, confirmations: [] },
      { nonce: 8, confirmations: [] },
    ]);
  });

  test("more than 100 waiting: reads on from the last number, until the end", async () => {
    const all = [...Array.from({ length: 250 }, (_, i) => tx(7 + i)), tx(256, 999)];
    fetchMock.mockImplementation(async (url: string) => {
      const from = Number(new URL(url).searchParams.get("nonce__gte"));
      const rest = all.filter(({ nonce }) => Number(nonce) >= from);
      return json({ next: rest.length > 100 ? "more" : null, results: rest.slice(0, 100) });
    });
    const txs = await getPendingSafeTxs(1, SAFE, 7);
    expect(txs.map(({ safeTxHash }) => safeTxHash)).toEqual(all.map(({ safeTxHash }) => safeTxHash));
    expect(txs.at(-1)?.nonce).toBe(256);
  });

  test("a full page at one number doesn't keep it asking", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ next: "more", results: Array.from({ length: 100 }, (_, i) => tx(7, 1000 + i)) }))
      .mockResolvedValueOnce(json({ next: null, results: [tx(8)] }));
    expect((await getPendingSafeTxs(1, SAFE, 7)).at(-1)?.nonce).toBe(8);
    expect(fetchMock.mock.calls[1][0]).toContain("nonce__gte=8");
  });

  test.each([
    ["below the one asked for", "6"],
    ["too large to count with", "9007199254740991"],
    ["far too large", 1e30],
    ["not whole", 7.5],
    ["missing", null],
    ["no number", "abc"],
  ])("a number that is %s makes the queue unreadable", async (_name, nonce) => {
    fetchMock.mockResolvedValueOnce(json({ next: null, results: [tx(7), { ...tx(8), nonce }] }));
    await expect(getPendingSafeTxs(1, SAFE, 7)).rejects.toThrow(/ExternalAPIError/);
  });

  test("a missing number isn't read as 0", async () => {
    fetchMock.mockResolvedValueOnce(json({ next: null, results: [{ ...tx(0), nonce: null }] }));
    await expect(getPendingSafeTxs(1, SAFE, 0)).rejects.toThrow(/ExternalAPIError/);
  });

  test("a Safe the service doesn't know isn't an empty queue", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 404));
    await expect(getPendingSafeTxs(1, SAFE, 7)).rejects.toThrow(/ExternalAPIError/);
  });
});

describe("getSafeCreation", () => {
  const URL = `https://api.safe.global/tx-service/oeth/api/v1/safes/${SAFE}/creation/`;
  const creation = { factoryAddress: OWNER, masterCopy: OWNER, setupData: "0xb63e800d", saltNonce: "12" };

  test("gives what the service says, and only what is needed", async () => {
    fetchMock.mockResolvedValueOnce(json({ ...creation, creator: OWNER, dataDecoded: { method: "setup" } }));
    expect(await getSafeCreation(10, SAFE.toLowerCase() as typeof SAFE)).toEqual(creation);
    expect(fetchMock.mock.calls[0][0]).toBe(URL);
  });

  test("null for what isn't known, an error when it fails", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 404));
    expect(await getSafeCreation(10, SAFE)).toBeNull();
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await expect(getSafeCreation(10, SAFE)).rejects.toThrow(/^ExternalAPIError/);
  });
});

describe("a service that doesn't answer in time", () => {
  const untilAborted = (init?: RequestInit) =>
    new Promise<never>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("counts as failed after 20 seconds, with an error that can be tried again", async () => {
    fetchMock.mockImplementation((_, init) => untilAborted(init));
    const onError = vi.fn();
    getSafeTx(1, HASH).catch(onError);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/^ExternalAPIError/) }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  test("also when the browser gives its own error for an answer that was cut off", async () => {
    fetchMock.mockImplementation(async (_, init) => ({
      ...json({}),
      json: () => untilAborted(init).catch(() => Promise.reject(new DOMException("aborted", "AbortError"))),
    }));
    const onError = vi.fn();
    getSafeTx(1, HASH).catch(onError);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/^ExternalAPIError.*in time/) }),
    );
  });

  test("so does one whose answer never ends", async () => {
    fetchMock.mockImplementation(async (_, init) => ({ ...json({}), json: () => untilAborted(init) }));
    const onError = vi.fn();
    getSafeTx(1, HASH).catch(onError);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onError).toHaveBeenCalled();
  });

  test("a request to wait longer than that isn't followed", async () => {
    fetchMock.mockResolvedValue({ ...json({}, 429), headers: new Headers({ "Retry-After": "3600" }) });
    const onError = vi.fn();
    getSafeTx(1, HASH).catch(onError);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("429") }));
  });
});
