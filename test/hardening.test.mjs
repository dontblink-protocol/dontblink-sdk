// 安全加固的单元测试：launch() 的入口校验 / 费用上限 / 回执状态，参数构造器的 mode 与 undefined 键，
// stockMagnitude() 的活跃虚拟 WETH 深度选池、TWAP 检查与 observe() 失败归因。
// 这里全部用 mock 的 PublicClient / WalletClient，不联网；走真实 viem client 的测试在 viem-integration.test.mjs。
// 跑之前要先 build（npm test 会自己 build）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ContractFunctionRevertedError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  encodeErrorResult,
  encodeFunctionData,
  getAddress,
  parseAbi,
} from 'viem'
// 命名空间导入：某个导出缺失时只让用到它的那条测试失败，而不是整个文件加载失败
import * as sdk from '../dist/index.js'

const {
  CHAIN_ID,
  DEFAULT_MAX_TICK_DEVIATION,
  DEFAULT_RPC,
  DEFAULT_TWAP_SECONDS,
  LaunchError,
  MIN_ACTIVE_LIQUIDITY,
  MIN_QUOTE_POOL_WETH,
  Mode,
  PORTAL,
  START_TICK_MAGNITUDE,
  V3_FACTORY,
  WETH,
  ZERO,
  activeWethDepth,
  arithmeticMeanTick,
  curveParams,
  instantParams,
  isContractRevert,
  launch,
  portalAbi,
  predictToken,
  queueParams,
  robinhoodChain,
  stockMagnitude,
  stockQuotedParams,
  stripUndefined,
} = sdk

const CREATOR = getAddress('0x1111111111111111111111111111111111111111')
const SALT = `0x${'22'.repeat(32)}`
const LAUNCH_POOL = getAddress('0x3333333333333333333333333333333333333333')
const TX = `0x${'ab'.repeat(32)}`
const FEE = 2_000_000_000_000_000n // 0.002 ETH
const PREDICTED = predictToken(CREATOR, SALT)

// ---------------------------------------------------------------- launch()

function launchClients({
  chainId = CHAIN_ID,
  walletChainId = chainId,
  fee = FEE,
  status = 'success',
  predicted = PREDICTED,
  simulatedToken = predicted,
  publicChain,
  walletChain,
  receiptOverride,
  onWait,
  launchesRecord,
  getTransaction,
} = {}) {
  const calls = []
  const publicClient = {
    chain: publicChain,
    async getChainId() { calls.push('public.getChainId'); return chainId },
    async readContract(req) {
      calls.push(`read:${req.functionName}`)
      if (req.functionName === 'predictToken') return predicted
      if (req.functionName === 'fees') return [fee, 100, 2000, 0]
      if (req.functionName === 'launches') {
        publicClient.lastLaunchesReq = req
        if (launchesRecord) return launchesRecord
        return [CREATOR, ZERO, LAUNCH_POOL, 1n, 0n, 10000, 1, 0, 0n, 0, true]
      }
      throw new Error(`unexpected read ${req.functionName}`)
    },
    async simulateContract(req) {
      calls.push('simulate')
      publicClient.simulated = req
      return { request: { ...req }, result: [simulatedToken, LAUNCH_POOL] }
    },
    async waitForTransactionReceipt(args) {
      calls.push('waitForReceipt')
      if (onWait) return await onWait(args)
      return { transactionHash: args.hash, status, to: PORTAL, from: CREATOR, ...receiptOverride }
    },
    ...(getTransaction ? { getTransaction: async (args) => { calls.push('getTransaction'); return await getTransaction(args) } } : {}),
  }
  const walletClient = {
    chain: walletChain,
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

test('launch: client 没设 chain 时，模拟和签名都显式带上 robinhoodChain（H-02）', async () => {
  assert.equal(robinhoodChain?.id, CHAIN_ID, 'robinhoodChain 必须导出')
  const c = launchClients()
  await run(c)
  assert.equal(c.publicClient.simulated.chain, robinhoodChain)
  assert.equal(c.walletClient.signed.chain, robinhoodChain)
  assert.equal(c.walletClient.signed.account, c.walletClient.account)
})

test('launch: 优先用 walletClient.chain，其次 publicClient.chain（id 都必须是 4663）', async () => {
  const mine = { ...robinhoodChain, name: 'my 4663 config' }
  const a = launchClients({ walletChain: mine, publicChain: robinhoodChain })
  await run(a)
  assert.equal(a.walletClient.signed.chain, mine)
  assert.equal(a.publicClient.simulated.chain, mine)
  const b = launchClients({ publicChain: mine })
  await run(b)
  assert.equal(b.walletClient.signed.chain, mine)
})

test('launch: client.chain 配成别的链 —— 在任何 RPC（含 getChainId）之前拒绝（H-02）', async () => {
  const ethereum = { ...robinhoodChain, id: 1, name: 'Ethereum' }
  for (const [publicChain, walletChain, who] of [
    [undefined, ethereum, 'walletClient.chain is 1'],
    [ethereum, undefined, 'publicClient.chain is 1'],
    [ethereum, robinhoodChain, 'publicClient.chain is 1'],
  ]) {
    // transport 本身指着 4663（getChainId 会返回 4663）—— 只看 getChainId 会放行
    const c = launchClients({ publicChain, walletChain })
    await assert.rejects(run(c), (e) => /wrong chain/.test(e.message) && e.message.includes(who))
    assert.deepEqual(c.calls, [])
  }
})

test('launch: 回执 status 不是 success 必须抛 LaunchError，带上 txHash / salt / predictedToken', async () => {
  const c = launchClients({ status: 'reverted' })
  await assert.rejects(run(c), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /reverted/)
    assert.ok(e.message.includes(TX))
    assert.ok(e.message.includes(SALT))
    assert.equal(e.txHash, TX)
    assert.equal(e.replacementHash, undefined)
    assert.equal(e.salt, SALT)
    assert.equal(e.predictedToken, PREDICTED)
    assert.equal(e.phase, 'confirm')
    return true
  })
  assert.ok(c.calls.includes('sign'))
})

test('launch: 回执基本一致性校验（to 非 PORTAL、to 为 null、from 非 creator、无 onReplaced 时哈希变化）一律拒绝', async () => {
  const other = getAddress('0x9999999999999999999999999999999999999999')
  const altTx = `0x${'cd'.repeat(32)}`
  for (const [label, receiptOverride, pattern] of [
    ['to 为其他合约', { to: other }, /target\/sender mismatch/],
    ['to 为 null', { to: null }, /target\/sender mismatch/],
    ['from 为他人', { from: other }, /target\/sender mismatch/],
    ['无替换事件却返回不同哈希', { transactionHash: altTx }, /does not match broadcast/],
  ]) {
    const c = launchClients({ receiptOverride })
    await assert.rejects(run(c), (e) => {
      assert.ok(e instanceof LaunchError, label)
      assert.match(e.message, pattern, label)
      assert.equal(e.txHash, TX, label)
      assert.equal(e.salt, SALT, label)
      assert.equal(e.predictedToken, PREDICTED, label)
      assert.equal(e.phase, 'confirm', label)
      return true
    })
  }
})

