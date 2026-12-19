// 安全加固的单元测试：launch() 的入口校验 / 费用上限 / 回执状态，参数构造器的 mode，
// stockMagnitude() 的活跃流动性与 TWAP 检查。全部用 mock 的 PublicClient / WalletClient，不联网。
// 跑之前要先 build（npm test 会自己 build）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress } from 'viem'
// 命名空间导入：某个导出缺失时只让用到它的那条测试失败，而不是整个文件加载失败
import * as sdk from '../dist/index.js'

const {
  CHAIN_ID,
  DEFAULT_MAX_TICK_DEVIATION,
  DEFAULT_TWAP_SECONDS,
  Mode,
  START_TICK_MAGNITUDE,
  V3_FACTORY,
  WETH,
  ZERO,
  arithmeticMeanTick,
  curveParams,
  instantParams,
  launch,
  predictToken,
  queueParams,
  stockMagnitude,
  stockQuotedParams,
} = sdk

const CREATOR = getAddress('0x1111111111111111111111111111111111111111')
const SALT = `0x${'22'.repeat(32)}`
const LAUNCH_POOL = getAddress('0x3333333333333333333333333333333333333333')
const TX = `0x${'ab'.repeat(32)}`
const FEE = 2_000_000_000_000_000n // 0.002 ETH
const PREDICTED = predictToken(CREATOR, SALT)

// ---------------------------------------------------------------- launch()

function launchClients({ chainId = CHAIN_ID, walletChainId = chainId, fee = FEE, status = 'success', simulatedToken = PREDICTED } = {}) {
  const calls = []
  const publicClient = {
    async getChainId() { calls.push('public.getChainId'); return chainId },
    async readContract(req) {
      calls.push(`read:${req.functionName}`)
      if (req.functionName === 'predictToken') return PREDICTED
      if (req.functionName === 'fees') return [fee, 100, 2000, 0]
      throw new Error(`unexpected read ${req.functionName}`)
    },
    async simulateContract(req) {
      calls.push('simulate')
      return { request: { ...req }, result: [simulatedToken, LAUNCH_POOL] }
    },
    async waitForTransactionReceipt({ hash }) {
      calls.push('waitForReceipt')
      return { transactionHash: hash, status }
    },
  }
  const walletClient = {
    account: { address: CREATOR, type: 'json-rpc' },
    async getChainId() { calls.push('wallet.getChainId'); return walletChainId },
    async writeContract(req) { calls.push('sign'); walletClient.signed = req; return TX },
  }
  return { publicClient, walletClient, calls }
}

const PARAMS = instantParams({ name: 'Test', symbol: 'TST' })
const run = (c, { params = PARAMS, options = {} } = {}) =>
  launch({ publicClient: c.publicClient, walletClient: c.walletClient, params, options: { salt: SALT, ...options } })

test('launch: 成功路径 —— 签的是模拟出的请求、value 等于链上发行费，返回推导出的地址', async () => {
  const c = launchClients()
  const r = await run(c)
  assert.equal(r.token, PREDICTED)
  assert.equal(r.pool, LAUNCH_POOL)
  assert.equal(r.txHash, TX)
  assert.equal(c.walletClient.signed.value, FEE)
  assert.deepEqual(c.calls, ['public.getChainId', 'wallet.getChainId', 'read:predictToken', 'read:fees', 'simulate', 'sign', 'waitForReceipt'])
})

test('launch: 回执 status 不是 success 必须抛错，不能把 revert 当成功返回', async () => {
  const c = launchClients({ status: 'reverted' })
  await assert.rejects(run(c), (e) => /reverted/.test(e.message) && e.message.includes(TX))
  assert.ok(c.calls.includes('sign'))
})

test('launch: 发行费超过 maxLaunchFee —— 在模拟和签名之前拒绝', async () => {
  const c = launchClients({ fee: 5n * 10n ** 18n }) // 费率突变 / RPC 作恶：5 ETH
  await assert.rejects(run(c, { options: { maxLaunchFee: 10n ** 16n } }), /exceeds maxLaunchFee/)
  assert.ok(!c.calls.includes('simulate') && !c.calls.includes('sign'), c.calls.join(','))
})

