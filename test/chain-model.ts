import {
  type Address,
  concatHex,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  hashTypedData,
  keccak256,
  pad,
  parseAbi,
  slice,
  stringToHex,
  toEventSelector,
} from "viem";

/**
 * A small model of one network, for the random test of double sends: wallets with their nonces, transactions that
 * wait, blocks that can be undone, a Safe, its service, and a smart wallet. It shares no rule with the app: it only
 * knows what the contracts do. What moved money is read from the blocks, never from what the app says.
 */

export const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F" as Address;
export const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
export const ROUTER = "0x5555555555555555555555555555555555555555" as Address;
/** The same token on the second network. */
export const FAR_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
/** Takes tokens for a bridge, and gives nothing back here. */
export const MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d" as Address;
/**
 * A wallet has the same address on both networks, and its own nonces and money on each. So there it stands here under
 * another one. Both networks share their blocks, which makes no difference for what can land.
 */
const FAR_WALLETS = new Map<string, Address>();
const NEAR_WALLETS = new Map<string, Address>();
export const farOf = (wallet: Address): Address => {
  const known = FAR_WALLETS.get(low(wallet));
  if (known) return known;
  const far = getAddress(slice(keccak256(stringToHex(`far ${low(wallet)}`)), 0, 20));
  FAR_WALLETS.set(low(wallet), far);
  NEAR_WALLETS.set(low(far), wallet);
  return far;
};
/** The address that everybody outside this model knows. */
export const realOf = (wallet: Address): Address => NEAR_WALLETS.get(low(wallet)) ?? wallet;
export const isFar = (tx: { from: Address; bundle?: { account: Address } }): boolean =>
  NEAR_WALLETS.has(low(tx.bundle?.account ?? tx.from));
const BUNDLER = "0x7777777777777777777777777777777777777777" as Address;
/** Anybody can let it execute several requests of a Safe in one transaction. */
const MULTICALL = "0x8888888888888888888888888888888888888888" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

export const ROUTER_ABI = parseAbi([
  "function swap(uint256 wish, address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut)",
]);
const SAFE_ABI = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function approveHash(bytes32 hash)",
  "function multiSend(bytes transactions) payable",
]);
const SAFE_TX = [
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "data", type: "bytes" },
  { name: "operation", type: "uint8" },
  { name: "safeTxGas", type: "uint256" },
  { name: "baseGas", type: "uint256" },
  { name: "gasPrice", type: "uint256" },
  { name: "gasToken", type: "address" },
  { name: "refundReceiver", type: "address" },
  { name: "nonce", type: "uint256" },
] as const;

const TOKENS = [DAI, USDC, FAR_USDC];
const low = (address: string) => address.toLowerCase();
const same = (a: string, b: string) => low(a) === low(b);

interface State {
  nonces: Record<string, number>;
  balances: Record<string, bigint>;
  safe: { owners: Address[]; threshold: number; nonce: number; approved: string[] };
}

/** Money that really moved, for the wish that is written in the transaction. */
export interface Move {
  wish: number;
  hash: Hex;
  out: bigint;
  /** The request of the Safe that did it. One transaction can execute several. */
  request?: Hex;
}

export interface Tx {
  hash: Hex;
  from: Address;
  nonce: number;
  to: Address;
  data: Hex;
  value: bigint;
  /** Whether the public nodes have it while it waits. */
  isVisible: boolean;
  /** It fails as often as this when it is mined. In another block it can go through: somebody else's trade came first. */
  failures?: number;
  /** The calls of a smart wallet's bundle. `from` is the bundler. */
  many?: { inputs: Hex[]; isLoose: boolean };
  bundle?: { id: string; account: Address; calls: { to: Address; data?: Hex; value?: bigint }[] };
}

interface Log {
  address: Address;
  topics: Hex[];
  data: Hex;
  transactionHash: Hex;
}

export interface Mined extends Tx {
  status: "success" | "reverted";
  logs: Log[];
  moves: Move[];
}

interface Block {
  hash: Hex;
  at: number;
  txs: Mined[];
  after: State;
}

interface Request {
  safeTxHash: Hex;
  nonce: number;
  to: Address;
  value: string;
  data: Hex;
  operation: 0 | 1;
  isExecuted: boolean;
  isSuccessful: boolean | null;
  transactionHash: Hex | null;
  confirmations: { owner: Address; signature: Hex; signatureType: string }[];
  confirmationsRequired: number;
}

class Reverted extends Error {}

/** A real signature: only for this hash. */
export const signatureFor = (owner: Address, hash: Hex): Hex =>
  concatHex([keccak256(concatHex([owner, hash])), pad(owner, { size: 32 }), "0x1b"]);