test('launch: 替换校验 —— cancelled / replaced 改目标或 calldata / value 变更均拒绝；repriced 同一发币返回新哈希', async () => {
  const newTx = `0x${'cd'.repeat(32)}`
  const expectedInput = encodeFunctionData({ abi: portalAbi, functionName: 'launch', args: [PARAMS, SALT] })
  const otherInput = encodeFunctionData({
    abi: portalAbi,
    functionName: 'launch',
    args: [instantParams({ name: 'Other', symbol: 'OTH' }), SALT],
  })

  // repriced 且 calldata/to/from/value 全匹配 → 成功并返回新哈希
  const ok = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR }
      onReplaced({
        reason: 'repriced',
        transaction: { hash: newTx, to: PORTAL, from: CREATOR, input: expectedInput, value: FEE },
        transactionReceipt: receipt,
      })
      return receipt
    },
  })
  const r = await run(ok)
  assert.equal(r.txHash, newTx)
  assert.equal(r.token, PREDICTED)

  // cancelled → 拒绝
  const cancelled = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: CREATOR, from: CREATOR }
      onReplaced({
        reason: 'cancelled',
        transaction: { hash: newTx, to: CREATOR, from: CREATOR, input: '0x', value: 0n },
        transactionReceipt: receipt,
      })
      return receipt
    },
  })
  await assert.rejects(run(cancelled), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /cancelled/)
    assert.equal(e.txHash, TX)
    assert.equal(e.replacementHash, newTx)
    assert.equal(e.salt, SALT)
    assert.equal(e.predictedToken, PREDICTED)
    return true
  })

  // replaced 到同 PORTAL 但不同 calldata 或不同 value → 拒绝
  for (const badTx of [
    { hash: newTx, to: PORTAL, from: CREATOR, input: otherInput, value: FEE },
    { hash: newTx, to: PORTAL, from: CREATOR, input: expectedInput, value: 0n },
  ]) {
    const c = launchClients({
      onWait: ({ onReplaced }) => {
        const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR }
        onReplaced({ reason: 'replaced', transaction: badTx, transactionReceipt: receipt })
        return receipt
      },
    })
    await assert.rejects(run(c), (e) => {
      assert.ok(e instanceof LaunchError)
      assert.match(e.message, /replaced by a different transaction/)
      assert.equal(e.txHash, TX)
      assert.equal(e.replacementHash, newTx)
      return true
    })
  }

  // 替换交易省略了 input/value 但无冲突字段且带 blockNumber 时，兜底查 PORTAL.launches(token)
  const fallbackOk = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 100n }
      onReplaced({ reason: 'repriced', transaction: { hash: newTx, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
      return receipt
    },
  })
  assert.equal((await run(fallbackOk)).txHash, newTx)
  assert.ok(fallbackOk.calls.includes('read:launches'))

  const fallbackMissing = launchClients({
    launchesRecord: [ZERO, ZERO, ZERO, 0n, 0n, 0, 0, 0, 0n, 0, false],
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 100n }
      onReplaced({ reason: 'replaced', transaction: { hash: newTx, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
      return receipt
    },
  })
  await assert.rejects(run(fallbackMissing), (e) => e instanceof LaunchError && /different transaction/.test(e.message))
})

test('launch R4 ①：替代交易缺 input 时优先 getTransaction 补查；兜底查 PORTAL.launches(token) 带 blockNumber 且全字段核对冲突即拒绝', async () => {
  const newTx = `0x${'cd'.repeat(32)}`
  const otherPool = getAddress('0x8888888888888888888888888888888888888888')
  const otherQuote = getAddress('0x7777777777777777777777777777777777777777')
  const expectedInput = encodeFunctionData({ abi: portalAbi, functionName: 'launch', args: [PARAMS, SALT] })
  const otherInput = encodeFunctionData({
    abi: portalAbi,
    functionName: 'launch',
    args: [instantParams({ name: 'Hijacked', symbol: 'HIJ' }), SALT],
  })

  // 1) getTransaction 补查拿到完整匹配字段 → 直接通过，无需再查 launches
  const viaGetTxOk = launchClients({
    getTransaction: async () => ({ hash: newTx, to: PORTAL, from: CREATOR, input: expectedInput, value: FEE }),
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 123n }
      onReplaced({ reason: 'repriced', transaction: { hash: newTx, to: PORTAL }, transactionReceipt: receipt })
      return receipt
    },
  })
  assert.equal((await run(viaGetTxOk)).txHash, newTx)
  assert.ok(viaGetTxOk.calls.includes('getTransaction'))
  assert.ok(!viaGetTxOk.calls.includes('read:launches'))

  // 2) getTransaction 补查发现 input 冲突 → 直接抛 LaunchError，绝不进入 launches 兜底
  const viaGetTxBad = launchClients({
    getTransaction: async () => ({ hash: newTx, to: PORTAL, from: CREATOR, input: otherInput, value: FEE }),
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 123n }
      onReplaced({ reason: 'replaced', transaction: { hash: newTx, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
      return receipt
    },
  })
  await assert.rejects(run(viaGetTxBad), (e) => e instanceof LaunchError && e.txHash === TX && e.replacementHash === newTx)
  assert.ok(!viaGetTxBad.calls.includes('read:launches'))

  // 3) 缺 input 且无 getTransaction → 查 PORTAL.launches(token) 必须传 blockNumber，且允许原生 ETH 发币链上 quote 为 WETH
  const wethQuoteOk = launchClients({
    launchesRecord: [CREATOR, WETH, LAUNCH_POOL, 1n, 0n, 10000, 1, Mode.Instant, 0n, 0, true],
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 456n }
      onReplaced({ reason: 'repriced', transaction: { hash: newTx, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
      return receipt
    },
  })
  assert.equal((await run(wethQuoteOk)).txHash, newTx)
  assert.equal(wethQuoteOk.publicClient.lastLaunchesReq.blockNumber, 456n)

  // 4) PORTAL.launches(token) 任一核心字段冲突（pool / quote / poolFee / version / mode）→ 必须抛 LaunchError
  for (const [label, launchesRecord] of [
    ['pool 冲突', [CREATOR, ZERO, otherPool, 1n, 0n, 10000, 1, Mode.Instant, 0n, 0, true]],
    ['quote 冲突（非 ETH/WETH）', [CREATOR, otherQuote, LAUNCH_POOL, 1n, 0n, 10000, 1, Mode.Instant, 0n, 0, true]],
    ['poolFee 冲突', [CREATOR, ZERO, LAUNCH_POOL, 1n, 0n, 3000, 1, Mode.Instant, 0n, 0, true]],
    ['version 冲突', [CREATOR, ZERO, LAUNCH_POOL, 1n, 0n, 10000, 2, Mode.Instant, 0n, 0, true]],
    ['mode 冲突', [CREATOR, ZERO, LAUNCH_POOL, 1n, 0n, 10000, 1, Mode.Curve, 0n, 0, true]],
  ]) {
    const c = launchClients({
      launchesRecord,
      onWait: ({ onReplaced }) => {
        const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 789n }
        onReplaced({ reason: 'replaced', transaction: { hash: newTx, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
        return receipt
      },
    })
    await assert.rejects(
      run(c),
      (e) => {
        assert.ok(e instanceof LaunchError, label)
        assert.equal(e.txHash, TX, label)
        assert.equal(e.replacementHash, newTx, label)
        assert.equal(e.salt, SALT, label)
        assert.equal(e.predictedToken, PREDICTED, label)
        assert.equal(e.phase, 'confirm', label)
        return true
      },
      label,
    )
    assert.equal(c.publicClient.lastLaunchesReq.blockNumber, 789n, label)
  }

  // 5) 非 ETH 计价（如 NVDA）：链上 quote 必须精确等于 params.quote，ZERO 或 WETH 均拒绝
  const stockParams = stockQuotedParams({ name: 'Stock', symbol: 'STK', quote: NVDA, startTickMagnitude: 174_000 })
  for (const badQuote of [ZERO, WETH, otherQuote]) {
    const c = launchClients({
      launchesRecord: [CREATOR, badQuote, LAUNCH_POOL, 1n, 0n, 10000, 1, Mode.Instant, 0n, 0, true],
      onWait: ({ onReplaced }) => {
        const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 900n }
        onReplaced({ reason: 'replaced', transaction: { hash: newTx, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
        return receipt
      },
    })
    await assert.rejects(run(c, { params: stockParams }), LaunchError)
  }
})

test('launch R4 ②：onReplaced 报告替换号 B 但回执哈希为 C → 抛 LaunchError 并列出 A/B/C', async () => {
  const hashB = `0x${'bb'.repeat(32)}`
  const hashC = `0x${'cc'.repeat(32)}`
  const expectedInput = encodeFunctionData({ abi: portalAbi, functionName: 'launch', args: [PARAMS, SALT] })
  const c = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: hashC, status: 'success', to: PORTAL, from: CREATOR }
      onReplaced({
        reason: 'repriced',
        transaction: { hash: hashB, to: PORTAL, from: CREATOR, input: expectedInput, value: FEE },
        transactionReceipt: receipt,
      })
      return receipt
    },
  })
  await assert.rejects(run(c), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /replacement hash mismatch/)
    assert.ok(e.message.includes(TX), '包含原号 A')
    assert.ok(e.message.includes(hashB), '包含替代号 B')
    assert.ok(e.message.includes(hashC), '包含冲突回执号 C')
    assert.equal(e.txHash, TX)
    assert.equal(e.replacementHash, hashB)
    assert.equal(e.salt, SALT)
    assert.equal(e.predictedToken, PREDICTED)
    assert.equal(e.phase, 'confirm')
    return true
  })
})