test('launch: 发行费等于 maxLaunchFee 照常发', async () => {
  const c = launchClients()
  const r = await run(c, { options: { maxLaunchFee: FEE } })
  assert.equal(r.token, PREDICTED)
})

test('launch: maxLaunchFee 必须是非负 bigint（防 0.01 这种 ETH 单位的数字），任何 RPC 之前就拒绝', async () => {
  for (const bad of [0.01, 1e16, '10000000000000000', -1n]) {
    const c = launchClients()
    await assert.rejects(run(c, { options: { maxLaunchFee: bad } }), /maxLaunchFee must be a non-negative bigint/)
    assert.deepEqual(c.calls, [])
  }
})

test('launch: publicClient 或 walletClient 不在 4663 —— 不读链、不签名', async () => {
  for (const [chainId, walletChainId] of [[1, CHAIN_ID], [CHAIN_ID, 1], [8453, 8453]]) {
    const c = launchClients({ chainId, walletChainId })
    await assert.rejects(run(c), /wrong chain/)
    assert.ok(!c.calls.some((x) => x.startsWith('read:') || x === 'sign'), c.calls.join(','))
  }
  // 不传 salt 时也在挖盐之前就拒绝
  const c = launchClients({ walletChainId: 1 })
  await assert.rejects(launch({ publicClient: c.publicClient, walletClient: c.walletClient, params: PARAMS }), /wrong chain/)
})

test('launch: params.version 不是 1 —— 任何 RPC 之前就拒绝', async () => {
  for (const version of [0, 2, undefined]) {
    const c = launchClients()
    await assert.rejects(run(c, { params: { ...PARAMS, version } }), /params.version must be 1/)
    assert.deepEqual(c.calls, [])
  }
})

test('launch: 模拟返回的代币地址与推导不符 —— 不签名', async () => {
  const c = launchClients({ simulatedToken: getAddress('0x4444444444444444444444444444444444444444') })
  await assert.rejects(run(c), /refusing to sign/)
  assert.ok(!c.calls.includes('sign'))
})

// ---------------------------------------------------------------- 参数构造器

test('构造器：mode 写在 ...i 之后，输入里的 mode 覆盖不了', () => {
  const NVDA = getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC')
  const base = { name: 'T', symbol: 'T' }
  assert.equal(instantParams({ ...base, mode: Mode.Curve }).mode, Mode.Instant)
  assert.equal(curveParams({ ...instantParams(base) }).mode, Mode.Curve) // 把 instant 的结果整个展开进 curve
  assert.equal(queueParams({ ...curveParams(base) }).mode, Mode.Queue)
  assert.equal(curveParams({ ...base, mode: Mode.Queue }).mode, Mode.Curve)
  assert.equal(stockQuotedParams({ ...base, quote: NVDA, startTickMagnitude: 210_000, mode: Mode.Curve }).mode, Mode.Instant)
  // 其它字段照常可覆盖
  const curve = curveParams({ ...base, buyTaxBps: 100, sellTaxBps: 200, windowDuration: 60 })
  assert.deepEqual([curve.buyTaxBps, curve.sellTaxBps, curve.windowDuration], [100, 200, 60])
  assert.equal(queueParams({ ...base, capBps: 300 }).capBps, 300)
  assert.equal(instantParams(base).version, 1)
})

// ---------------------------------------------------------------- stockMagnitude()

const QUOTE = getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC') // NVDA
const POOL_500 = getAddress('0x5000000000000000000000000000000000000500')
const POOL_3000 = getAddress('0x3000000000000000000000000000000000003000')
const POOL_10000 = getAddress('0x1000000000000000000000000000000000010000')
const WETH_1 = 10n ** 18n
const BLOCK = 4_663_000n

/**
 * pools: { [fee]: { address, depth, liquidity } }
 * twapTick: observe 返回的平均 tick；observeError: 让 observe revert（观测历史不够）
 */