const approvalOf = (owner: Address): Hex => concatHex([pad(owner, { size: 32 }), pad("0x00", { size: 32 }), "0x01"]);

export class ChainModel {
  blocks: Block[];
  waiting: Tx[] = [];
  requests = new Map<Hex, Request>();
  bundles = new Map<string, Tx>();
  /** Also what was undone since. */
  readonly everMined = new Map<Hex, Mined>();
  readonly everMoved = new Set<number>();
  private isBroken = false;
  /** The next transaction fails. */
  breakNext() {
    this.isBroken = true;
  }
  private count = 0;

  constructor(
    readonly chainId: number,
    readonly safe: Address,
    owners: Address[],
    threshold: number,
    holders: Address[],
    /** How many of the last blocks can still be undone. */
    readonly lag: number,
  ) {
    const balances: State["balances"] = {};
    for (const holder of [...holders, safe]) {
      balances[`${low(DAI)}:${low(holder)}`] = 10n ** 12n;
      balances[`${low(USDC)}:${low(holder)}`] = 10n ** 12n;
      balances[`${low(FAR_USDC)}:${low(farOf(holder))}`] = 10n ** 12n;
    }
    const state: State = { nonces: {}, balances, safe: { owners, threshold, nonce: 7, approved: [] } };
    for (const holder of holders) {
      state.nonces[low(holder)] = 5;
      state.nonces[low(farOf(holder))] = 5;
    }
    this.blocks = [{ hash: this.newHash(), at: Date.now(), txs: [], after: state }];
    this.mineEmpty(lag + 3);
  }

  get latest() {
    return this.blocks.length - 1;
  }
  /** The last block that is never undone. */
  get final() {
    return Math.max(0, this.latest - this.lag);
  }
  stateAt(block = this.latest): State {
    const found = this.blocks[block];
    if (!found) throw new Error(`no block ${block}`);
    return found.after;
  }
  get now() {
    return this.stateAt();
  }
  nonceOf(wallet: Address, block?: number): number {
    return this.stateAt(block).nonces[low(wallet)] ?? 0;
  }
  nextNonce(wallet: Address): number {
    let next = this.nonceOf(wallet);
    while (this.waiting.some((tx) => same(tx.from, wallet) && tx.nonce === next)) next++;
    return next;
  }
  balance(token: Address, holder: Address): bigint {
    return this.now.balances[`${low(token)}:${low(holder)}`] ?? 0n;
  }
  mined(hash: Hex): { tx: Mined; block: number } | undefined {
    for (let block = this.latest; block >= 0; block--) {
      const tx = this.blocks[block].txs.find((one) => one.hash === hash);
      if (tx) return { tx, block };
    }
    return undefined;
  }
  /** Every move in the chain as it is now. */
  moves(): Move[] {
    return this.blocks.flatMap(({ txs }) => txs.flatMap(({ moves }) => moves));
  }

  newHash(): Hex {
    this.count++;
    return keccak256(stringToHex(`tx-${this.count}`));
  }

  add(tx: Omit<Tx, "hash" | "isVisible" | "value"> & { isVisible?: boolean; value?: bigint }): Tx {
    const full = { isVisible: true, value: 0n, ...tx, hash: this.newHash() };
    this.waiting.push(full);
    return full;
  }

  mineEmpty(count = 1) {
    for (let i = 0; i < count; i++) this.blocks.push({ hash: this.newHash(), at: Date.now(), txs: [], after: this.now });
  }

  /** Mines one waiting transaction. False when it isn't its turn, or never can be. */
  mine(tx: Tx): boolean {
    if (tx.nonce !== this.nonceOf(tx.from)) return false;
    const after = structuredClone(this.now);
    const { status, logs, moves } = this.execute(tx, after);
    const mined = { ...tx, failures: Math.max(0, (tx.failures ?? 0) - 1), status, logs, moves };
    this.blocks.push({ hash: this.newHash(), at: Date.now(), txs: [mined], after });
    this.everMined.set(tx.hash, mined);
    for (const { wish } of moves) this.everMoved.add(wish);
    this.waiting = this.waiting.filter((one) => one !== tx && one.hash !== tx.hash);
    this.seeExecutions(logs, tx.hash);
    return true;
  }

  /** What mining it now would move. */
  tryOut(tx: Tx): Move[] {
    if (tx.nonce !== this.nonceOf(tx.from)) return [];
    return this.execute({ ...tx, failures: 0 }, structuredClone(this.now)).moves;
  }

