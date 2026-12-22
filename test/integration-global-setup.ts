import { Instance, Server } from 'prool'
import { createPublicClient, createTestClient, http, type Address, type Chain } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { loadEnv } from 'vite';
import { arbitrum, base, linea, mainnet, optimism, polygon, unichain } from 'viem/chains';

const basePort = 8545;

/** Every chain a test can fork. The global setup forks the first three; files start the rest. */
const forkChains: Chain[] = [mainnet, optimism, base, arbitrum, polygon, unichain, linea];
const drpcSlugs: Record<number, string> = {
  [mainnet.id]: 'ethereum',
  [optimism.id]: 'optimism',
  [base.id]: 'base',
  [arbitrum.id]: 'arbitrum',
  [polygon.id]: 'polygon',
  [unichain.id]: 'unichain',
  [linea.id]: 'linea',
};

/** A fork's port: basePort + chainId, folded below 65536 for large chain ids (Linea 59144). */
const forkPort = (chainId: number) => (basePort + chainId <= 65_535 ? basePort + chainId : basePort + (chainId % 10_000));

function drpcRpc(chainId: number): string {
  // Vitest 5 no longer copies .env into process.env before global setup (or into forked workers).
  const drpcApiKey = process.env.VITE_DRPC_API_KEY ?? loadEnv('test', process.cwd(), 'VITE_').VITE_DRPC_API_KEY;
  if (!drpcApiKey) {
    throw new Error("VITE_DRPC_API_KEY is not set")
  }
  return `https://lb.drpc.live/${drpcSlugs[chainId]}/${drpcApiKey}`;
}

/** `bun run test:integration:quick`: the same blocks every time, and one test for each kind of route. */
export const isQuick = process.env.INTEGRATION === 'quick';

/** Blocks that the tests passed at. The full run forks the latest ones, which also shows what changed on chain. */
const quickBlocks: Record<number, number> = {
  [mainnet.id]: 26590316,
  [optimism.id]: 160596295,
  [base.id]: 68004959,
};

// With the same block, anvil reuses its on-disk RPC cache. FORK_BLOCK_<chainId> chooses another one.
function forkBlock(chainId: number): Promise<number> {
  const pinned = process.env[`FORK_BLOCK_${chainId}`] ?? (isQuick ? quickBlocks[chainId] : undefined);
  return pinned ? Promise.resolve(Number(pinned)) : getLatestBlockNumber(drpcRpc(chainId));
}

function forkServer(chainId: number, forkBlockNumber: number) {
  const chain = forkChains.find((c) => c.id === chainId);
  if (!chain) throw new Error(`No fork configured for chain ${chainId}`);
  return Server.create({
    host: "localhost",
    port: forkPort(chain.id),
    instance: Instance.anvil({
      forkUrl: drpcRpc(chain.id),
      forkChainId: chain.id,
      forkBlockNumber,
      accounts: 2,
      mnemonic,
      autoImpersonate: true,
      // Anvil throttles upstream reads to 330 CU/s by default; quote multicalls on a cold fork
      // touch thousands of slots and stall for minutes under that limit.
      noRateLimit: true,
    }),
  });
}

/**
 * Starts forks of chains the global setup doesn't fork (Arbitrum, Polygon, Unichain, Linea), for
 * the one test file that needs them, and returns their stop function. Integration files run one
 * at a time (`fileParallelism: false`), so the ports are free.
 */
export async function startForks(chainIds: number[]): Promise<() => Promise<void>> {
  const blocks = await Promise.all(chainIds.map(forkBlock));
  console.info(`📦 Extra forks: ${chainIds.map((id, i) => `${id}@${blocks[i]}`).join(', ')}`);
  const servers = chainIds.map((id, i) => forkServer(id, blocks[i]));
  const started: typeof servers = [];
  const stop = async () => {
    await Promise.allSettled(started.map((s) => s.stop()));
  };
  try {
    for (const [i, server] of servers.entries()) {
      await server.start();
      started.push(server);
      await waitForRpc(`http://localhost:${forkPort(chainIds[i])}/1`);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
const mnemonic = "memory dream rib champion cradle century antenna purchase smart company spoon reason";

async function getLatestBlockNumber(rpcUrl: string): Promise<number> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_blockNumber',
        params: []
      })
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();
    if (data.result) {
      const blockNumber = Number.parseInt(data.result, 16);
      if (Number.isNaN(blockNumber)) {
        throw new Error(`Invalid hex block number received: ${data.result}`);
      }
      return blockNumber;
    }
    throw new Error(`Failed to fetch block number from RPC: ${data.error?.message || 'Unknown error'}`);
  } catch (error) {
    console.error(`Error fetching block number from ${rpcUrl}:`, error);
    clearTimeout(timeoutId);
    throw error;
  }
}

