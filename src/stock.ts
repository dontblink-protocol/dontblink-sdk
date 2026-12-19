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
import { CHAIN_ID, FEE_TIERS, MAX_TICK_MAGNITUDE, START_TICK_MAGNITUDE, WETH, ZERO, tickSpacingOf } from './core.js'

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
 *
 * 这是 `minActiveWeth` 的默认值：报价池**在现价处的活跃虚拟 WETH 深度**
 * （{@link activeWethDepth}）至少要有这么多，池子里的 WETH 余额也至少要有这么多。
 */
export const MIN_QUOTE_POOL_WETH = 10n ** 18n // 1 WETH

/**
 * 报价池在**当前价位**上至少要有的活跃流动性（`pool.liquidity()`），默认只要求非零。
 *
 * 这只是个下限，真正的门槛是 {@link activeWethDepth}：`liquidity` 是没有单位的 √(x·y)，
 * 1n 和 10^22 都「非零」。只看它的话，在远离现价处停 1 WETH、现价上只铺 `liquidity = 1`，
 * 余额检查和非零检查都能过，而推动价格几乎不花钱。
 */
export const MIN_ACTIVE_LIQUIDITY = 1n

/**
 * 现价处等效的**活跃虚拟 WETH 深度**（wei）。
 *
 * Uniswap V3 在当前价位上表现得像一个储备为虚拟值的常数乘积池：
 * `x_virtual = L / √P`（token0）、`y_virtual = L · √P`（token1），其中 `P = token1/token0`、
 * `√P = sqrtPriceX96 / 2^96`。所以
 *
 * - WETH 是 token0：`activeWethDepth = (L << 96) / sqrtPriceX96`
 * - WETH 是 token1：`activeWethDepth = (L · sqrtPriceX96) >> 96`
 *
 * 它只数**现价上**的流动性：停在区间外的 WETH 不计入（那部分钱挡不住推价）。
 * 它衡量的是现价附近的边际深度 —— 一个很窄、但 L 很大的集中仓位也能把它抬高，
 * 所以 {@link readQuote} 同时要求池子的真实 WETH 余额不低于同一门槛，并保留 TWAP 校验。
 */
export function activeWethDepth(args: { liquidity: bigint; sqrtPriceX96: bigint; wethIsToken0: boolean }): bigint {
  const { liquidity, sqrtPriceX96, wethIsToken0 } = args
  if (typeof liquidity !== 'bigint' || liquidity < 0n) throw new RangeError(`liquidity must be a non-negative bigint, got ${String(liquidity)}`)
  if (typeof sqrtPriceX96 !== 'bigint' || sqrtPriceX96 <= 0n) {
    throw new RangeError(`sqrtPriceX96 must be a positive bigint (pool initialized), got ${String(sqrtPriceX96)}`)
  }
  return wethIsToken0 ? (liquidity << 96n) / sqrtPriceX96 : (liquidity * sqrtPriceX96) >> 96n
}

/** 默认在这几档上找报价池。 */
export const DEFAULT_QUOTE_TIERS: readonly number[] = Object.freeze([500, 3000, 10_000])

/** 拿现价和多长窗口的 TWAP 对照（秒）。 */
export const DEFAULT_TWAP_SECONDS = 300

/** 现价 tick 偏离 TWAP 的上限。200 tick ≈ 2%，正好是 1% 费率档的一个 spacing。 */
export const DEFAULT_MAX_TICK_DEVIATION = 200

