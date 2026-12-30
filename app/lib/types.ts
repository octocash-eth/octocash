import type { Address, Hex } from "viem";
import type { AccountsRecord } from "./accounts";
import type { Attestation } from "./cctp";
import type { GasRefuelRecord } from "./gas-refuel";
import type { OmnibridgeClaim, OmnibridgeDelivery } from "./omnibridge";
import type { Route } from "./routing/types";

// ============================================================================
// Transaction Step Types (T001)
// ============================================================================

/**
 * Type of transaction operation in the consolidation plan
 */
export type TransactionType =
  | "swap" // Token swap using Delora
  | "route" // Swap (and optionally CCTP burn) through 0x Settler on Octocash's own route
  | "bridge" // USDC bridge using CCTP
  | "attestation" // Wait for bridge attestation(s)
  | "claim" // Claim bridged tokens
  | "transfer" // Simple transfer (same token, same chain)
  | "gas-topup" // Send native token (Gas.zip) to refuel destination chains
  | "gas-topup-wait" // Wait for refuel delivery on destination chains
  | "shield" // Deposit ERC20 into Railgun, credited to a private 0zk address
  | "gnosis-bridge" // Omnibridge relay between Gnosis and mainnet (either direction; USDC or a direct-route token)
  | "gnosis-wait" // Wait for AMB signatures (egress) or token delivery (ingress)
  | "gnosis-claim"; // executeSignatures on mainnet to release the Omnibridge token

export type RouteEnding =
  { kind: "payout"; recipient: Address } | { kind: "burn"; destinationChainId: number; mintRecipient: Address };

export interface RouteStepData {
  mode: "allowance-holder" | "atomic"; // EOA vs Safe/smart batch
  settler: Address; // pinned Settler at planning time
  legs: { input: TokenAmount; route: Route }[]; // allowance-holder ⇒ exactly one leg
  outputToken: Address; // route output on the source chain (USDC for burns)
  ending: RouteEnding;
}

/**
 * Execution status of a transaction step
 */
export type StepStatus =
  | "pending" // Not yet started
  | "executing" // Currently executing
  | "success" // Completed successfully
  | "failed" // Failed with error
  | "skipped"; // Skipped due to dependency failure

/**
 * Token amount with chain and wallet context
 */
export interface TokenAmount {
  token: Address; // Token contract address
  amount: bigint; // Amount in smallest unit (wei, etc.)
  chainId: number; // Chain ID
  walletAddress: Address; // Wallet holding the token
  symbol: string; // Token symbol (ETH, USDC, etc.)
  decimals: number; // Token decimals
  name?: string; // Token name (e.g., "USD Coin")
  /** Units in this output still eligible for Octocash's first-move fee after a waiver. */
  feeEligible?: bigint;
  /** A mixed claim may feed two swaps, each with a different fee rate. */
  feePart?: "paid" | "unpaid";
  /** Applied to quote requests when resuming an old run. */
  legacySwapFee?: true;
  provenance?: string; // ID of step that produced this token (undefined for source tokens)
}

/**
 * Source token input for consolidation planning
 */
export type SourceToken = TokenAmount;

/**
 * Destination token for consolidation
 *
 * When `railgunAddress` is set, the consolidation ends with a `shield` step
 * that deposits the token into Railgun for that 0zk address. `walletAddress`
 * then holds the public wallet performing the shield: the UI passes
 * `zeroAddress` as a placeholder and planning rewrites it to the resolved
 * intermediate (connected) wallet.
 */
export type DestinationToken = Omit<TokenAmount, "amount"> & {
  railgunAddress?: string;
};

/**
 * Where a step's gas-unit figure came from, strongest to weakest:
 * `simulated` (eth_simulateV1 batch), `delora-hint` (quote's own gasLimit),
 * `estimate-gas` (per-op eth_estimateGas), `budget` (static upper bound).
 */
export type GasEstimateSource = "simulated" | "delora-hint" | "estimate-gas" | "budget";

/**
 * Estimated gas cost for a single transaction step.
 * Cost is tracked in native wei only; fiat conversion happens at the UI layer
 * via the shared token-price provider.
 */
export interface StepGasEstimate {
  gasUnits: bigint;
  maxFeePerGas: bigint;
  gasCostWei: bigint;
  nativeSymbol: string;
  /** Source of the largest per-op contribution; absent on estimates from older persisted plans. */
  source?: GasEstimateSource;
}

/**
 * Single operation in the consolidation plan
 */
