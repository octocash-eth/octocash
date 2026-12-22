// What the stories of double-sends-story.ts replace. Imported before anything that uses the app's code.
import { vi } from "vitest";

vi.mock("~/lib/delora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/delora")>()),
  executeDeloraSwap: vi.fn(),
  getSwapQuote: vi.fn(),
  buildDeloraCalls: vi.fn(),
  simulateSwapDelivery: vi.fn(),
  simulateCallLogs: vi.fn(),
}));
vi.mock("~/lib/routing", () => ({ getOwnQuote: vi.fn(), buildRouteCalls: vi.fn(), simulateRouteDelivery: vi.fn() }));
vi.mock("~/lib/cctp");
vi.mock("~/lib/gas-refuel");
vi.mock("~/lib/gas-estimation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/gas-estimation")>()),
  fetchMaxFeePerGas: vi.fn(async () => 1n),
  fetchFastFees: vi.fn(async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, minViableFeePerGas: 1n })),
}));
vi.mock("~/lib/api/safe-transaction-service", () => ({
  getPendingSafeTxs: vi.fn(),
  getSafeTx: vi.fn(),
  proposeSafeTx: vi.fn(),
}));
vi.mock("viem/actions", () => ({
  estimateGas: vi.fn(),
  getTransactionCount: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock("~/lib/public-client", () => ({
  getPublicClient: vi.fn(),
  retryOnRateLimit: vi.fn(<T>(fn: () => Promise<T>) => fn()),
}));
vi.mock("~/lib/gas", () => ({ getNativeBalance: vi.fn(async () => 2n ** 128n) }));
vi.mock("~/lib/sleep", () => ({ sleep: vi.fn() }));
