// 用代币化股票计价时，那个必须算对的 `startTickMagnitude`。
//
// **这是整个 SDK 里最容易出错、且出错不会报错的地方。**
//
// v2 Portal 铺的是**单边**流动性：`tickLower = startTick`、另一端到底。它只吃一个
// magnitude（无符号），**符号由合约按地址排序自己定**（`token < quote ? -mag : +mag`）。
//
// 开盘价是相对报价资产的。把 ETH 计价用的 198000 照抄到 NVDA 计价的发行上，
// 开出来的池子价格差十倍上下 —— 而 `launch` **不会 revert**，池子照建、币照发，
// 只是价格是错的。这一条在主网 fork 上有实证与反例（合约侧 fork 测试 3/3，
// 其中一例就是照抄 ETH 值的反例）。

import { getAddress, parseAbi, type Address, type PublicClient } from 'viem'
import { START_TICK_MAGNITUDE, WETH, ZERO } from './core.js'

/** Robinhood Chain 上的 Uniswap V3 工厂。 */
export const V3_FACTORY: Address = '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA'

const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)'])
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)',
  'function token0() view returns (address)',
  'function liquidity() view returns (uint128)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives,uint160[] secondsPerLiquidityCumulativeX128s)',
])
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)'])

/**
 * 报价资产的池子太浅就不该用它计价 —— 开盘价取自那个池子的 tick，
 * 池子浅到几百美元就能推动，等于把开盘价交给任何一个愿意花点小钱的人。
 */
export const MIN_QUOTE_POOL_WETH = 10n ** 18n // 1 WETH

/**
 * 报价池在**当前价位**上至少要有的活跃流动性（`pool.liquidity()`），默认只要求非零。
 *
 * WETH 余额只说明池子里有钱，不说明钱在现价上：把 1 WETH 存在远离现价的区间里，
 * 余额检查照样通过，而现价处的活跃流动性是 0 —— 推动价格几乎不花钱。
 */
export const MIN_ACTIVE_LIQUIDITY = 1n

/** 拿现价和多长窗口的 TWAP 对照（秒）。 */
export const DEFAULT_TWAP_SECONDS = 300

/** 现价 tick 偏离 TWAP 的上限。200 tick ≈ 2%，正好是 1% 费率档的一个 spacing。 */
export const DEFAULT_MAX_TICK_DEVIATION = 200

export type QuoteOracleOptions = {
  /** 在哪些费率档上找报价池，默认 `[500, 3000, 10000]`。 */
  tiers?: number[]
  /** 见 {@link MIN_ACTIVE_LIQUIDITY}。至少为 1。 */
  minActiveLiquidity?: bigint
  /**
   * TWAP 窗口，默认 300 秒。`0` 表示**不做** TWAP 校验 —— 等于接受「最后一个推过
   * 报价池的人决定你的开盘价」，只在你另有校验手段时使用。
   */
  twapSeconds?: number
  /** 现价与 TWAP 允许的最大偏差（tick），默认 200。超出直接拒绝。 */
  maxTickDeviation?: number
  /** 所有读数钉在这个区块。默认取当前块号 —— 深度、流动性、现价、TWAP 必须描述同一个状态。 */
  blockNumber?: bigint
}

export type QuoteInfo = {
  /** 该资产 / WETH 的池子。 */
  pool: Address
  /** 池子里的 WETH 数量 —— 越深越不容易被推动。 */
  wethDepth: bigint
  /** 当前价位上的活跃流动性（`pool.liquidity()`）。 */
  activeLiquidity: bigint
  /** 报价池的现价 tick（池子原始方向：token1/token0）。 */
  spotTick: number
  /** 窗口内的算术平均 tick（同方向）；`twapSeconds: 0` 时为 null。 */
  twapTick: number | null
  /** 用的 TWAP 窗口（秒），0 表示没做校验。 */
  twapSeconds: number
  /** 以上读数所在的区块。 */
  blockNumber: bigint
  /** 「1 单位报价资产值多少 WETH」的 tick，已按符号归一。 */
  shiftTicks: number
  /** 按发行池 spacing 对齐之后的值。 */
  shiftAligned: number
}

function spacingOf(fee: number): number {
  if (fee === 100) return 1
  if (fee === 500) return 10
  if (fee === 3000) return 60
  if (fee === 10_000) return 200
  throw new Error(`unknown fee tier ${fee}`)
}

/** 与 Uniswap V3 `OracleLibrary.consult` 相同：两次累计值之差除以秒数，向负无穷取整。 */
export function arithmeticMeanTick(tickCumulativeStart: bigint, tickCumulativeEnd: bigint, seconds: number): number {
  const delta = tickCumulativeEnd - tickCumulativeStart
  const s = BigInt(seconds)
  let mean = delta / s
  if (delta < 0n && delta % s !== 0n) mean -= 1n
  return Number(mean)
}