test('launch R4 ③：receipt.from 缺失且无其他可核 from → 抛 LaunchError；有 getTransaction 核实为 creator 则放行', async () => {
  // 非替换路径：receipt.from 缺失且无 getTransaction → 拒绝
  const missingNoLookup = launchClients({ receiptOverride: { from: undefined } })
  await assert.rejects(run(missingNoLookup), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /target\/sender mismatch or unverifiable/)
    assert.equal(e.txHash, TX)
    assert.equal(e.salt, SALT)
    return true
  })

  // 非替换路径：receipt.from 缺失但 getTransaction 返回 creator → 通过
  const missingVerified = launchClients({
    receiptOverride: { from: undefined },
    getTransaction: async () => ({ hash: TX, to: PORTAL, from: CREATOR }),
  })
  assert.equal((await run(missingVerified)).txHash, TX)
  assert.ok(missingVerified.calls.includes('getTransaction'))

  // 非替换路径：receipt.from 缺失且 getTransaction 返回他人 → 拒绝
  const other = getAddress('0x9999999999999999999999999999999999999999')
  const missingWrongSender = launchClients({
    receiptOverride: { from: undefined },
    getTransaction: async () => ({ hash: TX, to: PORTAL, from: other }),
  })
  await assert.rejects(run(missingWrongSender), LaunchError)

  // 替换路径：receipt.from 和 replaced.transaction.from 同时缺失且无 getTransaction → 拒绝
  const newTx = `0x${'cd'.repeat(32)}`
  const expectedInput = encodeFunctionData({ abi: portalAbi, functionName: 'launch', args: [PARAMS, SALT] })
  const replacedMissingFrom = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: undefined }
      onReplaced({
        reason: 'repriced',
        transaction: { hash: newTx, to: PORTAL, from: undefined, input: expectedInput, value: FEE },
        transactionReceipt: receipt,
      })
      return receipt
    },
  })
  await assert.rejects(run(replacedMissingFrom), LaunchError)
})

