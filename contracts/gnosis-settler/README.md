# Gnosis Settler

Octocash's own deployment of 0x Settler on Gnosis (chain 100). 0x does not deploy
Settler on Gnosis, so Octocash builds its taker-submitted Settler from a fork and
routes Gnosis swaps and Omnibridge exits through it.

## Source

`lib/0x-settler` is a submodule of
[octocash-eth/0x-settler](https://github.com/octocash-eth/0x-settler), branch
`master`. Upstream base: `0xProject/0x-settler`
`18f11b3bc516ed932a67c4bc617ae19f69e3a419` (master on 2026-12-09, 27 commits
after the 2026-11-24 release `2f4f0e570f8cff38dfe2e8a41bb9459e7abb99db`; the
actions the app encodes are unchanged between the two). Two commits on top:

1. `feat(gnosis): deploy without the 0x registry on Gnosis`: the constructor
   skips the 0x registry ownership check when `block.chainid == 100` and still
   emits `GitCommit`. Other chains keep upstream behaviour.
2. `feat(gnosis): add Gnosis taker-submitted Settler`:
   `src/chains/Gnosis/{Common,TakerSubmitted}.sol` with the base action set and
   two UniswapV3 forks, Uniswap V3 (fork id 0) and Sushi V3 (fork id 2). No new
   actions.

Compiler settings in `foundry.toml` are upstream's `[profile.default]` (solc
0.8.34, via-IR, 2000 runs, `osaka`). Gnosis supports Osaka's `CLZ`, which
Settler uses.

## Setup and tests

```sh
git submodule update --init --recursive contracts/gnosis-settler/lib/0x-settler
cd contracts/gnosis-settler
forge test -vv
```

Fork tests run against `GNOSIS_RPC_URL` (default `https://rpc.gnosischain.com`)
at `GNOSIS_FORK_BLOCK` (default pinned in the test). They deploy the real
Settler and go through AllowanceHolder: Uniswap V3 and Sushi V3 swaps with a
minimum, Curve swaps through `BASIC` (with a minimum, and a revert below it),
the USDC transmuter as a 1:1 swap hop both ways (`withdraw` into Curve x3,
Curve x3 into `deposit`), a swap + fee + transmute + `transferAndCall` exit to
the Omnibridge, a direct `relayTokens` exit, and a revert below the minimum.

Gnosis venues are Uniswap V3, Sushi V3, Curve and the USDC transmuter. Curve
and the transmuter need no contract code: they are `BASIC` calls.

Settler keeps 1 wei of every token it spends, so a bridged amount is the
Settler balance minus 1 wei.

The Foundry artifact is `out/TakerSubmitted.sol/GnosisSettler.json` (after
`forge build`).

## Deploy

Sem runs the deployment; then do Task 9.

```sh
export GNOSIS_RPC_URL=https://rpc.gnosischain.com
export GIT_COMMIT=0x$(git -C lib/0x-settler rev-parse HEAD)
forge script script/DeployGnosisSettler.s.sol --rpc-url $GNOSIS_RPC_URL --broadcast --verify
```

Add wallet flags (`--account`, `--ledger`, ...) and the explorer's verifier
settings. The script logs the Settler address and `keccak256` of its runtime
code. Dry-run it without `--broadcast` first.

## Moving to a new upstream release

1. In `lib/0x-settler`, fetch upstream and rebase the two commits onto the new
   release commit. Resolve conflicts in `SettlerBase`'s constructor and in
   `src/chains/Gnosis/` against the changed sibling chains (for example
   `src/chains/Linea/`).
2. Diff `src/ISettlerActions.sol`, `src/core/Basic.sol`, `Settler.execute` and
   the UniswapV3/V4 encodings against what `app/lib/routing/settler-actions.ts`
   encodes; update the app if they changed.
3. Re-run `forge test -vv` here.
4. Push the rebased branch to the fork (this rewrites `master`, so it is Sem's
   call), update the submodule pointer, redeploy, and re-pin the new address
   in the app.