export default async function setup() {
  drpcRpc(mainnet.id); // fails fast without a dRPC key

  console.log('📊 Fetching latest block numbers...');
  const [mainnetBlock, optimismBlock, baseBlock] = await Promise.all([
    forkBlock(mainnet.id),
    forkBlock(optimism.id),
    forkBlock(base.id),
  ]);
  console.log(`📦 Latest blocks - Mainnet: ${mainnetBlock}, Optimism: ${optimismBlock}, Base: ${baseBlock}`);
  
  const [proolMainnet, proolOptimism, proolBase] = [
    forkServer(mainnet.id, mainnetBlock),
    forkServer(optimism.id, optimismBlock),
    forkServer(base.id, baseBlock),
  ];

  console.log('🚀 Starting Prool server');
  const startedServers: Array<typeof proolMainnet> = [];
  
  // Cleanup function to stop all servers
  const cleanup = async () => {
    if (startedServers.length > 0) {
      console.log('🛑 Stopping Prool servers...');
      // Stop all servers concurrently, don't fail if one fails
      const stopPromises = startedServers.map(s => 
        s.stop().catch((err: unknown) => console.error('Error stopping server:', err))
      );
      await Promise.allSettled(stopPromises);
      startedServers.length = 0; // Clear the array
    }
  };
  
  // Register cleanup handlers for unexpected exits
  const exitHandler = () => {
    // Use setTimeout to allow current event loop to complete
    setTimeout(() => {
      cleanup().catch(console.error);
    }, 0);
  };
  
  process.once('SIGINT', exitHandler);
  process.once('SIGTERM', exitHandler);
  
  try {
    await proolMainnet.start();
    startedServers.push(proolMainnet);
    await waitForRpc(`http://localhost:${basePort + mainnet.id}/1`);
    
    await proolOptimism.start();
    startedServers.push(proolOptimism);
    await waitForRpc(`http://localhost:${basePort + optimism.id}/1`);
    
    await proolBase.start();
    startedServers.push(proolBase);
    await waitForRpc(`http://localhost:${basePort + base.id}/1`);
    
    console.log('✅ Prool RPCs are ready');
  } catch (error) {
    console.error('Failed to start servers, cleaning up...');
    await cleanup();
    throw error;
  }

  return async () => {
    // Remove handlers before cleanup to prevent double-cleanup
    process.off('SIGINT', exitHandler);
    process.off('SIGTERM', exitHandler);
    await cleanup();
  }
}

async function waitForRpc(url: string, { attempts = 100, delayMs = 500 }: { attempts?: number; delayMs?: number } = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      if (res.ok) return;
      // Anvil errors are JSON-RPC responses
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const text = await res.text();
        console.error(text);
      }
    } catch {
      // ignore and retry
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`RPC at ${url} did not become ready in time`);
}

export const getTestClients = (chainId: number) => {
  const url = `http://localhost:${forkPort(chainId)}/1`;
  const chain = forkChains.find((c) => c.id === chainId);
  if (!chain) {
    throw new Error(
      `Unsupported chainId: ${chainId}. Expected one of: ${forkChains.map((c) => c.id).join(', ')}`
    );
  }
  
  return {
    testClient: createTestClient({
      chain,
      transport: http(url),
      mode: "anvil",
      account: mnemonicToAccount(mnemonic),
    }),
    publicClient: createPublicClient({
      chain,
      transport: http(url),
    }),
    transport: http(url),
  };
}

export async function reset() {
  await getTestClients(mainnet.id).testClient.reset();
  await getTestClients(optimism.id).testClient.reset();
  await getTestClients(base.id).testClient.reset();
}