test('launch R4 ④：async onProgress 抛错（rejected Promise）不触发 unhandledRejection 且正常拿到最终回执', async () => {
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    const newTx = `0x${'dd'.repeat(32)}`
    const expectedInput = encodeFunctionData({ abi: portalAbi, functionName: 'launch', args: [PARAMS, SALT] })
    const seen = []
    const c = launchClients({
      onWait: ({ onReplaced }) => {
        const receipt = { transactionHash: newTx, status: 'success', to: PORTAL, from: CREATOR }
        onReplaced({
          reason: 'repriced',
          transaction: { hash: newTx, to: PORTAL, from: CREATOR, input: expectedInput, value: FEE },
          transactionReceipt: receipt,
        })
        return receipt
      },
    })
    const r = await run(c, {
      options: {
        async onProgress(msg) {
          seen.push(msg)
          await Promise.resolve()
          throw new Error(`async boom on: ${msg}`)
        },
      },
    })
    // 给微任务与事件循环一拍，确保任何未吸收的 rejection 都会暴露出来
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(r.txHash, newTx)
    assert.equal(r.token, PREDICTED)
    assert.ok(seen.includes('Waiting for confirmation'))
    assert.ok(seen.some((m) => m.startsWith('Transaction repriced')))
    assert.deepEqual(unhandled, [], '绝不能触发 unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('launch R5 ①：补查 getTransaction 返回错 hash C 或缺 hash → 立即抛 LaunchError 拒绝采用（不退回 launches）', async () => {
  const hashB = `0x${'bb'.repeat(32)}`
  const hashC = `0x${'cc'.repeat(32)}`
  const expectedInput = encodeFunctionData({ abi: portalAbi, functionName: 'launch', args: [PARAMS, SALT] })

  // 替换路径：getTransaction 返回错 hash C 或缺 hash，即使其余字段全对也必须立即拒绝
  for (const [label, badHash] of [
    ['返回错 hash C', hashC],
    ['缺少 hash', undefined],
  ]) {
    const c = launchClients({
      getTransaction: async () => ({ hash: badHash, to: PORTAL, from: CREATOR, input: expectedInput, value: FEE }),
      onWait: ({ onReplaced }) => {
        const receipt = { transactionHash: hashB, status: 'success', to: PORTAL, from: CREATOR, blockNumber: 321n }
        onReplaced({ reason: 'repriced', transaction: { hash: hashB, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
        return receipt
      },
    })
    await assert.rejects(
      run(c),
      (e) => {
        assert.ok(e instanceof LaunchError, label)
        assert.match(e.message, /mismatched transaction hash/, label)
        assert.equal(e.txHash, TX, label)
        assert.equal(e.replacementHash, hashB, label)
        assert.equal(e.receiptHash, hashB, label)
        assert.equal(e.salt, SALT, label)
        assert.equal(e.predictedToken, PREDICTED, label)
        assert.equal(e.phase, 'confirm', label)
        return true
      },
      label,
    )
    assert.ok(!c.calls.includes('read:launches'), `${label} 不得退回 launches`)
  }

  // 非替换路径：receipt.from 缺失、补查 getTransaction 返回错 hash C → 拒绝
  const cNonReplaced = launchClients({
    receiptOverride: { from: undefined },
    getTransaction: async () => ({ hash: hashC, to: PORTAL, from: CREATOR }),
  })
  await assert.rejects(run(cNonReplaced), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /mismatched transaction hash/)
    assert.equal(e.txHash, TX)
    assert.equal(e.receiptHash, TX)
    return true
  })
})

test('launch R5 ②：PORTAL.launches(token) 兜底严禁缺 receipt.blockNumber 时回退 latest', async () => {
  const hashB = `0x${'bb'.repeat(32)}`
  for (const missingBlock of [undefined, null]) {
    const c = launchClients({
      onWait: ({ onReplaced }) => {
        const receipt = { transactionHash: hashB, status: 'success', to: PORTAL, from: CREATOR, blockNumber: missingBlock }
        onReplaced({ reason: 'repriced', transaction: { hash: hashB, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
        return receipt
      },
    })
    await assert.rejects(run(c), (e) => {
      assert.ok(e instanceof LaunchError)
      assert.match(e.message, /receipt\.blockNumber/)
      assert.match(e.message, /latest/)
      assert.equal(e.txHash, TX)
      assert.equal(e.replacementHash, hashB)
      assert.equal(e.receiptHash, hashB)
      assert.equal(e.salt, SALT)
      assert.equal(e.predictedToken, PREDICTED)
      assert.equal(e.phase, 'confirm')
      return true
    })
    assert.ok(!c.calls.includes('read:launches'), '缺 blockNumber 时不得以 latest 调 launches')
  }
})

test('launch R5 ③：先核替代号 B 与回执号 C 一致再判 status；冲突与回滚均完整保留原号、替代号与回执号', async () => {
  const hashB = `0x${'bb'.repeat(32)}`
  const hashC = `0x${'cc'.repeat(32)}`

  // 1) onReplaced 报 B、回执号为 C 且 status 为 reverted → 优先报 replacement hash mismatch，完整保留 A/B/C
  const conflictReverted = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: hashC, status: 'reverted', to: PORTAL, from: CREATOR, blockNumber: 555n }
      onReplaced({ reason: 'repriced', transaction: { hash: hashB, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
      return receipt
    },
  })
  await assert.rejects(run(conflictReverted), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /replacement hash mismatch/)
    assert.ok(e.message.includes(TX) && e.message.includes(hashB) && e.message.includes(hashC))
    assert.equal(e.txHash, TX)
    assert.equal(e.replacementHash, hashB)
    assert.equal(e.receiptHash, hashC)
    assert.equal(e.salt, SALT)
    assert.equal(e.predictedToken, PREDICTED)
    assert.equal(e.phase, 'confirm')
    return true
  })

  // 2) onReplaced 报 B、回执号同为 B 但 status 为 reverted → 报 reverted，同时保留原号 A、替代号 B 与回执号 B
  const replacedReverted = launchClients({
    onWait: ({ onReplaced }) => {
      const receipt = { transactionHash: hashB, status: 'reverted', to: PORTAL, from: CREATOR, blockNumber: 556n }
      onReplaced({ reason: 'repriced', transaction: { hash: hashB, to: PORTAL, from: CREATOR }, transactionReceipt: receipt })
      return receipt
    },
  })
  await assert.rejects(run(replacedReverted), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.match(e.message, /reverted/)
    assert.ok(e.message.includes(TX) && e.message.includes(hashB))
    assert.equal(e.txHash, TX)
    assert.equal(e.replacementHash, hashB)
    assert.equal(e.receiptHash, hashB)
    assert.equal(e.salt, SALT)
    assert.equal(e.predictedToken, PREDICTED)
    assert.equal(e.phase, 'confirm')
    return true
  })
})

test('launch: 广播后 onProgress 抛错不中断等回执；waitForTransactionReceipt 失败抛 LaunchError 保留 txHash/salt', async () => {
  const c1 = launchClients()
  const r = await run(c1, {
    options: {
      onProgress(msg) {
        if (msg === 'Waiting for confirmation') throw new Error('logger crashed')
      },
    },
  })
  assert.equal(r.txHash, TX)
  assert.equal(r.token, PREDICTED)
  assert.ok(c1.calls.includes('waitForReceipt'))

  const netErr = new Error('timed out waiting for receipt')
  const c2 = launchClients({ onWait: async () => { throw netErr } })
  await assert.rejects(run(c2), (e) => {
    assert.ok(e instanceof LaunchError)
    assert.equal(e.txHash, TX)
    assert.equal(e.salt, SALT)
    assert.equal(e.predictedToken, PREDICTED)
    assert.equal(e.phase, 'confirm')
    assert.equal(e.cause, netErr)
    assert.ok(e.message.includes(TX) && e.message.includes(SALT))
    return true
  })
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

test('launch: maxLaunchFee 仍是可选的 —— 不传就不设上限（所有者决定，保持不变）', async () => {
  const c = launchClients({ fee: 5n * 10n ** 18n })
  const r = await run(c, { options: { maxLaunchFee: undefined } })
  assert.equal(r.token, PREDICTED)
  assert.equal(c.walletClient.signed.value, 5n * 10n ** 18n)
})

test('launch: maxLaunchFee 必须是非负 bigint（防 0.01 这种 ETH 单位的数字），任何 RPC 之前就拒绝', async () => {
  for (const bad of [0.01, 1e16, '10000000000000000', -1n]) {
    const c = launchClients()
    await assert.rejects(run(c, { options: { maxLaunchFee: bad } }), /maxLaunchFee must be a non-negative bigint/)
    assert.deepEqual(c.calls, [])
  }
})

test('launch: options.salt 必须是 32 字节 hex —— 空串、短的、长的、非 hex 一律在任何 RPC 之前拒绝（S-01）', async () => {
  for (const bad of ['', '0x', '0x1234', `0x${'2'.repeat(63)}`, `0x${'2'.repeat(65)}`, `0x${'zz'.repeat(32)}`, '22'.repeat(32), `0X${'22'.repeat(32)}`, null, 123n, 0]) {
    const c = launchClients()
    await assert.rejects(
      launch({ publicClient: c.publicClient, walletClient: c.walletClient, params: PARAMS, options: { salt: bad } }),
      /options\.salt must be a 32-byte hex string/,
      String(bad),
    )
    assert.deepEqual(c.calls, [], String(bad))
  }
  // 大小写混合的合法 hex 照常接受，整条路径走完
  const mixed = `0x${'aB'.repeat(32)}`
  const c = launchClients({ predicted: predictToken(CREATOR, mixed) })
  const r = await run(c, { options: { salt: mixed } })
  assert.equal(r.salt, mixed)
  assert.equal(r.token, predictToken(CREATOR, mixed))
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

test('robinhoodChain：id 4663、ETH 18 位、默认 RPC', () => {
  assert.equal(robinhoodChain.id, CHAIN_ID)
  assert.equal(robinhoodChain.id, 4663)
  assert.equal(robinhoodChain.name, 'Robinhood Chain')
  assert.deepEqual(robinhoodChain.nativeCurrency, { name: 'Ether', symbol: 'ETH', decimals: 18 })
  assert.deepEqual(robinhoodChain.rpcUrls.default.http, [DEFAULT_RPC])
})

// ---------------------------------------------------------------- 参数构造器

const NVDA = getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC')

test('构造器：mode 写在 ...i 之后，输入里的 mode 覆盖不了', () => {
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

test('构造器：值为 undefined 的键等于没传，不会盖掉默认值（M-01）', () => {
  const base = { name: 'T', symbol: 'T' }
  const holes = {
    bio: undefined, referrer: undefined, version: undefined, imageURI: undefined, xUrl: undefined, webUrl: undefined,
    tgUrl: undefined, poolFee: undefined, startTickMagnitude: undefined, windowDuration: undefined, hardCap: undefined,
    capBps: undefined, allocMode: undefined, burnBps: undefined, requireTicket: undefined, buyTaxBps: undefined,
    sellTaxBps: undefined, quote: undefined, mode: undefined,
  }
  for (const build of [instantParams, curveParams, queueParams]) {
    const clean = build(base)
    const withHoles = build({ ...base, ...holes })
    assert.deepEqual(withHoles, clean, build.name)
    assert.equal(withHoles.referrer, ZERO)
    assert.equal(withHoles.bio, '')
    assert.equal(withHoles.version, 1)
    assert.ok(Object.values(withHoles).every((v) => v !== undefined), build.name)
  }
  const s = { ...base, quote: NVDA, startTickMagnitude: 174_000 }
  assert.deepEqual(stockQuotedParams({ ...s, bio: undefined, referrer: undefined, version: undefined, poolFee: undefined }), stockQuotedParams(s))
  // 真给了值的照常生效
  const ref = getAddress('0x5555555555555555555555555555555555555555')
  assert.equal(instantParams({ ...base, referrer: ref, bio: undefined }).referrer, ref)
})

test('stripUndefined：只去掉值为 undefined 的键，null / 0 / "" / false 原样保留，不改原对象', () => {
  const input = { a: undefined, b: null, c: 0, d: '', e: false, f: 1n }
  const out = stripUndefined(input)
  assert.deepEqual(out, { b: null, c: 0, d: '', e: false, f: 1n })
  assert.ok(!('a' in out))
  assert.ok('a' in input, '原对象不变')
})

test('stockQuotedParams：startTickMagnitude 必须是正整数、< 887272、且是发行池 tickSpacing 的整数倍（S-01）', () => {
  const base = { name: 'T', symbol: 'T', quote: NVDA }
  for (const bad of [0, undefined, NaN]) {
    assert.throws(() => stockQuotedParams({ ...base, startTickMagnitude: bad }), /needs startTickMagnitude computed/, String(bad))
  }
  for (const bad of [-200, 174_000.5, 174_100, 887_200 + 200, 887_272, 1e9, '174000', Infinity]) {
    assert.throws(() => stockQuotedParams({ ...base, startTickMagnitude: bad }), /must be a positive integer below 887272/, String(bad))
  }
  assert.equal(stockQuotedParams({ ...base, startTickMagnitude: 174_000 }).startTickMagnitude, 174_000)
  assert.equal(stockQuotedParams({ ...base, startTickMagnitude: 887_200 }).startTickMagnitude, 887_200) // 最大的 200 倍数
  // spacing 跟着 poolFee 走：3000 档 spacing 60
  assert.throws(() => stockQuotedParams({ ...base, poolFee: 3000, startTickMagnitude: 174_010 }), /tickSpacing 60/)
  assert.equal(stockQuotedParams({ ...base, poolFee: 3000, startTickMagnitude: 174_060 }).poolFee, 3000)
  assert.throws(() => stockQuotedParams({ ...base, poolFee: 1234, startTickMagnitude: 174_000 }), /unknown fee tier 1234/)
  // 原有的 quote 检查仍在
  assert.throws(() => stockQuotedParams({ name: 'T', symbol: 'T', quote: ZERO, startTickMagnitude: 174_000 }), /real quote asset/)
})

// ---------------------------------------------------------------- activeWethDepth()

const Q96 = 2n ** 96n
/** 独立复算（用除法，不用移位），和 SDK 的实现互相印证。 */
const independentDepth = (L, s, wethIsToken0) => (wethIsToken0 ? (L * Q96) / s : (L * s) / Q96)
/** 近似的 sqrtPriceX96(tick)，只用来造测试数据。 */
const sqrtX96AtTick = (tick) => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 48)) * 2n ** 48n

test('activeWethDepth：与独立复算一致；主网 NVDA 三档实测读数（区块 141759021）', () => {
  // 主网只读实测：L、sqrtPriceX96 来自 slot0()/liquidity()，WETH 是 token0
  const samples = [
    { fee: 500, L: 23708458831359063033626n, s: 263777618932904377412227176999n, want: 7121065224762127021900n },
    { fee: 3000, L: 30927993886779701775086n, s: 263588859198750562686377927669n, want: 9296174858643536887284n },
    { fee: 10000, L: 199317044789294449n, s: 261768167413771100729795177151n, want: 60326369598133053n },
  ]
  for (const { fee, L, s, want } of samples) {
    const got = activeWethDepth({ liquidity: L, sqrtPriceX96: s, wethIsToken0: true })
    assert.equal(got, want, `fee ${fee}`)
    assert.equal(got, independentDepth(L, s, true), `fee ${fee}`)
  }
  // 两个方向都对独立复算
  for (const tick of [-200_000, -24_056, -1, 0, 1, 24_056, 200_000]) {
    const s = sqrtX96AtTick(tick)
    for (const L of [1n, 10n ** 18n, 123456789012345678901234n]) {
      assert.equal(activeWethDepth({ liquidity: L, sqrtPriceX96: s, wethIsToken0: true }), independentDepth(L, s, true))
      assert.equal(activeWethDepth({ liquidity: L, sqrtPriceX96: s, wethIsToken0: false }), independentDepth(L, s, false))
    }
  }
})

test('activeWethDepth：虚拟储备的不变量 —— x·y ≈ L²、y/x ≈ P', () => {
  const L = 10n ** 22n
  for (const tick of [-50_000, -24_056, 0, 24_056, 50_000]) {
    const s = sqrtX96AtTick(tick)
    const x = activeWethDepth({ liquidity: L, sqrtPriceX96: s, wethIsToken0: true }) // token0 的虚拟储备
    const y = activeWethDepth({ liquidity: L, sqrtPriceX96: s, wethIsToken0: false }) // token1 的虚拟储备
    const relErr = (a, b) => Number(a > b ? a - b : b - a) / Number(b)
    assert.ok(relErr(x * y, L * L) < 1e-12, `tick ${tick}: x·y vs L²`)
    assert.ok(Math.abs(Number(y) / Number(x) / 1.0001 ** tick - 1) < 1e-9, `tick ${tick}: y/x vs 1.0001^tick`)
  }
  // 价格为 1（sqrtPriceX96 = 2^96）时两边都等于 L
  assert.equal(activeWethDepth({ liquidity: 777n, sqrtPriceX96: Q96, wethIsToken0: true }), 777n)
  assert.equal(activeWethDepth({ liquidity: 777n, sqrtPriceX96: Q96, wethIsToken0: false }), 777n)
})

test('activeWethDepth：sqrtPriceX96 <= 0（未初始化）或非法输入直接抛错，不会除零', () => {
  assert.throws(() => activeWethDepth({ liquidity: 1n, sqrtPriceX96: 0n, wethIsToken0: true }), RangeError)
  assert.throws(() => activeWethDepth({ liquidity: 1n, sqrtPriceX96: -1n, wethIsToken0: false }), RangeError)
  assert.throws(() => activeWethDepth({ liquidity: -1n, sqrtPriceX96: Q96, wethIsToken0: true }), RangeError)
  assert.throws(() => activeWethDepth({ liquidity: 1, sqrtPriceX96: Q96, wethIsToken0: true }), RangeError)
  assert.equal(activeWethDepth({ liquidity: 0n, sqrtPriceX96: Q96, wethIsToken0: true }), 0n)
})

// ---------------------------------------------------------------- stockMagnitude()

const QUOTE = NVDA
const POOL_500 = getAddress('0x5000000000000000000000000000000000000500')
const POOL_3000 = getAddress('0x3000000000000000000000000000000000003000')
const POOL_10000 = getAddress('0x1000000000000000000000000000000000010000')
const WETH_1 = 10n ** 18n
const BLOCK = 4_663_000n

/**
 * pools: { [fee]: { address, depth（WETH 余额）, liquidity, spotTick?, sqrtPriceX96?, token0?, cardinality?, twapTick? } }
 * observeError: 让 observe 抛这个错。chainId / chain：模拟 client 所在的链。
 */
function quoteClient({ pools, observeError = null, chainId = CHAIN_ID, chain } = {}) {
  const calls = []
  const byAddress = new Map(
    Object.entries(pools).map(([fee, p]) => {
      const spotTick = p.spotTick ?? -10_000
      return [p.address, { fee: Number(fee), token0: WETH, cardinality: 100, twapTick: spotTick, sqrtPriceX96: sqrtX96AtTick(spotTick), ...p, spotTick }]
    }),
  )
  const client = {
    chain,
    async getChainId() { calls.push({ fn: 'getChainId' }); return chainId },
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
      if (functionName === 'slot0') return [pool.sqrtPriceX96, pool.spotTick, 7, pool.cardinality, pool.cardinality, 0, true]
      if (functionName === 'token0') return pool.token0
      if (functionName === 'observe') {
        if (observeError) throw observeError
        const [secondsAgo, zero] = args[0]
        assert.equal(zero, 0)
        const start = 123_456_789n
        return [[start, start + BigInt(pool.twapTick) * BigInt(secondsAgo)], [0n, 0n]]
      }
      throw new Error(`unexpected read ${functionName}`)
    },
  }
  return { client, calls }
}
/** 现价 tick -10000、L = 1e20、WETH 是 token0 —— 活跃虚拟 WETH 深度约 165 WETH，余额 50 WETH。 */
const deepActive = { address: POOL_10000, depth: 50n * WETH_1, liquidity: 10n ** 20n }
const depthOf = (p) => independentDepth(p.liquidity, p.sqrtPriceX96 ?? sqrtX96AtTick(p.spotTick ?? -10_000), (p.token0 ?? WETH) === WETH)

test('stockMagnitude：正常池子结果不变（现价定价），先核链，所有读数钉在同一个区块', async () => {
  const { client, calls } = quoteClient({ pools: { 10000: { ...deepActive, twapTick: -10_050 } } })
  const { magnitude, info } = await stockMagnitude(client, QUOTE)
  assert.equal(magnitude, START_TICK_MAGNITUDE + 10_000) // token0 = WETH → 取反 → +10000
  assert.equal(info.pool, POOL_10000)
  assert.equal(info.fee, 10_000)
  assert.equal(info.spotTick, -10_000)
  assert.equal(info.twapTick, -10_050)
  assert.equal(info.twapSeconds, DEFAULT_TWAP_SECONDS)
  assert.equal(info.activeLiquidity, 10n ** 20n)
  assert.equal(info.wethDepth, 50n * WETH_1)
  assert.equal(info.sqrtPriceX96, sqrtX96AtTick(-10_000))
  assert.equal(info.activeWethDepth, depthOf(deepActive))
  assert.equal(info.activeWethDepth, activeWethDepth({ liquidity: info.activeLiquidity, sqrtPriceX96: info.sqrtPriceX96, wethIsToken0: true }))
  assert.ok(info.activeWethDepth > 160n * WETH_1 && info.activeWethDepth < 170n * WETH_1, String(info.activeWethDepth))
  assert.equal(info.blockNumber, BLOCK)
  assert.deepEqual(calls.slice(0, 2).map((c) => c.fn), ['getChainId', 'getBlockNumber'])
  const reads = calls.filter((c) => c.fn !== 'getBlockNumber' && c.fn !== 'getChainId')
  assert.ok(reads.every((c) => c.blockNumber === BLOCK), '每一次读都要带同一个 blockNumber')
  assert.deepEqual(calls.find((c) => c.fn === 'observe').args, [[300, 0]])
})

test('H-01 复现：远离现价停 100 WETH + 现价上只铺 liquidity = 1 —— 旧的双门禁能过，现在拒绝', async () => {
  const attacker = { address: POOL_3000, depth: 100n * WETH_1, liquidity: 1n }
  // 旧门禁：liquidity >= MIN_ACTIVE_LIQUIDITY 且 WETH 余额 >= 1 WETH —— 两条都成立
  assert.ok(attacker.liquidity >= MIN_ACTIVE_LIQUIDITY && attacker.depth >= MIN_QUOTE_POOL_WETH)
  assert.ok(depthOf(attacker) < 10n, '现价处的活跃虚拟 WETH 深度只有几 wei')
  const { client, calls } = quoteClient({ pools: { 3000: attacker } })
  await assert.rejects(stockMagnitude(client, QUOTE), (e) => {
    assert.match(e.message, /too thin/)
    assert.match(e.message, /active WETH depth at the current price \d+ wei < 1000000000000000000 wei/)
    assert.match(e.message, /outside the current price range does not count/)
    return true
  })
  assert.ok(!calls.some((c) => c.fn === 'observe'), '不合格就不去读 TWAP')
})

test('H-01 复现：跨档劫持 —— 攻击池 WETH 余额大得多、现价被推到别处，选池仍选现价上真有深度的主池', async () => {
  const attacker = { address: POOL_500, depth: 1_000n * WETH_1, liquidity: 10n ** 9n, spotTick: 50_000 }
  const main = { ...deepActive, spotTick: -10_000 }
  const { client } = quoteClient({ pools: { 500: attacker, 10000: main } })
  const { magnitude, info } = await stockMagnitude(client, QUOTE)
  assert.equal(info.pool, POOL_10000)
  assert.equal(magnitude, START_TICK_MAGNITUDE + 10_000)
  // 旧逻辑（按余额在 liquidity >= 1 的池子里挑）会选攻击池，开盘价跟着 tick 50000 走
  assert.ok(attacker.depth > main.depth && attacker.liquidity >= MIN_ACTIVE_LIQUIDITY)
})

test('选池按现价处活跃虚拟 WETH 深度，而不是 WETH 余额（主网 NVDA 正是这种情形）', async () => {
  // A：余额更多，但流动性铺得宽；B：余额更少，但现价上更集中
  const a = { address: POOL_500, depth: 492n * WETH_1, liquidity: 10n ** 21n, spotTick: 24_056 }
  const b = { address: POOL_3000, depth: 369n * WETH_1, liquidity: 3n * 10n ** 21n, spotTick: 24_042 }
  assert.ok(depthOf(b) > depthOf(a) && a.depth > b.depth)
  const { client } = quoteClient({ pools: { 500: a, 3000: b } })
  const { magnitude, info } = await stockMagnitude(client, QUOTE)
  assert.equal(info.pool, POOL_3000)
  assert.equal(info.fee, 3000)
  assert.equal(info.activeWethDepth, depthOf(b))
  assert.equal(info.wethDepth, 369n * WETH_1)
  assert.equal(magnitude, 174_000) // -24042 → 对齐到 -24000
})

test('WETH 是 token1 的池子：深度用 L·√P，tick 不取反', async () => {
  const pool = { address: POOL_10000, depth: 50n * WETH_1, liquidity: 10n ** 20n, spotTick: 10_000, token0: QUOTE }
  const { client } = quoteClient({ pools: { 10000: pool } })
  const { magnitude, info } = await stockMagnitude(client, QUOTE)
  assert.equal(info.activeWethDepth, depthOf(pool))
  assert.equal(info.activeWethDepth, activeWethDepth({ liquidity: pool.liquidity, sqrtPriceX96: info.sqrtPriceX96, wethIsToken0: false }))
  assert.equal(info.shiftTicks, 10_000)
  assert.equal(magnitude, START_TICK_MAGNITUDE + 10_000)
})

test('stockMagnitude：WETH 余额够、但现价处活跃流动性为 0 —— 拒绝（远离现价存 WETH 的绕过）', async () => {
  const { client, calls } = quoteClient({ pools: { 10000: { address: POOL_10000, depth: 50n * WETH_1, liquidity: 0n } } })
  await assert.rejects(stockMagnitude(client, QUOTE), /too thin[\s\S]*pool\.liquidity\(\) = 0/)
  assert.ok(!calls.some((c) => c.fn === 'slot0' || c.fn === 'balanceOf'), 'liquidity 为 0 的池子不再多读')
})

test('stockMagnitude：更深但全在区间外的池子被跳过，选现价上有流动性的那个', async () => {
  const { client } = quoteClient({
    pools: {
      3000: { address: POOL_3000, depth: 100n * WETH_1, liquidity: 0n },
      10000: { address: POOL_10000, depth: 5n * WETH_1, liquidity: 10n ** 19n },
    },
  })
  const { info } = await stockMagnitude(client, QUOTE)
  assert.equal(info.pool, POOL_10000)
  assert.equal(info.wethDepth, 5n * WETH_1)
})

test('活跃深度够、但真实 WETH 余额不足 1 WETH（窄区间集中仓位）—— 拒绝', async () => {
  const narrow = { address: POOL_10000, depth: WETH_1 / 10n, liquidity: 10n ** 20n }
  assert.ok(depthOf(narrow) > 100n * WETH_1)
  const { client } = quoteClient({ pools: { 10000: narrow } })
  await assert.rejects(stockMagnitude(client, QUOTE), /WETH balance 100000000000000000 wei < 1000000000000000000 wei/)
})

test('minActiveWeth 可调：调高拒绝，调低接受（余额门槛跟着走）；默认就是 1 WETH', async () => {
  const thin = { address: POOL_10000, depth: WETH_1 / 2n, liquidity: 3n * 10n ** 17n } // 活跃深度约 0.49 WETH
  const a = quoteClient({ pools: { 10000: thin } })
  await assert.rejects(stockMagnitude(a.client, QUOTE), /too thin/)
  const b = quoteClient({ pools: { 10000: thin } })
  const { info } = await stockMagnitude(b.client, QUOTE, { minActiveWeth: WETH_1 / 10n })
  assert.equal(info.pool, POOL_10000)
  const c = quoteClient({ pools: { 10000: deepActive } })
  await assert.rejects(stockMagnitude(c.client, QUOTE, { minActiveWeth: 1_000n * WETH_1 }), /active WETH depth/)
})

test('stockMagnitude：minActiveLiquidity 可调高', async () => {
  const { client } = quoteClient({ pools: { 10000: { ...deepActive, liquidity: 10n ** 20n } } })
  await assert.rejects(stockMagnitude(client, QUOTE, { minActiveLiquidity: 10n ** 21n }), /active liquidity 100000000000000000000 < minActiveLiquidity/)
})

test('sqrtPriceX96 为 0（未初始化 / RPC 胡说）也不会除零，按没有深度拒绝', async () => {
  const { client } = quoteClient({ pools: { 10000: { ...deepActive, sqrtPriceX96: 0n } } })
  await assert.rejects(stockMagnitude(client, QUOTE), /active WETH depth at the current price 0 wei/)
})

test('池子的 token0 既不是报价资产也不是 WETH —— 拒绝', async () => {
  const { client } = quoteClient({ pools: { 10000: { ...deepActive, token0: getAddress('0x6666666666666666666666666666666666666666') } } })
  await assert.rejects(stockMagnitude(client, QUOTE), /neither/)
})

test('没有任何池子 —— 原有报错不变', async () => {
  const { client } = quoteClient({ pools: {} })
  await assert.rejects(stockMagnitude(client, QUOTE), /no 0x[0-9a-fA-F]{40}\/WETH pool on this chain/)
})

test('stockMagnitude：现价偏离 TWAP 超过 200 tick —— 拒绝；恰好 200 放行', async () => {
  const over = quoteClient({ pools: { 10000: { ...deepActive, twapTick: -10_201 } } })
  await assert.rejects(stockMagnitude(over.client, QUOTE), /201 ticks from its 300s TWAP -10201 \(max 200\)/)
  const up = quoteClient({ pools: { 10000: { ...deepActive, twapTick: -9_799 } } })
  await assert.rejects(stockMagnitude(up.client, QUOTE), /freshly pushed/)
  const edge = quoteClient({ pools: { 10000: { ...deepActive, twapTick: -10_200 } } })
  const { info } = await stockMagnitude(edge.client, QUOTE)
  assert.equal(Math.abs(info.spotTick - info.twapTick), DEFAULT_MAX_TICK_DEVIATION)
})

test('stockMagnitude：twapSeconds 与 maxTickDeviation 可配置', async () => {
  const a = quoteClient({ pools: { 10000: { ...deepActive, spotTick: 5_000, twapTick: 4_940 } } })
  await assert.rejects(stockMagnitude(a.client, QUOTE, { maxTickDeviation: 50 }), /60 ticks/)
  const b = quoteClient({ pools: { 10000: { ...deepActive, spotTick: 5_000, twapTick: 4_500 } } })
  const { info } = await stockMagnitude(b.client, QUOTE, { twapSeconds: 1_800, maxTickDeviation: 1_000 })
  assert.equal(info.twapSeconds, 1_800)
  assert.deepEqual(b.calls.find((c) => c.fn === 'observe').args, [[1_800, 0]])
})

test('stockMagnitude：观测历史不够（observe revert OLD）—— 明确拒绝并说明出路', async () => {
  const cause = new Error('execution reverted: OLD')
  const { client } = quoteClient({ pools: { 10000: { ...deepActive, cardinality: 1 } }, observeError: cause })
  await assert.rejects(stockMagnitude(client, QUOTE), (e) => {
    assert.match(e.message, /cannot report a 300s TWAP \(observation cardinality 1\)/)
    assert.match(e.message, /increaseObservationCardinalityNext/)
    assert.equal(e.cause, cause)
    return true
  })
})

test('observe 的 viem revert（带 OLD 数据）—— 按观测历史不够处理，并带上 revert 原因', async () => {
  const data = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['OLD'] })
  const cause = new ContractFunctionRevertedError({ abi: [], data, functionName: 'observe' })
  assert.equal(cause.reason, 'OLD')
  const { client } = quoteClient({ pools: { 10000: deepActive }, observeError: cause })
  await assert.rejects(stockMagnitude(client, QUOTE), (e) => {
    assert.match(e.message, /observe\(\) reverted with "OLD"/)
    assert.match(e.message, /increaseObservationCardinalityNext/)
    assert.equal(e.cause, cause)
    return true
  })
})

test('observe 的非 OLD 合约 revert（无原因或其它原因）—— 仍拒绝报价，但不误导性建议缩短 twapSeconds', async () => {
  const pausedData = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['PAUSED'] })
  const cases = [
    new Error('execution reverted'),
    new ContractFunctionRevertedError({ abi: [], data: pausedData, functionName: 'observe' }),
  ]
  for (const cause of cases) {
    const { client } = quoteClient({ pools: { 10000: deepActive }, observeError: cause })
    await assert.rejects(stockMagnitude(client, QUOTE), (e) => {
      assert.match(e.message, /cannot report a 300s TWAP/)
      assert.match(e.message, /observe\(\) reverted/)
      assert.ok(NOT_TWAP_ADVICE(e), e.message)
      assert.equal(isContractRevert(e.cause), true)
      assert.equal(e.cause, cause)
      return true
    })
  }
})