export interface TransactionStep {
  id: string; // Unique identifier for this step
  type: TransactionType; // Type of operation
  status: StepStatus; // Current execution status
  chainId: number; // Chain where this transaction executes

  // Input/Output
  inputTokens: [TokenAmount, ...TokenAmount[]]; // Tokens consumed by this step (minimum one)
  outputToken: TokenAmount; // Token produced (estimated pre-exec, actual post-exec)
  // Only on the payment step: the amount it sends, always. Its inputs are everything gathered for it; the rest stays.
  exactAmount?: bigint;
  // Set when the executor took out the inputs of a skipped step: what the output was planned to be with them.
  // Only for showing that `outputToken` is too high now. Nothing that is sent depends on it.
  uncutOutput?: bigint;

  // Gas estimation (populated during planning, omitted for attestation steps)
  estimatedGas?: StepGasEstimate;

  // Execution details
  transactionHash?: string; // Blockchain tx hash (after execution)
  error?: TransactionError; // Error details if failed
  executedAt?: number; // Timestamp of execution
  quotedAt?: number; // When the quote was obtained (for swap steps)

  // Replacement-tx hints captured when the prior attempt failed with
  // TX_NOT_BROADCAST or TIMEOUT. On retry, the executor reuses this nonce so
  // the new tx supersedes the pending one and bids `max(× 2, currentFast × 2)`.
  retryHints?: {
    nonce: number;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas?: bigint;
  };

  // Set before a step with several payments is first tried: its wallet requests are saved, so
  // no attempt means nothing was sent. Missing when an earlier version tried it.
  tracked?: boolean;
  // Set before a step that spends something is first tried: all it asks for is in open-sends.ts. Missing when an earlier
  // version tried it.
  isListed?: true;

  // Only on a deposit into the Omnibridge: what the receiver held of the delivered token right before it was asked for
  // or sent, in units. The wait for its delivery counts from there, also when somebody else executes it.
  deliveryBaseline?: string;

  // Gas top-up specific (only for gas-topup and gas-topup-wait steps)
  /** Immutable approval and non-gas obligations for one deposit, absent on legacy runs. */
  gasFunding?: {
    maxDepositWei: string;
    expectedWei: string;
    requiredBalanceWei: string;
    destinationGasUnits: string;
    destinationNativeWei: string;
    sourceGasUnits: string;
    sourceNativeWei: string;
    minimumApplied: boolean;
    estimatedProviderCostUsd: number;
  };
  gasTopUpDestinations?: { chainId: number; address: Address; amountWei: string }[];

  // Shield specific (only for shield steps): the recipient 0zk address
  railgunAddress?: string;

  /** A direct bridge may collect only inside the same transaction as the deposit. */
  bridgeFeeMode?: "settler" | "batch";
  /** Swaps and bridges keep the fee policy they were quoted with across retries. */
  firstMoveFees?: true;

  // Route specific (only for route steps): Octocash's own Settler route
  route?: RouteStepData;

  // Present when the step's calls execute through a smart-account path — a
  // Gnosis Safe transaction (proposed/signed/executed via the connected owner
  // EOA) or an ERC-4337 smart wallet's EIP-5792 bundle — instead of plain EOA
  // transactions. Claim steps for Safe recipients are deliberately NOT
  // tagged — they're permissionless and run from the owner EOA directly.
  execution?: StepExecution;

  // Saved before the wallet is asked to send, so a resumed run can tell whether
  // this step may already have gone out. Absent on steps that send nothing.
  attempt?: SendAttempt;

  // The person chose to send it again, knowing that these can go through as well (open-sends.ts). Only for the execution
  // which that started: after another stop it counts for nothing.
  sendAgain?: string[];
  sendAgainAt?: number;
  // What was sent before such an answer, when nobody could tell what became of it. It can still go through, whatever
  // becomes of the step. A payment keeps these on the run's `payment`.
  earlierTries?: EarlierTry[];
}

/** What a step sent before the person chose to send it again. */
export interface EarlierTry {
  at: number;
  hashes: Hex[];
  sameNonce: boolean; // the next one went out at the same nonce
  nonce?: number;
  item?: number; // which deposit or claim of the step it was
  isListed?: true; // it is in open-sends.ts. Absent on tries of earlier versions.
  sends?: string[]; // under these ids
}