  /** Undoes the last blocks. Their transactions wait again, and can be mined in another order. */
  undo(depth: number): Hex[] {
    const blocks = Math.min(depth, this.lag);
    const gone = this.blocks.splice(this.blocks.length - blocks, blocks);
    for (const { txs } of gone) {
      for (const { status: _s, logs: _l, moves: _m, ...tx } of txs) {
        this.waiting.push(tx);
        for (const request of this.requests.values()) {
          if (request.transactionHash === tx.hash) {
            Object.assign(request, { isExecuted: false, isSuccessful: null, transactionHash: null });
          }
        }
      }
    }
    this.mineEmpty(blocks);
    return gone.flatMap(({ txs }) => txs.map(({ hash }) => hash));
  }

  private execute(tx: Tx, after: State): { status: Mined["status"]; logs: Log[]; moves: Move[] } {
    const before = structuredClone(after);
    const logs: Log[] = [];
    const moves: Move[] = [];
    let status: Mined["status"] = "success";
    try {
      if (this.isBroken || tx.failures) {
        this.isBroken = false;
        throw new Reverted("broken");
      }
      if (tx.bundle) {
        for (const call of tx.bundle.calls) this.call(tx, tx.bundle.account, call.to, call.data ?? "0x", after, logs, moves);
      } else if (tx.many) this.callMany(tx, tx.many, after, logs, moves);
      else this.call(tx, tx.from, tx.to, tx.data, after, logs, moves);
    } catch (error) {
      if (!(error instanceof Reverted)) throw error;
      Object.assign(after, before);
      logs.length = 0;
      moves.length = 0;
      status = "reverted";
    }
    after.nonces[low(tx.from)] = tx.nonce + 1;
    return { status, logs, moves };
  }

  /** With `isLoose` the others go through when one of them fails, and the transaction still counts as a success. */
  private callMany(tx: { hash: Hex }, { inputs, isLoose }: { inputs: Hex[]; isLoose: boolean }, state: State, logs: Log[], moves: Move[]) {
    for (const input of inputs) {
      const before = structuredClone(state);
      const counts = [logs.length, moves.length];
      try {
        this.callSafe(tx, MULTICALL, input, state, logs, moves);
      } catch (error) {
        if (!isLoose || !(error instanceof Reverted)) throw error;
        Object.assign(state, before);
        logs.length = counts[0];
        moves.length = counts[1];
      }
    }
  }

  /** Throws with the reason when it would revert now, whatever its nonce. */
  simulate(from: Address, to: Address, data: Hex) {
    this.call({ hash: "0x00" as Hex }, from, to, data, structuredClone(this.now), [], []);
  }