function quoteClient({ pools, spotTick = -10_000, twapTick = spotTick, token0 = WETH, cardinality = 100, observeError = null } = {}) {
  const calls = []
  const byAddress = new Map(Object.values(pools).map((p) => [p.address, p]))
  const client = {
    async getBlockNumber() { calls.push({ fn: 'getBlockNumber' }); return BLOCK },
    async readContract({ address, functionName, args, blockNumber }) {
      calls.push({ fn: functionName, address, args, blockNumber })
      if (functionName === 'getPool') {
        assert.equal(address, V3_FACTORY)
        return pools[args[2]]?.address ?? ZERO
      }
      if (functionName === 'balanceOf') {
        assert.equal(address, WETH)
        return byAddress.get(args[0]).depth
      }
      const pool = byAddress.get(address)
      if (!pool) throw new Error(`unknown pool ${address}`)
      if (functionName === 'liquidity') return pool.liquidity
      if (functionName === 'slot0') return [79228162514264337593543950336n, spotTick, 7, cardinality, cardinality, 0, true]
      if (functionName === 'token0') return token0
      if (functionName === 'observe') {
        if (observeError) throw observeError
        const [secondsAgo, zero] = args[0]
        assert.equal(zero, 0)
        const start = 123_456_789n
        return [[start, start + BigInt(twapTick) * BigInt(secondsAgo)], [0n, 0n]]
      }
      throw new Error(`unexpected read ${functionName}`)
    },
  }
  return { client, calls }
}
const deepActive = { address: POOL_10000, depth: 50n * WETH_1, liquidity: 10n ** 20n }

test('stockMagnitude：正常池子结果不变（现价定价），且所有读数钉在同一个区块', async () => {
  const { client, calls } = quoteClient({ pools: { 10000: deepActive }, spotTick: -10_000, twapTick: -10_050 })
  const { magnitude, info } = await stockMagnitude(client, QUOTE)
  assert.equal(magnitude, START_TICK_MAGNITUDE + 10_000) // token0 = WETH → 取反 → +10000
  assert.equal(info.pool, POOL_10000)
  assert.equal(info.spotTick, -10_000)
  assert.equal(info.twapTick, -10_050)
  assert.equal(info.twapSeconds, DEFAULT_TWAP_SECONDS)
  assert.equal(info.activeLiquidity, 10n ** 20n)
  assert.equal(info.blockNumber, BLOCK)
  const reads = calls.filter((c) => c.fn !== 'getBlockNumber')
  assert.ok(reads.every((c) => c.blockNumber === BLOCK), '每一次读都要带同一个 blockNumber')
  assert.deepEqual(calls.find((c) => c.fn === 'observe').args, [[300, 0]])
})

test('stockMagnitude：WETH 余额够、但现价处活跃流动性为 0 —— 拒绝（远离现价存 1 WETH 的绕过）', async () => {
  const { client } = quoteClient({ pools: { 10000: { address: POOL_10000, depth: 50n * WETH_1, liquidity: 0n } } })
  await assert.rejects(stockMagnitude(client, QUOTE), /active liquidity/)
})

test('stockMagnitude：更深但全在区间外的池子被跳过，选现价上有流动性的那个', async () => {
  const { client } = quoteClient({
    pools: {
      3000: { address: POOL_3000, depth: 100n * WETH_1, liquidity: 0n },
      10000: { address: POOL_10000, depth: 5n * WETH_1, liquidity: 10n ** 18n },
    },
  })
  const { info } = await stockMagnitude(client, QUOTE)
  assert.equal(info.pool, POOL_10000)
  assert.equal(info.wethDepth, 5n * WETH_1)
})

test('stockMagnitude：minActiveLiquidity 可调高', async () => {
  const { client } = quoteClient({ pools: { 10000: { ...deepActive, liquidity: 1000n } } })
  await assert.rejects(stockMagnitude(client, QUOTE, { minActiveLiquidity: 10n ** 15n }), /active liquidity/)
})