/** One try at sending a step's transactions: the nonce chosen up front and each hash the wallet returned. */
export interface SendAttempt {
  nonce?: number; // absent when the RPC couldn't tell
  startedAt: number;
  // Replaced by the mined hash once that is known.
  sent: {
    hash: Hex;
    isFinalCall: boolean;
    maxFeePerGas?: bigint;
    maxPriorityFeePerGas?: bigint;
    gasDepositWei?: bigint; // actual transferred value for this hash, after quote refresh
    item?: number; // which gas deposit it was, for a top-up (see depositOrder)
    nonce?: number; // in `earlier`; in `sent` only when the wallet used another one than the attempt's
    cancelled?: boolean; // the user cancelled it in the wallet, so it can't be mined anymore
  }[];
  // Every call of the step as it was built for this attempt (see paid-calls.ts).
  callKeys?: string[];
  // The gas deposit being asked for.
  item?: number;
  // The wallet was asked again at this nonce and hasn't answered, so `sent` may miss a hash.
  open?: boolean;
  // An earlier request at this nonce never got an answer. Only one of them can land, and it may be the one that `sent` misses.
  mayMiss?: true;
  // What was sent for this step before this call, when that can have moved money too (e.g. the first of two gas deposits).
  earlier?: SendAttempt["sent"];
  // The run paused because this attempt's outcome is unknown, or the next request couldn't be saved. Going on only looks:
  // what may send is the person's answer (`sendAgain`).
  reported?: boolean;
  // The next request couldn't be saved, so the wallet wasn't asked: going on needs no answer. The gate still asks about
  // what was sent before that.
  isUnasked?: true;
  // Only made to keep `reported`, for a smart wallet's bundle: the wallet wasn't asked anything more.
  isNote?: true;
  // Only for what the page says; a resume always asks the chain.
  // Hashes of this step whose receipt says that they failed, also from earlier tries.
  reverted?: Hex[];
  // The user chose to go past an earlier request that never gave a hash. It may have gone out too.
  unanswered?: boolean;
  // Every request of this step that moves money is in open-sends.ts. Absent on attempts of earlier versions.
  isListed?: true;
}

export type StepExecution = SafeStepExecution | SmartStepExecution;

/** Plan-time marker routing a step through the Safe submission path. */
export interface SafeStepExecution {
  via: "safe";
  safeAddress: Address;
  /** Connected owner EOA that signs and proposes the Safe transaction. */
  ownerAddress: Address;
  /**
   * Connected EOA that submits execTransaction and pays its gas. Stamped at
   * planning time when the owner can't cover the gas but another connected
   * wallet can (execTransaction is permissionless once signatures meet the
   * threshold). Absent ⇒ ownerAddress (pre-feature plans, and the default).
   */
  executorAddress?: Address;
  /** Signatures required; 1 ⇒ sign-and-execute immediately, no proposal wait. */
  threshold: number;
  safeVersion: string;
  /**
   * Steps sharing a batchId execute as ONE Safe MultiSend transaction (same
   * chain + Safe, no provenance dependency between members). They succeed,
   * fail, and retry together.
   */
  batchId: string;
}

/**
 * Plan-time marker routing a step through the EIP-5792 smart-account path:
 * the connected ERC-4337 wallet signs synchronously and submits its own
 * UserOperation; the app sends `wallet_sendCalls` bundles.
 */
export interface SmartStepExecution {
  via: "smart";
  smartAddress: Address;
  /** Plan-time snapshot: the chain reported atomic batching (supported/ready). */
  atomic: boolean;
  /**
   * Steps sharing a batchId go out as ONE wallet_sendCalls bundle. Multi-step
   * groups only form when `atomic` is true — sequential bundles can't give
   * the all-or-nothing semantics batch groups assume.
   */
  batchId: string;
}

/**
 * One wallet_sendCalls submission (per batch group; the sequential mode
 * overwrites it per sub-bundle). The bundle id is WALLET-SCOPED — only the
 * same wallet session can resolve it via wallet_getCallsStatus — so the
 * transactionHash is persisted the moment receipts appear as the
 * chain-verifiable fallback anchor for resume/reconcile.
 */
export interface SendCallsBundleRecord {
  gasDepositWei?: bigint; // actual transferred value of a gas funding bundle
  id: string;
  chainId: number;
  account: Address;
  /** Step ids of the batch group this bundle executes. */
  stepIds: string[];
  /** Sub-call index in sequential (non-atomic) mode; absent for atomic bundles. */
  callIndex?: number;
  /** How many sub-calls the step had in sequential mode; absent on records saved before it was kept. */
  callCount?: number;
  /** Contract and function of each of those sub-calls (see paid-calls.ts), to find the place in a list built again. */
  callKeys?: string[];
  /** It only approves, so it can't have paid. */
  isApproval?: true;
  /** What it pays is in open-sends.ts. */
  isListed?: true;
  atomic: boolean;
  sentAt: number;
  status: "sent" | "confirmed" | "failed";
  /** The failure was reported or seen on chain; earlier versions also saved a success without receipts as failed. */
  proven?: boolean;
  transactionHash?: Hex;
}