  private transfer(state: State, token: Address, from: Address, to: Address, amount: bigint, tx: { hash: Hex }, logs: Log[]) {
    const source = `${low(token)}:${low(from)}`;
    const target = `${low(token)}:${low(to)}`;
    if ((state.balances[source] ?? 0n) < amount) throw new Reverted("not enough");
    state.balances[source] -= amount;
    state.balances[target] = (state.balances[target] ?? 0n) + amount;
    logs.push({
      address: token,
      topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [amount]),
      transactionHash: tx.hash,
    });
  }

  private call(tx: { hash: Hex }, sender: Address, to: Address, data: Hex, state: State, logs: Log[], moves: Move[]) {
    if (TOKENS.some((token) => same(to, token))) {
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
      if (functionName !== "transfer") return; // an approval
      const [receiver, amount] = args;
      this.transfer(state, to, sender, receiver, amount, tx, logs);
      moves.push({ wish: Number(amount - 1000n), hash: tx.hash, out: amount });
      return;
    }
    if (same(to, ROUTER) || same(to, MESSENGER)) {
      const { args } = decodeFunctionData({ abi: ROUTER_ABI, data });
      const [wish, tokenIn, amountIn, tokenOut, amountOut] = args;
      if (same(to, MESSENGER)) {
        this.transfer(state, tokenIn, sender, MESSENGER, amountIn, tx, logs);
        moves.push({ wish: Number(wish), hash: tx.hash, out: amountIn });
        return;
      }
      this.transfer(state, tokenIn, sender, ROUTER, amountIn, tx, logs);
      state.balances[`${low(tokenOut)}:${low(ROUTER)}`] = 10n ** 15n;
      this.transfer(state, tokenOut, ROUTER, sender, amountOut, tx, logs);
      moves.push({ wish: Number(wish), hash: tx.hash, out: amountOut });
      return;
    }
    if (same(to, this.safe)) this.callSafe(tx, sender, data, state, logs, moves);
  }

  private callSafe(tx: { hash: Hex }, sender: Address, data: Hex, state: State, logs: Log[], moves: Move[]) {
    const { safe } = state;
    const call = decodeFunctionData({ abi: SAFE_ABI, data });
    if (call.functionName === "approveHash") {
      if (!safe.owners.some((owner) => same(owner, sender))) throw new Reverted("GS030");
      safe.approved.push(`${low(sender)}:${call.args[0]}`);
      return;
    }
    if (call.functionName !== "execTransaction") throw new Reverted("unknown function");
    const [target, value, inner, operation, , , , , , signatures] = call.args;
    const hash = this.hashOf({ to: target, value, data: inner, operation }, safe.nonce);
    safe.nonce++;
    if ((signatures.length - 2) / 2 < safe.threshold * 65) throw new Reverted("GS020");
    let last = 0n;
    for (let i = 0; i < safe.threshold; i++) {
      const signature = slice(signatures, i * 65, (i + 1) * 65);
      const v = Number(slice(signature, 64));
      let owner: Address;
      if (v === 1) {
        owner = getAddress(slice(signature, 12, 32));
        if (!same(owner, sender) && !safe.approved.includes(`${low(owner)}:${hash}`)) throw new Reverted("GS025");
      } else {
        owner = getAddress(slice(signature, 44, 64));
        // For another hash, a signature gives an address that nobody has.
        if (signature !== signatureFor(owner, hash)) throw new Reverted("GS026");
      }
      if (BigInt(owner) <= last || !safe.owners.some((one) => same(one, owner))) throw new Reverted("GS026");
      last = BigInt(owner);
    }
    const first = moves.length;
    try {
      if (operation === 0) this.call(tx, this.safe, target, inner, state, logs, moves);
      else for (const one of unpack(inner)) this.call(tx, this.safe, one.to, one.data, state, logs, moves);
    } catch (error) {
      if (error instanceof Reverted) throw new Reverted("GS013");
      throw error;
    }
    for (const move of moves.slice(first)) move.request = hash;
    logs.push({
      address: this.safe,
      topics: [toEventSelector("ExecutionSuccess(bytes32,uint256)")],
      data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [hash, 0n]),
      transactionHash: tx.hash,
    });
  }

  hashOf(tx: { to: Address; value: bigint; data: Hex; operation: number }, nonce: number): Hex {
    return hashTypedData({
      domain: { chainId: BigInt(this.chainId), verifyingContract: this.safe },
      types: { SafeTx: SAFE_TX },
      primaryType: "SafeTx",
      message: {
        ...tx,
        safeTxGas: 0n,
        baseGas: 0n,
        gasPrice: 0n,
        gasToken: ZERO,
        refundReceiver: ZERO,
        nonce: BigInt(nonce),
      },
    });
  }

  /** The service follows the chain. */
  private seeExecutions(logs: Log[], transactionHash: Hex) {
    for (const log of logs) {
      if (!same(log.address, this.safe)) continue;
      const [hash] = decodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], log.data);
      const request = this.requests.get(hash);
      if (request) Object.assign(request, { isExecuted: true, isSuccessful: true, transactionHash });
    }
  }

  sign(request: Request, owner: Address) {
    if (request.confirmations.some((one) => same(one.owner, owner))) return;
    request.confirmations.push({ owner, signature: signatureFor(owner, request.safeTxHash), signatureType: "EOA" });
  }

  /** An owner approves a request with a transaction of its own. */
  approve(request: Request, owner: Address) {
    if (request.confirmations.some((one) => same(one.owner, owner))) return;
    const data = encodeFunctionData({ abi: SAFE_ABI, functionName: "approveHash", args: [request.safeTxHash] });
    if (!this.mine(this.add({ from: owner, nonce: this.nextNonce(owner), to: this.safe, data }))) return;
    request.confirmations.push({ owner, signature: approvalOf(owner), signatureType: "APPROVED_HASH" });
  }

  /** Somebody else executes what the owners signed, when they can. */
  executeRequest(request: Request, by: Address): boolean {
    const { to, value, data, operation } = request;
    return this.executeSafe({ to, value: BigInt(value), data, operation }, request.confirmations, by);
  }

  /** Somebody executes several requests in one transaction. Null when nobody would send that. */
  executeTogether(requests: Request[], by: Address, isLoose = false): Tx | null {
    const inputs = requests.map(({ to, value, data, operation, confirmations }) =>
      this.inputOf({ to, value: BigInt(value), data, operation }, confirmations),
    );
    if (this.nextNonce(by) !== this.nonceOf(by)) return null;
    try {
      this.callMany({ hash: "0x00" }, { inputs, isLoose: false }, structuredClone(this.now), [], []);
    } catch {
      return null;
    }
    const many = { inputs, isLoose };
    const tx = this.add({ from: by, nonce: this.nonceOf(by), to: MULTICALL, data: concatHex(inputs), many });
    this.mine(tx);
    return tx;
  }

  /** The owners do something else at the Safe's next number. */
  executeOther(by: Address) {
    const call = { to: by, value: 0n, data: stringToHex(`other-${this.latest}`), operation: 0 };
    const hash = this.hashOf(call, this.now.safe.nonce);
    const signatures = this.now.safe.owners.map((owner) => ({ owner, signature: signatureFor(owner, hash) }));
    this.executeSafe(call, signatures, by);
  }

  private inputOf(
    call: { to: Address; value: bigint; data: Hex; operation: number },
    signed: { owner: Address; signature: Hex }[],
  ): Hex {
    const signatures = signed
      .filter(({ owner }) => this.now.safe.owners.some((one) => same(one, owner)))
      .sort((a, b) => (BigInt(a.owner) < BigInt(b.owner) ? -1 : 1))
      .map(({ signature }) => signature);
    const { to, value, data, operation } = call;
    return encodeFunctionData({
      abi: SAFE_ABI,
      functionName: "execTransaction",
      args: [to, value, data, operation, 0n, 0n, 0n, ZERO, ZERO, concatHex(["0x", ...signatures])],
    });
  }

  private executeSafe(
    call: { to: Address; value: bigint; data: Hex; operation: number },
    signed: { owner: Address; signature: Hex }[],
    by: Address,
  ): boolean {
    const input = this.inputOf(call, signed);
    const tx = this.add({ from: by, nonce: this.nextNonce(by), to: this.safe, data: input });
    if (tx.nonce === this.nonceOf(by)) {
      try {
        this.simulate(by, this.safe, input);
        return this.mine(tx);
      } catch {
        // It would fail, so nobody sends it.
      }
    }
    this.waiting = this.waiting.filter((one) => one !== tx);
    return false;
  }

  /** The owners change how many have to sign. Never undone, to keep it simple. */
  setThreshold(threshold: number) {
    for (const { after } of this.blocks) after.safe.threshold = threshold;
  }

  /** The wishes that these calls of a wallet are for. An approval is for none. */
  wishesIn(calls: { to?: Address | null; data?: Hex }[]): number[] {
    return calls.flatMap(({ to, data }) => {
      if (!to || !data || data === "0x") return [];
      if (same(to, ROUTER) || same(to, MESSENGER)) return [Number(decodeFunctionData({ abi: ROUTER_ABI, data }).args[0])];
      if (!TOKENS.some((token) => same(to, token))) return [];
      const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
      return functionName === "transfer" ? [Number(args[1] - 1000n)] : [];
    });
  }

  /** What a transaction or request lets the Safe do, whatever its number and signatures. */
  innerOf(one: { to: Address; data: Hex; operation?: number }): string | undefined {
    if (one.operation !== undefined) return `${low(one.to)}:${one.data}:${one.operation}`;
    if (!same(one.to, this.safe)) return undefined;
    const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: one.data });
    return functionName === "execTransaction" ? `${low(args[0])}:${args[2]}:${args[3]}` : undefined;
  }

  addBundle(account: Address, calls: { to: Address; data?: Hex; value?: bigint }[]): Tx {
    const id = `bundle-${this.bundles.size + 1}`;
    const nonce = this.nextNonce(BUNDLER) + this.waiting.filter(({ from }) => same(from, BUNDLER)).length * 1000;
    const tx = this.add({ from: BUNDLER, nonce, to: BUNDLER, data: "0x", bundle: { id, account, calls } });
    this.bundles.set(id, tx);
    return tx;
  }

  /** A bundle has no nonce that anybody else can take, so it can always be mined. */
  mineBundle(tx: Tx) {
    tx.nonce = this.nonceOf(BUNDLER);
    this.mine(tx);
  }
}

function unpack(data: Hex): { to: Address; data: Hex }[] {
  const { args } = decodeFunctionData({ abi: SAFE_ABI, data });
  const packed = (args as readonly [Hex])[0].slice(2);
  const calls: { to: Address; data: Hex }[] = [];
  for (let at = 0; at < packed.length; ) {
    const length = Number(BigInt(`0x${packed.slice(at + 106, at + 170)}`)) * 2;
    calls.push({ to: `0x${packed.slice(at + 2, at + 42)}`, data: `0x${packed.slice(at + 170, at + 170 + length)}` });
    at += 170 + length;
  }
  return calls;
}