/**
 * 读这个报价资产相对 ETH 的位置。
 *
 * 刻意从**池子的 tick** 取，而不是从任何美元喂价 —— tick 本身就是原始单位比，
 * 非 18 位小数的资产也不用额外换算。这条链上目前没有已发布的股票喂价
 * （2026-08-19 核实：同链竞品的合约里 oracle 相关代码出现 0 次，其 UI 也写着
 * "Chainlink feed pending"），所以**池子就是价格** —— 也正因为如此，这个价格必须先过三道检查：
 *
 *   1. 深度：池子里至少 1 WETH（{@link MIN_QUOTE_POOL_WETH}）；
 *   2. 活跃流动性：`pool.liquidity()` 不低于 {@link MIN_ACTIVE_LIQUIDITY}（钱得在现价上）；
 *   3. TWAP：`pool.observe([twapSeconds, 0])` 的平均 tick 与现价 `slot0().tick` 相差不超过
 *      `maxTickDeviation` —— 一笔刚推上去的价格会和过去 5 分钟的均价对不上。
 *
 * 开盘价仍按**现价** tick 计算（与网站前端一致，两边算出同一个数）；TWAP 只用来拒绝异常的现价。
 *
 * **观测历史不够时一律拒绝。** 报价池的 observation 环形缓冲太小、最早一条观测比窗口还新时，
 * `observe` 会 revert（`OLD`）。这时现价无从核对，宁可报错也不拿它开盘：等池子攒够历史、
 * 用 `pool.increaseObservationCardinalityNext(n)` 扩容（任何人都能调，随成交逐步填满），
 * 或改用更短的 `twapSeconds`。缓冲只有 1 格时，只要窗口内没有成交（tick 没变），`observe`
 * 照样能用，此时 TWAP 就等于现价。
 *
 * **边界**：这些检查拦的是「临时推一下价」。能在整个窗口内持续把价格压在偏离位置、并扛住
 * 套利的人，仍然能移动 TWAP；而窗口内 ±`maxTickDeviation` 的偏离按设计放行
 * （1% 档 spacing 对齐本身就有 ±100 tick 的取整）。
 */