/**
 * Persisted record of one Safe proposal (one per batch group), enough to
 * resume after a tab close: reconcile against the Transaction Service, pause
 * again for confirmations, or execute with the stored payload and signatures.
 */
export interface SafeProposalRecord {
  chainId: number;
  safeAddress: Address;
  /** Step ids of the batch group this proposal executes. */
  stepIds: string[];
  safeTxHash: Hex;
  safeNonce: number;
  /** Earlier versions of this transaction at the same Safe nonce; one of those may still be executed instead. */
  replacedTxHashes?: Hex[];
  /**
   * Whether this one, or one it replaces at the same nonce, may be in the Safe's queue, where others can execute it.
   * Set before it is posted. Absent on records of earlier versions: read it with `mayBePosted`.
   */
  posted?: boolean;
  /**
   * This one replaced a request that would have failed, mostly because its price no longer held. That is why the
   * owners have to sign again.
   */
  refreshed?: true;
  /** Full SafeTx payload (bigints as strings for persistence). */
  tx: { to: Address; value: string; data: Hex; operation: 0 | 1 };
  /**
   * What our wallet was asked to send for this step before `tx`, at the same nonce of that wallet. Unlike
   * `replacedTxHashes` it stays when the Safe's number changes: any of these can still take the wallet's nonce.
   * Absent on records of earlier versions, which says nothing about whether there was something.
   */
  sentBefore?: {
    txs: SafeProposalRecord["tx"][];
    /** There may have been more, sent by an earlier version that didn't keep them. */
    hasUnknown?: true;
    /** One of them is valid at every number of the Safe. */
    isAnyNumber?: true;
  };
  /** What the Safe needed when it was last read. The chain decides again before sending. */
  threshold: number;
  /** Every signature collected so far, also of who may no longer be an owner: those aren't counted or sent. */
  confirmations: { owner: Address; signature: Hex }[];
  /** EOA that submits (and pays gas for) execTransaction — may differ from the signing owner. */
  executor: Address;
  proposedAt: number;
  /** When the underlying swap calldata was quoted (staleness gate before exec). */
  quotedAt?: number;
  status: "proposed" | "executing" | "executed" | "superseded";
  /**
   * Read from the chain: its number was used by another transaction, or it was executed and did nothing. Neither it nor
   * a version in `replacedTxHashes` can do anything any more.
   */
  outcome?: "replaced" | "failed";
  executedTxHash?: Hex;
}

// ============================================================================
// Consolidation State Types (T002)
// ============================================================================

/**
 * Overall status of the consolidation process
 */
export type ConsolidationStatus =
  | "planning" // Generating transaction plan
  | "ready" // Plan ready, waiting for user confirmation
  | "executing" // Executing transactions
  | "paused" // Paused on failure (waiting for retry/continue)
  | "completed" // All transactions successful
  | "partial"; // Completed with some skipped transactions

/**
 * Result of a single step execution
 */
/** `hash`: what finished a part of the step. Without it, `hashes` or `bundleId` can still go through. */
export interface AlsoSent {
  hash?: Hex;
  hashes?: Hex[];
  nonce?: number;
  bundleId?: string;
  wallet: Address;
  safe?: { address: Address; number: number; safeTxHash: Hex; isAnyNumber: boolean };
}

export interface StepResult {
  stepId: string;
  status: "success" | "failed" | "skipped";
  chainId: number;

  // Success data
  actualOutput?: TokenAmount; // Actual token amount received
  transactionHash?: string;
  // What else our wallet sent for it: its other payments, and what can still go through beside them. Absent when that
  // is nothing. The list in open-sends.ts has it too, and this is for when that gets lost.
  alsoSent?: AlsoSent[];
  // The blocks of what finished it. In another one it was undone meanwhile, and then it is open again.
  minedIn?: { hash: Hex; block?: number; blockHash: Hex }[];

  // Failure data
  error?: TransactionError;
  skipReason?: string; // Reason for skipping (e.g., "Depends on failed step X")