const NOT_TWAP_ADVICE = (e) => !/increaseObservationCardinalityNext|shorter twapSeconds|oracle history does not cover/.test(e.message)

test('observe 因 RPC / 网络失败（429、502、超时、断连、限流）—— 按传输错误抛出，绝不建议缩短或关闭 TWAP（M-02）', async () => {
  const errs = [
    new HttpRequestError({ url: 'https://rpc.example', status: 429, details: 'Too Many Requests' }),
    new HttpRequestError({ url: 'https://rpc.example', status: 502, details: 'Bad Gateway' }),
    new TimeoutError({ body: { method: 'eth_call' }, url: 'https://rpc.example' }),
    new HttpRequestError({ url: 'https://rpc.example', cause: Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }) }) }),
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    Object.assign(new Error('rate limited'), { code: -32005 }),
    // viem 会把 -32603（InternalRpcError）包成 ContractFunctionRevertedError —— 其实只是节点超时
    new ContractFunctionRevertedError({ abi: [], functionName: 'observe', message: 'request timed out' }),
    // 节点内部错误、不是 revert，也不是网络问题：同样不能劝人缩短 TWAP
    new ContractFunctionRevertedError({ abi: [], functionName: 'observe', message: 'missing trie node abc (path ) state is not available' }),
    new Error('header not found'),
  ]
  for (const cause of errs) {
    const { client } = quoteClient({ pools: { 10000: deepActive }, observeError: cause })
    await assert.rejects(stockMagnitude(client, QUOTE), (e) => {
      assert.match(e.message, /RPC call observe\(\[300, 0\]\) failed before the pool could answer/, cause.message)
      assert.match(e.message, /not a contract revert/)
      assert.ok(NOT_TWAP_ADVICE(e), e.message)
      assert.equal(e.cause, cause, '原错误原样挂在 cause 上')
      return true
    })
  }
})