export async function readQuote(client: PublicClient, quote: Address, opts: QuoteOracleOptions = {}): Promise<QuoteInfo> {
  const q = getAddress(quote)
  if (q === getAddress(WETH)) throw new Error('WETH is the base — no shift needed')

  const twapSeconds = opts.twapSeconds ?? DEFAULT_TWAP_SECONDS
  const maxTickDeviation = opts.maxTickDeviation ?? DEFAULT_MAX_TICK_DEVIATION
  const minActiveLiquidity = opts.minActiveLiquidity ?? MIN_ACTIVE_LIQUIDITY
  if (!Number.isInteger(twapSeconds) || twapSeconds < 0 || twapSeconds > 0xffff_ffff) {
    throw new Error(`twapSeconds must be an integer between 0 and 2^32-1, got ${twapSeconds}`)
  }
  if (!Number.isInteger(maxTickDeviation) || maxTickDeviation < 0) {
    throw new Error(`maxTickDeviation must be a non-negative integer, got ${maxTickDeviation}`)
  }
  if (typeof minActiveLiquidity !== 'bigint' || minActiveLiquidity < 1n) {
    throw new Error('minActiveLiquidity must be a bigint >= 1n — a pool with no active liquidity can be moved for free')
  }

  const blockNumber = opts.blockNumber ?? (await client.getBlockNumber())

  // 按**真实深度**挑池子，不按费率档的惯例。同一对可能在多个档上都有池子，
  // 而其中一些薄到只有几 wei —— 或者钱全在现价之外。
  const tiers = opts.tiers ?? [500, 3000, 10_000]
  const pools: { pool: Address; depth: bigint; liquidity: bigint }[] = []
  for (const fee of tiers) {
    const pool = (await client.readContract({
      address: V3_FACTORY,
      abi: factoryAbi,
      functionName: 'getPool',
      args: [q, WETH, fee],
      blockNumber,
    })) as Address
    if (pool === ZERO) continue
    const depth = (await client.readContract({
      address: WETH,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [pool],
      blockNumber,
    })) as bigint
    const liquidity = (await client.readContract({
      address: pool,
      abi: poolAbi,
      functionName: 'liquidity',
      blockNumber,
    })) as bigint
    pools.push({ pool, depth, liquidity })
  }
  if (!pools.length) throw new Error(`no ${q}/WETH pool on this chain — cannot price a launch against it`)

  // 只在「现价上有活跃流动性」的池子里比深度：余额再大、全在区间外的池子推起来也不花钱。
  const active = pools.filter((p) => p.liquidity >= minActiveLiquidity)
  if (!active.length) {
    throw new Error(
      `no ${q}/WETH pool has active liquidity at its current price (pool.liquidity() < ${minActiveLiquidity}) — ` +
        `its WETH sits outside the current range, so the price can be pushed for almost nothing. ` +
        `Pick a quote asset with liquidity around the current price.`,
    )
  }
  const best = active.reduce((a, b) => (b.depth > a.depth ? b : a))
  if (best.depth < MIN_QUOTE_POOL_WETH) {
    throw new Error(
      `quote pool too thin (${best.depth} wei WETH) — a launch priced off it can be moved by anyone. ` +
        `Pick a quote asset with a deeper pool.`,
    )
  }

  const [, spotTick, , observationCardinality] = (await client.readContract({
    address: best.pool,
    abi: poolAbi,
    functionName: 'slot0',
    blockNumber,
  })) as readonly [bigint, number, number, number, number, number, boolean]
  const token0 = (await client.readContract({
    address: best.pool,
    abi: poolAbi,
    functionName: 'token0',
    blockNumber,
  })) as Address

  let twapTick: number | null = null
  if (twapSeconds > 0) {
    let tickCumulatives: readonly bigint[]
    try {
      ;[tickCumulatives] = (await client.readContract({
        address: best.pool,
        abi: poolAbi,
        functionName: 'observe',
        args: [[twapSeconds, 0]],
        blockNumber,
      })) as readonly [readonly bigint[], readonly bigint[]]
    } catch (error) {
      throw new Error(
        `quote pool ${best.pool} cannot report a ${twapSeconds}s TWAP (observation cardinality ${observationCardinality}) — ` +
          `its oracle history does not cover the window, so the spot price cannot be checked. Refusing rather than ` +
          `trusting an unverifiable price. Retry once the pool has enough history, grow it with ` +
          `pool.increaseObservationCardinalityNext(n), or pass a shorter twapSeconds.`,
        { cause: error },
      )
    }
    if (tickCumulatives.length !== 2) throw new Error(`quote pool ${best.pool} returned a malformed observe() result`)
    twapTick = arithmeticMeanTick(tickCumulatives[0], tickCumulatives[1], twapSeconds)
    const deviation = Math.abs(spotTick - twapTick)
    if (deviation > maxTickDeviation) {
      throw new Error(
        `quote pool ${best.pool} spot tick ${spotTick} is ${deviation} ticks from its ${twapSeconds}s TWAP ${twapTick} ` +
          `(max ${maxTickDeviation}) — the price looks freshly pushed. Refusing to open a launch at it; retry later.`,
      )
    }
  }

  // 池子的 tick 是 token1/token0。我们要的是「WETH per quote」，
  // 所以 token0 是 WETH 的时候取反。
  const shiftTicks = getAddress(token0) === getAddress(WETH) ? -spotTick : spotTick
  return {
    pool: best.pool,
    wethDepth: best.depth,
    activeLiquidity: best.liquidity,
    spotTick,
    twapTick,
    twapSeconds,
    blockNumber,
    shiftTicks,
    shiftAligned: shiftTicks,
  }
}

/**
 * 算出用这个报价资产发行时该传的 `startTickMagnitude`。
 *
 * 公式 = ETH 计价的基础值 + 该资产相对 WETH 的 tick 偏移，按发行池 spacing 对齐。
 * **就近取整**（`Math.round`）—— 与网站前端一致，两边算出来的是同一个数。
 *
 * 已在主网 fork 上实证：换算回 WETH 之后与 ETH 计价开在同一个真实价位，
 * 误差不超过一个 spacing。报价池的深度、活跃流动性与 TWAP 检查见 {@link readQuote}；
 * 相关阈值都可以通过 `opts` 调整。
 */
export async function stockMagnitude(
  client: PublicClient,
  quote: Address,
  opts: { poolFee?: number; baseMagnitude?: number } & QuoteOracleOptions = {},
): Promise<{ magnitude: number; info: QuoteInfo }> {
  const fee = opts.poolFee ?? 10_000
  const spacing = spacingOf(fee)
  const info = await readQuote(client, quote, opts)
  const aligned = Math.round(info.shiftTicks / spacing) * spacing
  const magnitude = (opts.baseMagnitude ?? START_TICK_MAGNITUDE) + aligned

  if (magnitude % spacing !== 0) {
    throw new Error(`magnitude ${magnitude} is not a multiple of spacing ${spacing}`)
  }
  // 合约把它当 uint24，且 mag == 0 直接 revert BadParams。
  if (magnitude <= 0 || magnitude >= 887_272) {
    throw new Error(
      `magnitude ${magnitude} out of range — this quote asset sits too far from ETH to price a launch against`,
    )
  }
  return { magnitude, info: { ...info, shiftAligned: aligned } }
}