  // Patch the caller merges into ConsolidationState.metadata. Lets executeStep
  // describe state changes instead of mutating its parameter.
  metadataPatch?: Partial<NonNullable<ConsolidationState["metadata"]>>;
}

/** An equal payment that had arrived when this one was about to go out, as the person was shown it. */
export interface PaidBefore {
  /** In the list of sends (open-sends.ts). */
  id: string;
  hash: Hex;
  chainId: number;
  /** The account that paid. */
  from: Address;
  /** The time of its block, when that could be read. */
  at?: number;
  blockHash?: Hex;
  isLanded: boolean;
}

/** Something in the list of sends that went through. `isLanded`: its block is final. `paid`: it was the same payment. */
export interface FoundSend {
  id: string;
  hash: Hex;
  blockHash?: Hex;
  isLanded: boolean;
  paid?: PaidBefore;
}

/** A payment of an exact amount to someone. Absent on consolidations and on records saved before payments. */
export interface PaymentRecord {
  recipient: Address;
  amount: bigint;
  recipientName?: string; // e.g. the ENS name that was typed
  // Whether the recipient was one of the person's own wallets when the run started. Absent on earlier records.
  recipientIsOwn?: boolean;
  outcome?: "paid" | "not-sent";
  // The holding wallet held less than the run gathered (it spent some elsewhere): what stays there isn't known.
  heldLess?: true;
  // The money was kept after another transaction replaced the request in the Safe, and less was left there than was
  // gathered, or that couldn't be read: the owners may have spent it, so nothing says where it is.
  placeUnknown?: true;
  // The person ended the run because the same payment had arrived already: these.
  paidBefore?: PaidBefore[];
  // Each time the person chose "Send again".
  earlierTries?: EarlierTry[];
}

/**
 * Main state object for consolidation (persisted to localStorage)
 */
/**
 * What the chain says about a step of an ended run that may have been sent (look-up.ts). `waiting`: it isn't there, and
 * can still come. `part`: only this much of its tokens left, and the rest is as with `waiting`. `checking`: nobody knows
 * yet. `output`: what it gave, when that is known. `isFinal`: its block can't be undone any more.
 */
export type StepAnswer =
  | { kind: "sent"; hash: Hex; output?: bigint; isFinal: boolean }
  | { kind: "not-sent" }
  | { kind: "part"; moved: { token: Address; amount: bigint }[] }
  | { kind: "checking" | "waiting" };

export interface ConsolidationState {
  // Only on what a page shows, by step id. Never saved: the chain is asked again each time.
  answers?: Record<string, StepAnswer>;
  id: string; // Unique consolidation session ID
  plan: TransactionStep[]; // Array of transaction steps
  currentStepIndex: number; // Index of currently executing step

  // Overall status
  status: ConsolidationStatus;

  // Results
  results: Record<string, StepResult>; // stepId -> result mapping

  // Metadata
  sourceTokens: SourceToken[]; // Original input tokens
  destinationToken: DestinationToken; // Target token/wallet

  // Account kinds snapshotted at plan time (Safe deployments per chain), so a
  // resumed execution doesn't depend on live discovery. Absent => all-EOA.
  accounts?: AccountsRecord;

  // Kind of run; absent on records saved before runs had a page (a consolidation).
  kind?: "consolidation" | "payment";
  // USD prices at the start, keyed by `chainId:token` (lowercase); only tokens that had a price.
  prices?: Record<string, number>;
  // Whether the destination was one of the person's own wallets when the run started.
  destinationIsOwn?: boolean;
  // Only on a payment: who gets paid and how much. `destinationToken.walletAddress` is the holding wallet.
  payment?: PaymentRecord;

  // Execution metadata (intermediate data between steps)
  metadata?: {
    attestations?: Attestation[];
    gasRefuels?: GasRefuelRecord[];
    omnibridge?: {
      claims?: OmnibridgeClaim[];
      deliveries?: OmnibridgeDelivery[];
    };
    safe?: {
      /** Safe proposal per batch group, keyed by the group's batchId. */
      proposals?: Record<string, SafeProposalRecord>;
    };
    smart?: {
      /** EIP-5792 bundle per batch group, keyed by the group's batchId. */
      bundles?: Record<string, SendCallsBundleRecord>;
    };
  };

  createdAt: number; // Timestamp
  updatedAt: number; // Timestamp
}

// ============================================================================
// Error Types (T003)
// ============================================================================

/**
 * Error details for failed transactions
 */
