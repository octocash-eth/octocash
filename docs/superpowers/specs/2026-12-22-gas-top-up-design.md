# Gas top-ups for Octocash

## Goal and scope

Users need enough native currency to finish their selected steps without paying to move a much larger balance. Today a 0.00002 ETH deficit can trigger a 0.00144 ETH deposit through Delora. The extra native currency still belongs to the user, but stays scattered. A provider minimum below the deficit can also make the app report success too early.

The first release covers consolidations and payments, including saved runs. Keep ordinary swaps, Safe executor selection, and existing wallet signing paths intact. Leave Relay, Circle forwarding, paymasters and operating a relayer to separate changes. No new backend, secrets or dependencies.

## Approaches

- **Local transfers and Gas.zip** are the agreed first phase. Use connected balances first and quote the remaining gaps individually. This removes Delora deposits and their fixed floors. Gas.zip may decline a route, particularly to Ethereum.
- **Relay and Circle forwarding** would add route coverage and remove some destination mints from the user's gas bill. Relay needs authenticated quotes. Circle requires changes to how we burn and claim USDC. Neither is required to correct the planner.
- **An Octocash relayer** could combine payments and control exact payouts, at the cost of operating funded wallets and handling settlement failures.

## Proposed funding rules

1. Keep one requirement per chain and actual gas payer. Add the buffered cost of remaining transactions, native value still needed from that wallet and existing held balances passed to this plan by `heldForPayment`. Count each reserve once. This phase does not scan unrelated saved runs. Subtract the current native balance and clamp at zero. Preserve existing rules for Safe owners, separate executors, in-plan arrivals and exact payments.
2. Resolve local transfers first across connected eligible wallets. Never draw from a Safe, an undeployed smart wallet, a wallet with its own gap on that chain, or an unconnected recipient. Reserve the source's own obligations, deposit value and gas for each send before allocating another. Estimate same-chain sends as native transfers and fetch fees for funding chains outside the original plan. Preserve the existing ability to shrink a consolidation's native sweep. Never shrink an exact payment.
3. For each unresolved gap, try eligible funding chains in order of estimated total spend in a common currency, including source gas. Use Gas.zip chain prices for sizing and comparison. Prefer the lowest valid all-in quote among candidates checked. Reuse prices within one planning pass. Bound requests and stop retrying an unavailable route. If no source can cover it, identify the chain and wallet and offer manual funding and retry. Never quietly omit a payment.
4. Use one send step per gap with a unique ID, immediately followed by its own wait for a cross-chain deposit. This keeps the current sequential execution and recovery model. The extra waiting time is a trade-off for independent retries. Tie progress and outcomes to the matching send by provenance.

## Quotes and approval

Use the Gas.zip v2 chain metadata and direct deposit quote endpoints. Convert across native currencies using prices and decimals before probing. Respect live inbound and outbound minima and limits. Round up in integer units, adjust by the observed shortfall and re-quote within a small fixed attempt budget. Accept only a fresh quote for the requested chain whose expected native output covers the deficit. Remove the 20% input multiplier and the 80% delivery threshold. Expected output is an estimate. Only the on-chain balance establishes readiness.

Pin the existing direct deposit contract and verify the encoded destination and recipient using reviewed short chain IDs. Reject malformed, expired or mismatched responses. Avoid rounding large JSON wei values upward. Show the planned source deposit, estimated network gas, destination shortfall and expected receipt. Label excess due to provider minimums. Separate estimated provider cost from source gas and label any cross-currency estimate. Remove obsolete Delora fallback copy.

**Delora as the fallback** (added later on 2026-12-22, when Gas.zip had no POL left to deliver on Polygon). When Gas.zip gives no usable quote for a gap, ask Delora, while planning and again just before sending. All funding rules above apply to it: the smallest deposit that covers the gap, the approved maximum, the cost shown before approval, a separate step and wait per gap. Start from the bare value of the gap and add only what a quote falls short, because its fees are mostly fixed. Rely on its guaranteed output, not on the expected one. Don't charge the Octocash fee on these deposits. If neither can deliver, say so with the amount to add.

Persist the approved maximum deposit per send, required destination balance, gas units and native obligations separately. On execution refresh balances and fee estimates before each unpaid send. Skip a covered gap. Reduce the transfer when possible. For an unchanged requirement, revalidate the approved deposit if a fresh quote would exceed it. If the required deposit exceeds approval or funding is no longer affordable, pause before signing. Drafts can be recalculated. In a started run, offer manual funding and retry with the original cap. When adding funds to a paused payment would introduce a new gas deposit, show its cost and require confirmation before appending or executing that plan. Never automatically authorize extra spend.

## Delivery and recovery

Save transaction identity and destination requirement with the existing attempt hooks. Check the actual balance against the required amount after local confirmation and while waiting for a bridge. Refresh affordability before continuing. A confirmed local transfer or reaching the original target followed by a higher requirement can establish a new shortfall. For cross-chain deposits a partial increase alone proves nothing about settlement. Keep waiting until funded or timed out. Say “Waiting for enough gas” and report the remaining shortfall on timeout. Do not claim a bridge failure or a verified payout based on the balance. Remove the independent UI success signal triggered by any balance increase. A timeout resumes observation of the original send. A shortfall after a confirmed send must never repeat it.

Keep old Delora and Gas.zip delivery records readable with their original baseline and threshold. Preserve confirmed legs and uncertain-send handling in old multi-deposit runs. If the remaining approved spend cannot be established, require manual funding for the unpaid legs and verify affordability on retry. Never repeat a paid deposit to migrate a run.

## Verification and implementation choices

Use mocked unit tests for small ETH amounts, cross-currency rates, live minimums, rejected routes, changed balances and fees, per-wallet allocation, unavailable funding, exact payments, stale quotes, interrupted runs and misleading progress. Run typecheck and lint before commits. Leave integration tests out as directed in AGENTS.md.

The per-gap step layout, quote retry policy and conservative handling of unavailable routes are implementation proposals. The builder chooses module boundaries, cache lifetime, precise retry counts and presentation within the existing run UI.