test('isContractRevert：只认正面的 revert 证据；兼容 viem 2.57+ HTTP 500 JSON-RPC revert，其余传输特征一律不算', () => {
  const oldData = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['OLD'] })
  const rpcRevert500 = Object.assign(
    new RpcRequestError({ body: {}, error: { code: 3, message: 'execution reverted: OLD', data: oldData }, url: 'https://rpc.example' }),
    { status: 500 },
  )
  const rpcInternal500 = Object.assign(
    new RpcRequestError({ body: {}, error: { code: -32603, message: 'Internal JSON-RPC error.' }, url: 'https://rpc.example' }),
    { status: 500 },
  )
  const rpcRateLimit429 = Object.assign(
    new RpcRequestError({ body: {}, error: { code: 3, message: 'execution reverted: OLD' }, url: 'https://rpc.example' }),
    { status: 429 },
  )
  const rpcGateway502 = Object.assign(
    new RpcRequestError({ body: {}, error: { code: 3, message: 'execution reverted: OLD' }, url: 'https://rpc.example' }),
    { status: 502 },
  )
  const reverts = [
    new Error('execution reverted: OLD'),
    new Error('execution reverted'),
    { code: 3, message: 'execution reverted', data: oldData },
    Object.assign(new Error('Contract call failed'), { cause: { code: 3, message: 'execution reverted: OLD' } }),
    new ContractFunctionRevertedError({ abi: [], data: oldData, functionName: 'observe' }),
    new ContractFunctionRevertedError({ abi: [], functionName: 'observe', message: 'execution reverted: OLD' }),
    Object.assign(new Error('x'), { name: 'ExecutionRevertedError' }),
    rpcRevert500,
  ]
  for (const e of reverts) assert.equal(isContractRevert(e), true, e.message ?? JSON.stringify(e))
  const notReverts = [
    new HttpRequestError({ url: 'https://rpc.example', status: 429, details: 'execution reverted' }), // HttpRequestError 优先
    new HttpRequestError({ url: 'https://rpc.example', status: 500, details: 'execution reverted: OLD' }), // 纯 HTTP 500 非 JSON-RPC
    rpcInternal500,
    rpcRateLimit429,
    rpcGateway502,
    new TimeoutError({ body: {}, url: 'https://rpc.example' }),
    new ContractFunctionRevertedError({ abi: [], functionName: 'observe', message: 'request timed out' }),
    new ContractFunctionRevertedError({ abi: [], functionName: 'observe', message: 'header not found' }),
    Object.assign(new Error('execution reverted: OLD'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }),
    Object.assign(new Error('boom'), { code: 'UND_ERR_SOCKET' }),
    { code: -32005, message: 'limit exceeded' },
    { code: 429, message: 'Too Many Requests' },
    new Error('502 Bad Gateway'),
    new Error('header not found'),
    new Error('something odd happened'),
    'execution reverted', // 不是对象：拿不准就不算
    null,
    undefined,
  ]
  for (const e of notReverts) assert.equal(isContractRevert(e), false, e?.message ?? String(e))
  // 带环的 cause 链不会死循环
  const loop = new Error('weird'); loop.cause = loop
  assert.equal(isContractRevert(loop), false)
})