test('stockMagnitude：现价偏离 TWAP 超过 200 tick —— 拒绝；恰好 200 放行', async () => {
  const over = quoteClient({ pools: { 10000: deepActive }, spotTick: -10_000, twapTick: -10_201 })
  await assert.rejects(stockMagnitude(over.client, QUOTE), /201 ticks from its 300s TWAP -10201 \(max 200\)/)
  const up = quoteClient({ pools: { 10000: deepActive }, spotTick: -10_000, twapTick: -9_799 })
  await assert.rejects(stockMagnitude(up.client, QUOTE), /freshly pushed/)
  const edge = quoteClient({ pools: { 10000: deepActive }, spotTick: -10_000, twapTick: -10_200 })
  const { info } = await stockMagnitude(edge.client, QUOTE)
  assert.equal(Math.abs(info.spotTick - info.twapTick), DEFAULT_MAX_TICK_DEVIATION)
})

test('stockMagnitude：twapSeconds 与 maxTickDeviation 可配置', async () => {
  const a = quoteClient({ pools: { 10000: deepActive }, spotTick: 5_000, twapTick: 4_940 })
  await assert.rejects(stockMagnitude(a.client, QUOTE, { maxTickDeviation: 50 }), /60 ticks/)
  const b = quoteClient({ pools: { 10000: deepActive }, spotTick: 5_000, twapTick: 4_500 })
  const { info } = await stockMagnitude(b.client, QUOTE, { twapSeconds: 1_800, maxTickDeviation: 1_000 })
  assert.equal(info.twapSeconds, 1_800)
  assert.deepEqual(b.calls.find((c) => c.fn === 'observe').args, [[1_800, 0]])
})

test('stockMagnitude：观测历史不够（observe revert OLD）—— 明确拒绝并说明出路', async () => {
  const cause = new Error('execution reverted: OLD')
  const { client } = quoteClient({ pools: { 10000: deepActive }, cardinality: 1, observeError: cause })
  await assert.rejects(stockMagnitude(client, QUOTE), (e) => {
    assert.match(e.message, /cannot report a 300s TWAP \(observation cardinality 1\)/)
    assert.match(e.message, /increaseObservationCardinalityNext/)
    assert.equal(e.cause, cause)
    return true
  })
})

test('stockMagnitude：twapSeconds: 0 显式关闭 TWAP 校验（不读 observe），其余检查照旧', async () => {
  const { client, calls } = quoteClient({ pools: { 10000: deepActive }, observeError: new Error('must not be called') })
  const { info } = await stockMagnitude(client, QUOTE, { twapSeconds: 0 })
  assert.equal(info.twapTick, null)
  assert.ok(!calls.some((c) => c.fn === 'observe'))
  const thin = quoteClient({ pools: { 10000: { ...deepActive, liquidity: 0n } } })
  await assert.rejects(stockMagnitude(thin.client, QUOTE, { twapSeconds: 0 }), /active liquidity/)
})

test('stockMagnitude：原有的「池子太浅」检查仍在', async () => {
  const { client } = quoteClient({ pools: { 10000: { address: POOL_10000, depth: WETH_1 - 1n, liquidity: 10n ** 18n } } })
  await assert.rejects(stockMagnitude(client, QUOTE), /too thin/)
})

test('stockMagnitude：非法的检查参数直接拒绝', async () => {
  const { client } = quoteClient({ pools: { 10000: deepActive } })
  for (const opts of [{ twapSeconds: -1 }, { twapSeconds: 1.5 }, { twapSeconds: 2 ** 32 }, { maxTickDeviation: -1 }, { maxTickDeviation: 0.5 }, { minActiveLiquidity: 0n }, { minActiveLiquidity: 1 }]) {
    await assert.rejects(stockMagnitude(client, QUOTE, opts), /twapSeconds|maxTickDeviation|minActiveLiquidity/, JSON.stringify(opts, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)))
  }
})

test('arithmeticMeanTick 与 Uniswap OracleLibrary 一致：向负无穷取整', () => {
  assert.equal(arithmeticMeanTick(0n, 600n, 300), 2)
  assert.equal(arithmeticMeanTick(0n, 601n, 300), 2)
  assert.equal(arithmeticMeanTick(0n, -600n, 300), -2)
  assert.equal(arithmeticMeanTick(0n, -601n, 300), -3)
  assert.equal(arithmeticMeanTick(1_000n, 1_000n - 3_000_000n, 300), -10_000)
})