export type QuoteOracleOptions = {
  /**
   * 在哪些费率档上找报价池，默认 `[500, 3000, 10000]`。必须非空，且每一档都是
   * `100 | 500 | 3000 | 10000` 之一。想钉死某个你信得过的池子，就只传它那一档。
   */
  tiers?: number[]
  /** 见 {@link MIN_ACTIVE_LIQUIDITY}。至少为 1。 */
  minActiveLiquidity?: bigint
  /**
   * 报价池现价处的活跃虚拟 WETH 深度（{@link activeWethDepth}）与 WETH 余额的下限（wei），
   * 默认 {@link MIN_QUOTE_POOL_WETH}（1 WETH）。至少为 1。调低等于接受更容易被推动的开盘价。
   */
  minActiveWeth?: bigint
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
  /** 这个池子的费率档。 */
  fee: number
  /** 池子合约持有的 WETH 总量（含区间外的部分），仅供参考 —— 选池按 {@link QuoteInfo.activeWethDepth}。 */
  wethDepth: bigint
  /** 现价处的活跃虚拟 WETH 深度（wei），见 {@link activeWethDepth}。选池与门槛都以它为准。 */
  activeWethDepth: bigint
  /** 当前价位上的活跃流动性（`pool.liquidity()`）。 */
  activeLiquidity: bigint
  /** 报价池 `slot0().sqrtPriceX96`，与 `activeLiquidity` 一起可以复算 `activeWethDepth`。 */
  sqrtPriceX96: bigint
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

// ---------------------------------------------------------------- observe() 失败归因
//
// observe() 失败有两类完全不同的原因，给的出路也完全不同：
//   - 合约 revert（典型是 `OLD`：观测历史覆盖不了窗口）—— 出路是等历史 / 扩容 / 缩短窗口；
//   - RPC / 传输层出错（HTTP 429/502、超时、断连、限流）—— 跟池子的历史毫无关系，
//     这时劝人「缩短或关掉 TWAP」是在诱导他拆掉防线。
// 所以只有**正面确认**是合约 revert、且整条错误链上**没有**任何传输层特征时，才按 revert 处理；
// 其余一律按 RPC 出错报告，原错误挂在 cause 上。

const TRANSPORT_ERROR_NAMES = new Set([
  'HttpRequestError',
  'TimeoutError',
  'WebSocketRequestError',
  'SocketClosedError',
  'AbortError',
  'LimitExceededRpcError',
  'ResourceUnavailableRpcError',
  'ResourceNotFoundRpcError',
  'MethodNotFoundRpcError',
  'MethodNotSupportedRpcError',
  'UnsupportedProviderMethodError',
  'UnauthorizedProviderError',
  'ProviderDisconnectedError',
  'ChainDisconnectedError',
  'ParseRpcError',
  'InvalidRequestRpcError',
  'JsonRpcVersionUnsupportedError',
])
/** JSON-RPC / EIP-1193 里表示「节点或连接出了问题」的数字错误码。 */
const TRANSPORT_ERROR_CODES = new Set<unknown>([429, -32005, -32002, -32001, 4900, 4901])
/** Node / undici 的网络错误码（ECONNRESET、ETIMEDOUT、UND_ERR_SOCKET …）。 */
const NETWORK_CODE =
  /^(?:ECONN(?:REFUSED|RESET|ABORTED)|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EPROTO|ERR_SOCKET_[A-Z_]+|ERR_TLS_[A-Z_]+|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_[A-Z_]+)$/
const TRANSPORT_TEXT =
  /time[ds]? ?out|timeout|too many requests|rate[ -]?limit|bad gateway|service unavailable|gateway time-?out|fetch failed|failed to fetch|network ?error|socket hang up|connection (?:refused|reset|closed)|ECONN(?:REFUSED|RESET|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|\b(?:429|502|503|504)\b/i
const REVERT_TEXT = /execution reverted|\breverted\b|\brevert\b|VM Exception/i
/** Uniswap V3 `Oracle.observe` 观测历史不够时的 revert 原因（区分大小写）。 */
const OLD_REASON = /\bOLD\b/

type ErrorLink = {
  name?: unknown
  code?: unknown
  status?: unknown
  message?: unknown
  details?: unknown
  shortMessage?: unknown
  reason?: unknown
  raw?: unknown
  data?: unknown
  cause?: unknown
  walk?: unknown
}

/** 沿 `cause` 展开整条错误链（防环、限深）。 */
function errorChain(error: unknown): ErrorLink[] {
  const out: ErrorLink[] = []
  const seen = new Set<unknown>()
  let e: unknown = error
  while (e !== null && typeof e === 'object' && !seen.has(e) && out.length < 32) {
    seen.add(e)
    out.push(e as ErrorLink)
    e = (e as ErrorLink).cause
  }
  return out
}

/**
 * 这一环里**节点 / 网络自己说的话**。viem 的包装错误（ContractFunctionExecutionError 等）的
 * message 里有 viem 自己写的模板句（例如 "reverted with the following reason"），不能拿来判断；
 * 它们的 `details` 才是沿 cause 传上来的原始节点信息。
 */
function nodeText(e: ErrorLink): string {
  const isViem = typeof e.shortMessage === 'string' && typeof e.walk === 'function'
  const parts = isViem ? [e.details] : [e.message, e.details]
  if (e.name === 'ContractFunctionRevertedError') parts.push(e.reason)
  return parts.filter((p): p is string => typeof p === 'string').join(' | ')
}

/** JSON-RPC 节点常用来承载合法 execution revert 错误体的 HTTP 状态码（viem 2.57+ 会在 RpcRequestError 上保留 .status）。 */
const JSON_RPC_REVERT_HTTP_STATUSES = new Set([200, 400, 500])

function isTransportLink(e: ErrorLink): boolean {
  if (typeof e.name === 'string' && TRANSPORT_ERROR_NAMES.has(e.name)) return true
  if (typeof e.status === 'number') {
    // 非 RpcRequestError（如 HttpRequestError）、纯传输状态码（408/429/502/503/504 等），
    // 或自身不含正面 revert 证据的 RpcRequestError（如 HTTP 500 + -32603），一律按传输/节点错误判定。
    if (e.name !== 'RpcRequestError' || !JSON_RPC_REVERT_HTTP_STATUSES.has(e.status) || !isRevertLink(e)) {
      return true
    }
  }
  if (typeof e.code === 'string' && NETWORK_CODE.test(e.code)) return true
  if (TRANSPORT_ERROR_CODES.has(e.code)) return true
  return TRANSPORT_TEXT.test(nodeText(e))
}

function hasRevertBytes(raw: unknown): boolean {
  return typeof raw === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(raw)
}

function isRevertLink(e: ErrorLink): boolean {
  if (e.name === 'ExecutionRevertedError' || e.name === 'RawContractError') return true
  if (e.code === 3) return true // EIP-1474：execution reverted
  if (e.name === 'ContractFunctionRevertedError') {
    // viem 也会把 -32603（InternalRpcError）包成 ContractFunctionRevertedError —— 那可能只是
    // 节点超时。只认带 revert 数据、或节点原话明确是 revert 的。
    if (hasRevertBytes(e.raw) || (e.data !== undefined && e.data !== null)) return true
  }
  const text = nodeText(e)
  return REVERT_TEXT.test(text) || OLD_REASON.test(text)
}

/**
 * 这个错误是不是**合约自己 revert** 出来的（而不是 RPC / 网络出错）。
 *
 * 只有在错误链上找到正面的 revert 证据、且整条链上没有任何传输层特征（HTTP 状态码、超时、
 * 断连、限流、网络错误码）时才返回 true。拿不准的一律 false —— 宁可当作 RPC 出错让人重试，
 * 也不劝人去缩短或关掉 TWAP。
 */
export function isContractRevert(error: unknown): boolean {
  const chain = errorChain(error)
  if (!chain.length || chain.some(isTransportLink)) return false
  return chain.some(isRevertLink)
}

/** 一句话说清 RPC 出了什么错：有 HTTP 状态码就带上，正文取错误链最深处（节点 / 网络的原话）。 */
function describeTransportError(error: unknown): string {
  const chain = errorChain(error)
  if (!chain.length) return String(error)
  const pick = (v: unknown) => (typeof v === 'string' && v.trim() ? v.split('\n')[0] : undefined)
  const status = chain.find((e) => typeof e.status === 'number')?.status
  const deepest = chain[chain.length - 1]
  const text = pick(deepest.details) ?? pick(deepest.reason) ?? pick(deepest.message) ?? pick(deepest.shortMessage) ?? 'unknown error'
  const code = typeof deepest.code === 'number' || typeof deepest.code === 'string' ? ` (code ${deepest.code})` : ''
  return `${status !== undefined ? `HTTP ${status}: ` : ''}${text}${code}`
}

/** 错误链上 viem 解出来的 revert 原因（比如 `OLD`），没有就是 undefined。 */
function revertReason(error: unknown): string | undefined {
  for (const e of errorChain(error)) {
    if (e.name === 'ContractFunctionRevertedError' && typeof e.reason === 'string' && e.reason) return e.reason
  }
  return undefined
}

/** 该 revert 是否明确属于 Uniswap V3 `Oracle.observe` 观测历史覆盖不足（`OLD`）。 */
function isOldObservationRevert(error: unknown): boolean {
  const reason = revertReason(error)
  if (reason !== undefined) return OLD_REASON.test(reason)
  return errorChain(error).some((e) => OLD_REASON.test(nodeText(e)))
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
 * "Chainlink feed pending"），所以**池子就是价格** —— 也正因为如此，这个价格必须先过这几道检查：
 *
 *   1. 链：`client.chain`（若设置）和 `client.getChainId()` 都必须是 Robinhood Chain（4663）；
 *   2. 深度：按**现价处的活跃虚拟 WETH 深度**（{@link activeWethDepth}）选池，选中的池子
 *      这个深度与 WETH 余额都至少 `minActiveWeth`（默认 1 WETH，{@link MIN_QUOTE_POOL_WETH}），
 *      `pool.liquidity()` 不低于 `minActiveLiquidity`。停在区间外的 WETH 不算数；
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
 * **RPC 出错不是观测历史不够。** `observe` 因 HTTP 429/502、超时、断连、限流等失败时
 * （见 {@link isContractRevert}），直接按 RPC 错误抛出（原错误在 `cause` 上），不给「缩短窗口」的建议。
 *
 * **边界**：这些检查拦的是「临时推一下价」。能在整个窗口内持续把价格压在偏离位置、并扛住
 * 套利的人，仍然能移动 TWAP；而窗口内 ±`maxTickDeviation` 的偏离按设计放行
 * （1% 档 spacing 对齐本身就有 ±100 tick 的取整）。活跃深度衡量的是现价附近的边际深度，
 * 一个很窄但 L 很大的集中仓位能把它抬高 —— 想钉死某个你信得过的池子，就只传它那一档 `tiers`。
 */
export async function readQuote(client: PublicClient, quote: Address, opts: QuoteOracleOptions = {}): Promise<QuoteInfo> {
  const q = getAddress(quote)
  const weth = getAddress(WETH)
  if (q === weth) throw new Error('WETH is the base — no shift needed')

  // 0) 参数与链 —— 全在第一次读链之前。
  const twapSeconds = opts.twapSeconds ?? DEFAULT_TWAP_SECONDS
  const maxTickDeviation = opts.maxTickDeviation ?? DEFAULT_MAX_TICK_DEVIATION
  const minActiveLiquidity = opts.minActiveLiquidity ?? MIN_ACTIVE_LIQUIDITY
  const minActiveWeth = opts.minActiveWeth ?? MIN_QUOTE_POOL_WETH
  if (!Number.isInteger(twapSeconds) || twapSeconds < 0 || twapSeconds > 0xffff_ffff) {
    throw new Error(`twapSeconds must be an integer between 0 and 2^32-1, got ${twapSeconds}`)
  }
  if (!Number.isInteger(maxTickDeviation) || maxTickDeviation < 0) {
    throw new Error(`maxTickDeviation must be a non-negative integer, got ${maxTickDeviation}`)
  }
  if (typeof minActiveLiquidity !== 'bigint' || minActiveLiquidity < 1n) {
    throw new Error('minActiveLiquidity must be a bigint >= 1n — a pool with no active liquidity can be moved for free')
  }
  if (typeof minActiveWeth !== 'bigint' || minActiveWeth < 1n) {
    throw new Error('minActiveWeth must be a bigint >= 1n (wei of WETH, e.g. parseEther("1"))')
  }
  const tiers = opts.tiers ?? DEFAULT_QUOTE_TIERS
  if (!Array.isArray(tiers) || tiers.length === 0 || !tiers.every((t) => (FEE_TIERS as readonly unknown[]).includes(t))) {
    const got = JSON.stringify(tiers, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))
    throw new Error(`tiers must be a non-empty array of supported fee tiers (${FEE_TIERS.join(' | ')}), got ${got}`)
  }
  if (client.chain && client.chain.id !== CHAIN_ID) {
    throw new Error(
      `wrong chain: client.chain is ${client.chain.id} — dontblink quote pools live on Robinhood Chain (${CHAIN_ID})`,
    )
  }
  const chainId = await client.getChainId()
  if (chainId !== CHAIN_ID) {
    throw new Error(
      `wrong chain: client is connected to chain ${chainId} — dontblink quote pools live on Robinhood Chain (${CHAIN_ID})`,
    )
  }

  const blockNumber = opts.blockNumber ?? (await client.getBlockNumber())

  // 1) 每一档的池子：按**现价处的活跃虚拟 WETH 深度**挑，不按费率档的惯例，也不按池子的
  //    WETH 余额 —— 余额里可能大半停在远离现价的区间，推价时一分力都不出。
  //    所有读数钉在同一个区块。
  const empty: { pool: Address; fee: number }[] = []
  const live: {
    pool: Address
    fee: number
    liquidity: bigint
    sqrtPriceX96: bigint
    spotTick: number
    observationCardinality: number
    wethIsToken0: boolean
    wethDepth: bigint
    activeWethDepth: bigint
  }[] = []
  for (const fee of new Set(tiers)) {
    const pool = getAddress(
      (await client.readContract({
        address: V3_FACTORY,
        abi: factoryAbi,
        functionName: 'getPool',
        args: [q, weth, fee],
        blockNumber,
      })) as Address,
    )
    if (pool === ZERO) continue
    const liquidity = (await client.readContract({ address: pool, abi: poolAbi, functionName: 'liquidity', blockNumber })) as bigint
    if (liquidity <= 0n) {
      empty.push({ pool, fee })
      continue
    }
    const [sqrtPriceX96, spotTick, , observationCardinality] = (await client.readContract({
      address: pool,
      abi: poolAbi,
      functionName: 'slot0',
      blockNumber,
    })) as readonly [bigint, number, number, number, number, number, boolean]
    const token0 = getAddress(
      (await client.readContract({ address: pool, abi: poolAbi, functionName: 'token0', blockNumber })) as Address,
    )
    if (token0 !== weth && token0 !== q) {
      throw new Error(`pool ${pool} (fee ${fee}) reports token0 ${token0}, which is neither ${q} nor WETH — refusing to price off it`)
    }
    const wethDepth = (await client.readContract({
      address: weth,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [pool],
      blockNumber,
    })) as bigint
    const wethIsToken0 = token0 === weth
    live.push({
      pool,
      fee,
      liquidity,
      sqrtPriceX96,
      spotTick,
      observationCardinality,
      wethIsToken0,
      wethDepth,
      // sqrtPriceX96 == 0 只会出现在未初始化的池子上（那种池子 liquidity 也是 0），按没有深度算。
      activeWethDepth: sqrtPriceX96 > 0n ? activeWethDepth({ liquidity, sqrtPriceX96, wethIsToken0 }) : 0n,
    })
  }
  if (!empty.length && !live.length) throw new Error(`no ${q}/WETH pool on this chain — cannot price a launch against it`)

  const problems = (p: (typeof live)[number]): string[] => {
    const out: string[] = []
    if (p.liquidity < minActiveLiquidity) out.push(`active liquidity ${p.liquidity} < minActiveLiquidity ${minActiveLiquidity}`)
    if (p.activeWethDepth < minActiveWeth) {
      out.push(`active WETH depth at the current price ${p.activeWethDepth} wei < ${minActiveWeth} wei`)
    }
    if (p.wethDepth < minActiveWeth) out.push(`WETH balance ${p.wethDepth} wei < ${minActiveWeth} wei`)
    return out
  }
  const eligible = live.filter((p) => problems(p).length === 0)
  if (!eligible.length) {
    const lines = [
      ...live.map((p) => `fee ${p.fee} pool ${p.pool}: ${problems(p).join(', ')}`),
      ...empty.map((p) => `fee ${p.fee} pool ${p.pool}: no active liquidity at its current price (pool.liquidity() = 0)`),
    ]
    throw new Error(
      `quote pool too thin — no ${q}/WETH pool has enough active liquidity at its current price ` +
        `(needs >= ${minActiveWeth} wei of active WETH depth and of WETH balance, pool.liquidity() >= ${minActiveLiquidity}). ` +
        `${lines.join('; ')}. WETH parked outside the current price range does not count: such a pool can be pushed ` +
        `for almost nothing, and a launch priced off it can be moved by anyone. Pick a quote asset with a deeper pool.`,
    )
  }
  // 平手时保留 tiers 里靠前的那个，结果确定。
  const best = eligible.reduce((a, b) => (b.activeWethDepth > a.activeWethDepth ? b : a))
  const { spotTick } = best

  // 2) TWAP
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
      if (isContractRevert(error)) {
        const reason = revertReason(error)
        if (isOldObservationRevert(error)) {
          throw new Error(
            `quote pool ${best.pool} cannot report a ${twapSeconds}s TWAP (observation cardinality ${best.observationCardinality}) — ` +
              `observe() reverted${reason ? ` with "${reason}"` : ' with "OLD"'}: its oracle history does not cover the window, so the ` +
              `spot price cannot be checked. Refusing rather than trusting an unverifiable price. Retry once the pool has ` +
              `enough history, grow it with pool.increaseObservationCardinalityNext(n), or pass a shorter twapSeconds.`,
            { cause: error },
          )
        }
        throw new Error(
          `quote pool ${best.pool} cannot report a ${twapSeconds}s TWAP (observation cardinality ${best.observationCardinality}) — ` +
            `observe() reverted${reason ? ` with "${reason}"` : ' without a reason'}, so the spot price cannot be checked. ` +
            `Refusing rather than trusting an unverifiable price; check the pool contract or RPC state before retrying.`,
          { cause: error },
        )
      }
      throw new Error(
        `quote pool ${best.pool}: the RPC call observe([${twapSeconds}, 0]) failed before the pool could answer ` +
          `(${describeTransportError(error)}) — a transport / node error, not a contract revert. It says nothing about the ` +
          `pool's oracle history, so changing the TWAP window will not help: check the RPC endpoint ` +
          `(rate limit, outage, timeout) and retry.`,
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
  const shiftTicks = best.wethIsToken0 ? -spotTick : spotTick
  return {
    pool: best.pool,
    fee: best.fee,
    wethDepth: best.wethDepth,
    activeWethDepth: best.activeWethDepth,
    activeLiquidity: best.liquidity,
    sqrtPriceX96: best.sqrtPriceX96,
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
  const spacing = tickSpacingOf(fee)
  const info = await readQuote(client, quote, opts)
  const aligned = Math.round(info.shiftTicks / spacing) * spacing
  const magnitude = (opts.baseMagnitude ?? START_TICK_MAGNITUDE) + aligned

  if (magnitude % spacing !== 0) {
    throw new Error(`magnitude ${magnitude} is not a multiple of spacing ${spacing}`)
  }
  // 合约把它当 uint24，且 mag == 0 直接 revert BadParams。
  if (magnitude <= 0 || magnitude >= MAX_TICK_MAGNITUDE) {
    throw new Error(
      `magnitude ${magnitude} out of range — this quote asset sits too far from ETH to price a launch against`,
    )
  }
  return { magnitude, info: { ...info, shiftAligned: aligned } }
}
