# @dontblink/sdk

Launch tokens on [dontblink](https://dontblink.community) (Robinhood Chain, 4663) from code.

**You keep your key.** This package builds the transaction correctly — right params per
mode, vanity salt, and the stock-quoting tick that fails silently if you get it wrong.
Signing and broadcasting happen with your own viem wallet. There is no server in the
middle and nothing to trust us about.

Not on npm yet — it will be published as `@dontblink/sdk`. Until then, install from GitHub:

```bash
git clone https://github.com/dontblink-protocol/dontblink-sdk && cd dontblink-sdk
npm ci && npm run build
```

---

## Launch a token

```ts
import { createPublicClient, createWalletClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { launch, instantParams, robinhoodChain, DEFAULT_RPC } from '@dontblink/sdk'

const account = privateKeyToAccount(process.env.PK as `0x${string}`)
const publicClient = createPublicClient({ chain: robinhoodChain, transport: http(DEFAULT_RPC) })
const walletClient = createWalletClient({ account, chain: robinhoodChain, transport: http(DEFAULT_RPC) })

const { token, pool, vanity } = await launch({
  publicClient,
  walletClient,
  params: instantParams({ name: 'My Token', symbol: 'MTK' }),
  options: { onProgress: console.log },
})

console.log(token) // 0x…dbdb
```

That is the whole thing. Supply is fixed at 1B, all of it goes single-sided into a
Uniswap V3 pool in the same transaction, and the LP position is minted straight into
a lock contract that has no withdrawal path. You pay the launch fee and gas, nothing else.

**Pass `chain: robinhoodChain` to both clients.** A browser wallet
(`createWalletClient({ account, transport: custom(window.ethereum) })`, a JSON-RPC account)
needs it: with no chain on the client, viem refuses to send at all (`ChainNotFoundError`).
If you leave it out, `launch` passes `robinhoodChain` itself when it simulates and signs.
If a client is configured with any *other* chain, `launch` throws before its first RPC call:
a local key signs for `client.chain.id`, so a client set to chain 1 but pointed at a
Robinhood Chain RPC would otherwise sign a transaction for chain 1.

---

## The four modes

```ts
import { instantParams, curveParams, queueParams, stockQuotedParams } from '@dontblink/sdk'
```

| Builder | What it does |
|---|---|
| `instantParams` | Pool exists the same second. The default. |
| `curveParams` | Trades on a bonding curve first; graduates into a pool inside the buy that crosses the threshold. |
| `queueParams` | Window where everyone queues, then one clearing price for all of them. |
| `stockQuotedParams` | Paired with a tokenized stock instead of ETH — see below. |

Use the builder rather than assembling `LaunchParams` yourself. `launch` takes 21 fields
and several of them are the kind where a wrong value **does not revert** — it just
produces a token that behaves differently than you meant.

The builder decides the mode. Any other field can be overridden, but a `mode` in the
input is ignored — spreading `instantParams(...)` into `curveParams` still gives you a
curve launch. A field set to `undefined` counts as not set: `{ bio: undefined, referrer: undefined }`
gives the same params as `{}`, not an `undefined` referrer.

---

## Priced in a stock

Your token can trade against NVDA or TSLA instead of ETH. The opening range has to be
derived from that stock's own ETH pool:

```ts
import { launch, stockQuotedParams, stockMagnitude } from '@dontblink/sdk'

const NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC'
const { magnitude, info } = await stockMagnitude(publicClient, NVDA)

console.log(`pricing off the ${info.fee / 1e4}% pool: ${Number(info.activeWethDepth) / 1e18} WETH of depth at its current price`)

await launch({
  publicClient, walletClient,
  params: stockQuotedParams({ name: 'NVDA Cat', symbol: 'NCAT', quote: NVDA, startTickMagnitude: magnitude }),
})
```

**Do not reuse the ETH magnitude for a stock-quoted launch.** The pool opens roughly
ten times away from where you meant, the chain accepts it without reverting, and you
find out from the chart. `stockMagnitude` reads the live tick of the stock's ETH pool
and refuses outright if that pool is thinner than 1 WETH at its current price — a pool
that shallow can be shoved by anyone willing to spend pocket change, and your opening
price goes with it. `stockQuotedParams` rejects a `startTickMagnitude` that is not a
positive multiple of the launch pool's tick spacing below 887272.

Depth means **WETH at the current price**, not WETH in the pool. For each fee tier the
SDK computes the pool's active virtual WETH reserve from `pool.liquidity()` and
`slot0().sqrtPriceX96` — `L / √P` when WETH is token0, `L · √P` when it is token1
(exported as `activeWethDepth`) — and prices off the pool where that is largest. WETH
parked in a range far from the price counts for nothing: a pool holding 100 WETH out of
range plus `liquidity = 1` in range is refused, and cannot win the pool selection over
the real one either. `stockMagnitude` refuses:

- a pool with less than **1 WETH of active depth** at its current price, less than 1 WETH
  in its balance, or `pool.liquidity()` below `minActiveLiquidity`;
- a spot tick more than **200 ticks (~2%)** away from the pool's own **5-minute TWAP**
  (`pool.observe`) — a price someone just pushed doesn't match the last five minutes;
- a pool whose oracle history is too short to cover that window (`observe` reverts with
  `OLD`). It throws rather than trusting a price it cannot check; wait for history, grow
  it with `pool.increaseObservationCardinalityNext(n)`, or use a shorter window. Other
  contract reverts from `observe` also reject the quote without suggesting a shorter window.

If `observe` fails because of the RPC instead — HTTP 429 or 502, a timeout, a dropped
connection — that is reported as an RPC error with the original error as `cause`. It
says nothing about the pool's history, so retry; don't shorten the window.

Both `readQuote` and `stockMagnitude` refuse a client whose `chain` is set to anything
other than Robinhood Chain, or whose RPC reports another chain id, before reading a pool.
All reads are pinned to one block, and the thresholds are adjustable:

```ts
const { magnitude, info } = await stockMagnitude(publicClient, NVDA, {
  twapSeconds: 300,              // TWAP window; 0 turns the TWAP check off (not recommended)
  maxTickDeviation: 200,         // max |spot − TWAP|, in ticks
  minActiveWeth: 10n ** 18n,     // min active WETH depth (and WETH balance) of the pool, in wei
  minActiveLiquidity: 1n,        // min pool.liquidity()
  tiers: [500, 3000, 10_000],    // fee tiers to look in; any of 100 | 500 | 3000 | 10000
})
console.log(info.pool, info.fee, info.activeWethDepth, info.spotTick, info.twapTick, info.blockNumber)
```

The opening price is still computed from the spot tick — the same number the website
computes — and the TWAP only vetoes it. These checks stop a quick push of the price; they
do not stop someone willing to hold it off-market for the whole window against arbitrage.
Active depth is depth *near* the current price: a narrow position with a large `L` raises
it cheaply. The TWAP and the WETH-balance floor still apply to such a pool; to price off a
pool you trust and nothing else, pass only its tier in `tiers`.

There is no published Chainlink feed for these assets on this chain (checked
2026-08-19), so the pool *is* the price. That is also why only a few stocks are
usable rather than the forty-odd a venue quoting off-chain can list.

---

## Vanity addresses

Every token launched through the website ends in `…dbdb`. That suffix is **mined, not
granted** — the frontend tries salts until the predicted address matches. Calling
`launch` on the contract with a random salt gets you a random address, which is why
tokens launched by hand don't have it.

`launch` mines one by default. To control it:

```ts
await launch({
  publicClient, walletClient, params,
  options: { vanitySuffix: 'dbdb', vanityBudgetMs: 15_000 },
})
```

Each extra hex character multiplies the expected work by 16: four characters is ~65k
tries and lands in well under a second, six is ~16.7M and takes minutes. If the budget
runs out the SDK falls back to a random salt and sets `vanity: false` on the result —
a nice address should never be the reason a launch fails.

**The salt is bound to your wallet.** The contract mixes `creator` into it so nobody
can front-run your address by copying the salt out of your pending transaction. The
flip side: a salt mined for one wallet is worthless to another.

Mining it yourself:

```ts
import { mineVanitySalt, predictToken } from '@dontblink/sdk'
const { salt, address, vanity, tries } = mineVanitySalt(myAddress, { suffix: 'dbdb' })
```

---

## The address check

Before broadcasting, the SDK asks the contract's own `predictToken` whether it agrees
with the address computed locally, and throws if it doesn't. Local derivation and the
contract differing by a single byte means your token lands somewhere else — and by then
you have already paid. Skip it with `options: { verify: false }` if you are batching and
have already verified once.

Independently of that option, `launch` checks before it signs that both clients are on
Robinhood Chain (4663) — the `chain` they were created with, if any, and the chain id their
RPC reports — that `params.version` is 1, that a salt you pass is 32 bytes of hex, and that
the simulated launch returns the derived token address. After broadcasting, it isolates
`onProgress` errors (both synchronous throws and rejected promises) so receipt confirmation
is never skipped, verifies the mined receipt succeeded against `PORTAL` from a verified
`creator` sender, and handles same-nonce replacements: a speed-up (`repriced`) of the same
launch returns the final mined `receipt.transactionHash`, while a cancellation (`cancelled`),
replacement with a different transaction (`replaced`), replacement/receipt hash mismatch,
on-chain revert, or receipt wait failure throws a `LaunchError` carrying `txHash`, optional
`replacementHash`, `salt`, `predictedToken`, and `phase: 'confirm'` so you can inspect the
broadcast transaction before retrying.

---

## Read-only: recent launches, fees, risk tags

For agents and dashboards that only need to look. Nothing here signs or touches a key.

Not published to npm yet — run it from this repo:

```bash
npm ci && npm run build
node dist/cli.js launches --limit 20     # newest first, max 50
node dist/cli.js fees
```

```ts
import { listLaunches, getFees } from '@dontblink/sdk'

const launches = await listLaunches(publicClient, { limit: 20 })
// [{ time, symbol, mode, quoteSymbol, fees, rules, riskTags: ['quote:NVDA', ...] }, ...]
```

Three rules, on purpose:

- **Facts, not picks.** Results are newest-first and that is the only order. Risk tags are
  things you can check on-chain (what it is priced in, the mode, burns, how the per-account
  cap is enforced, repeat creators, missing socials). No scores, no "trending".
- **No graduation queries.** Bonding-curve progress is not read at all — it only serves
  racing other buyers.
- **Rate-limited.** RPC calls are spaced 200 ms apart and a call returns at most 50 launches.
  The limit is per process: it reads the public Robinhood Chain RPC directly, so several agents
  running it at once add up. A shared read API with one rate limit is the next step; the z500
  indexer we run today only indexes the BSC contracts, not the Robinhood Chain portal.

An agent skill wrapping the CLI lives in [`skills/dontblink-readonly`](skills/dontblink-readonly/SKILL.md).

---

## Reference

**Contracts**

| | |
|---|---|
| Portal (proxy, permanent) | `0x7a4EB7F99833178c6463184bd0D8d17b6FC2d59c` |
| Token implementation (v1) | `0xbdB3695972c977488F3B45607FF35432B5497702` |
| LP lock | `0x137f67344563cC98b0E2A5Ee644849bc846E070D` |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` |

**Chain.** `robinhoodChain` is the viem `Chain` for Robinhood Chain mainnet (id 4663,
ETH, `DEFAULT_RPC`). Pass it as `chain` when you create your clients.

**`launch()` returns**

```ts
{ token, pool, txHash, salt, vanity }
```

Keep `salt` — it is what makes the launch reproducible if you ever need to explain how
an address came about. `pool` is the zero address for a curve launch until it graduates.

**Fees.** The launch fee is read from the contract at call time; the SDK sends exactly
that and nothing more. Sending extra ETH does not buy you the first trade — the contract
refunds the surplus. A first buy is a separate transaction after the launch.

Because the fee is read live from an upgradeable proxy (through whatever RPC you gave
it), cap it with `maxLaunchFee` (wei). If the fee comes back higher, `launch` throws
before signing:

```ts
import { parseEther } from 'viem'
await launch({ publicClient, walletClient, params, options: { maxLaunchFee: parseEther('0.01') } })
```

---

## What this package deliberately does not do

It does not sign for you, hold your key, or run a server. Some launchpads offer an API
where one HTTP call creates the token because they sign on your behalf; that is a
different trade and it means trusting the operator.

Everything dontblink claims is meant to be checkable without asking us: the LP lock has
no withdrawal function in its bytecode, the treasury ledger is public and its sweep is
permissionless, and the adversarial tests are in the open. An endpoint that signs for
users would quietly add a "trust us" step to a product built to not need one.

BUSL-1.1