test('stockMagnitude：twapSeconds: 0 显式关闭 TWAP 校验（不读 observe），其余检查照旧', async () => {
  const { client, calls } = quoteClient({ pools: { 10000: deepActive }, observeError: new Error('must not be called') })
  const { info } = await stockMagnitude(client, QUOTE, { twapSeconds: 0 })
  assert.equal(info.twapTick, null)
  assert.ok(!calls.some((c) => c.fn === 'observe'))
  const thin = quoteClient({ pools: { 10000: { ...deepActive, liquidity: 0n } } })
  await assert.rejects(stockMagnitude(thin.client, QUOTE, { twapSeconds: 0 }), /pool\.liquidity\(\) = 0/)
})

test('stockMagnitude：原有的「池子太浅」检查仍在（活跃深度不到 1 WETH）', async () => {
  const { client } = quoteClient({ pools: { 10000: { address: POOL_10000, depth: 50n * WETH_1, liquidity: WETH_1 / 2n } } })
  await assert.rejects(stockMagnitude(client, QUOTE), /too thin/)
})

test('readQuote / stockMagnitude：client.chain 配成别的链 —— 任何 RPC 之前拒绝；节点报的链不对 —— 不读池子（M-02）', async () => {
  const a = quoteClient({ pools: { 10000: deepActive }, chain: { ...robinhoodChain, id: 1 } })
  await assert.rejects(stockMagnitude(a.client, QUOTE), /wrong chain: client\.chain is 1/)
  assert.deepEqual(a.calls, [])
  await assert.rejects(sdk.readQuote(a.client, QUOTE), /wrong chain/)
  for (const chainId of [1, 8453, 46630]) {
    const b = quoteClient({ pools: { 10000: deepActive }, chainId })
    await assert.rejects(sdk.readQuote(b.client, QUOTE), new RegExp(`connected to chain ${chainId}`))
    assert.deepEqual(b.calls.map((c) => c.fn), ['getChainId'])
  }
  const ok = quoteClient({ pools: { 10000: deepActive }, chain: robinhoodChain })
  assert.equal((await stockMagnitude(ok.client, QUOTE)).info.pool, POOL_10000)
})