export interface TransactionError {
  code: string; // Error code
  title: string; // User-friendly title
  message: string; // User-friendly message
  details?: unknown; // Technical details for debugging
  missing?: bigint; // PAYMENT_SHORTFALL: how much the payment lacks, in its token's units (kept when saved, unlike `details`)
  sends?: string[]; // which earlier sends the question is about (open-sends.ts)
  sendAgain?: string[]; // a question that came after the person chose to send the step again beside these
  landed?: FoundSend[]; // EARLIER_SEND_LANDED: what went through, unless it was the same payment
  paidBefore?: PaidBefore[]; // EARLIER_SEND_LANDED: those that paid the same, so going on pays a second time
  isWaiting?: true; // SEND_UNCERTAIN, PAYMENT_UNCERTAIN: a node showed it waiting to be mined
  isRepeated?: true; // SEND_UNCERTAIN: the person chose to send it again, and that couldn't be done either
  isPartUnknown?: true; // SEND_UNCERTAIN: part of it went through, and nobody can tell which, so it can't be sent again
  areUntraceable?: true; // none of those ever got a hash or an id
  inSafe?: { chainId: number; address: Address }; // where one of those waits for signatures
  recoverable: boolean; // Can user retry?
  timestamp: number;
}

/**
 * Error codes for transaction failures
 */
export const ERROR_CODES = {
  USER_REJECTED: "USER_REJECTED",
  INSUFFICIENT_GAS: "INSUFFICIENT_GAS",
  INSUFFICIENT_INPUT_BALANCE: "INSUFFICIENT_INPUT_BALANCE",
  SLIPPAGE_EXCEEDED: "SLIPPAGE_EXCEEDED",
  SWAP_ROUTE_FAILED: "SWAP_ROUTE_FAILED",
  RPC_ERROR: "RPC_ERROR",
  TIMEOUT: "TIMEOUT",
  TX_NOT_BROADCAST: "TX_NOT_BROADCAST",
  SEND_UNCERTAIN: "SEND_UNCERTAIN",
  EARLIER_SEND_OPEN: "EARLIER_SEND_OPEN",
  EARLIER_SEND_LANDED: "EARLIER_SEND_LANDED",
  WOULD_CANCEL_EARLIER: "WOULD_CANCEL_EARLIER",
  EARLIER_SENDS_UNREADABLE: "EARLIER_SENDS_UNREADABLE",
  NONCE_IGNORED: "NONCE_IGNORED",
  NOT_FINAL: "NOT_FINAL",
  RUN_NOT_SAVED: "RUN_NOT_SAVED",
  PAYMENT_SHORTFALL: "PAYMENT_SHORTFALL",
  PAYMENT_UNCERTAIN: "PAYMENT_UNCERTAIN",
  ATTESTATION_TIMEOUT: "ATTESTATION_TIMEOUT",
  OMNIBRIDGE_TIMEOUT: "OMNIBRIDGE_TIMEOUT",
  GAS_FUNDING_REQUIRED: "GAS_FUNDING_REQUIRED",
  GAS_TOPUP_TIMEOUT: "GAS_TOPUP_TIMEOUT",
  SAFE_NOT_DEPLOYED: "SAFE_NOT_DEPLOYED",
  SMART_ACCOUNT_NOT_DEPLOYED: "SMART_ACCOUNT_NOT_DEPLOYED",
  BUNDLE_NOT_CONFIRMED: "BUNDLE_NOT_CONFIRMED",
  SAFE_CONFIRMATION_TIMEOUT: "SAFE_CONFIRMATION_TIMEOUT",
  SAFE_TX_SUPERSEDED: "SAFE_TX_SUPERSEDED",
  SAFE_QUEUE_BLOCKED: "SAFE_QUEUE_BLOCKED",
  SAFE_SIGNATURE_REFUSED: "SAFE_SIGNATURE_REFUSED",
  SAFE_NOT_OWNER: "SAFE_NOT_OWNER",
  SAFE_SERVICE_ERROR: "SAFE_SERVICE_ERROR",
  PLANNING_ERROR: "PLANNING_ERROR",
  PLAN_OUTDATED: "PLAN_OUTDATED",
  UNSUPPORTED_ROUTE: "UNSUPPORTED_ROUTE",
  EXTERNAL_API_ERROR: "EXTERNAL_API_ERROR",
  EXECUTION_ERROR: "EXECUTION_ERROR",
  UNEXPECTED_ERROR: "UNEXPECTED_ERROR",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