test('stockMagnitude：非法的检查参数直接拒绝，且不发任何 RPC', async () => {
  const bad = [
    { twapSeconds: -1 }, { twapSeconds: 1.5 }, { twapSeconds: 2 ** 32 }, { maxTickDeviation: -1 }, { maxTickDeviation: 0.5 },
    { minActiveLiquidity: 0n }, { minActiveLiquidity: 1 }, { minActiveWeth: 0n }, { minActiveWeth: -1n }, { minActiveWeth: 10 ** 18 },
    { tiers: [] }, { tiers: [123] }, { tiers: [500, 3001] }, { tiers: [500, '3000'] }, { tiers: '500' }, { tiers: [500, null] },
    { tiers: [500n] },
  ]
  for (const opts of bad) {
    const { client, calls } = quoteClient({ pools: { 10000: deepActive } })
    await assert.rejects(
      stockMagnitude(client, QUOTE, opts),
      /twapSeconds|maxTickDeviation|minActiveLiquidity|minActiveWeth|tiers must be a non-empty array of supported fee tiers/,
      JSON.stringify(opts, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)),
    )
    assert.deepEqual(calls, [], JSON.stringify(opts, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)))
  }
})

test('tiers：100 档受支持；重复的档只查一次', async () => {
  const { client, calls } = quoteClient({ pools: { 100: { ...deepActive, address: POOL_500 } } })
  const { info } = await stockMagnitude(client, QUOTE, { tiers: [100, 100] })
  assert.equal(info.fee, 100)
  assert.equal(calls.filter((c) => c.fn === 'getPool').length, 1)
})

test('arithmeticMeanTick 与 Uniswap OracleLibrary 一致：向负无穷取整', () => {
  assert.equal(arithmeticMeanTick(0n, 600n, 300), 2)
  assert.equal(arithmeticMeanTick(0n, 601n, 300), 2)
  assert.equal(arithmeticMeanTick(0n, -600n, 300), -2)
  assert.equal(arithmeticMeanTick(0n, -601n, 300), -3)
  assert.equal(arithmeticMeanTick(1_000n, 1_000n - 3_000_000n, 300), -10_000)
})
