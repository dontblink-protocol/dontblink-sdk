// 走真实 viem client 的集成测试 —— 不绕过 viem 的 writeContract / sendTransaction /
// prepareTransactionRequest，也不绕过 http transport 的错误处理。
//
// 传输层是本地 mock：`custom(EIP-1193 provider)`，或 127.0.0.1 上的一个小 JSON-RPC 服务。不连外网。
// 私钥每次现生成（generatePrivateKey），仓库里不放任何密钥。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import nodeHttp from 'node:http'
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  defineChain,
  encodeErrorResult,
  encodeFunctionData,
  encodeFunctionResult,
  getAddress,
  http,
  numberToHex,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  toFunctionSelector,
} from 'viem'
import { waitForTransactionReceipt as viemWaitForTransactionReceipt } from 'viem/actions'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import * as sdk from '../dist/index.js'

const CREATOR = getAddress('0x1111111111111111111111111111111111111111')
const SALT = `0x${'22'.repeat(32)}`
const LAUNCH_POOL = getAddress('0x3333333333333333333333333333333333333333')
const FEE = 2_000_000_000_000_000n // 0.002 ETH
const TX = `0x${'ab'.repeat(32)}`
const PARAMS = sdk.instantParams({ name: 'Test', symbol: 'TST' })
const ethereum = defineChain({
  id: 1,
  name: 'Ethereum',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://ethereum.invalid'] } },
})

const rpcError = (code, message) => Object.assign(new Error(message), { code })
const BLOCK_HASH = `0x${'12'.repeat(32)}`
const BLOCK_JSON = {
  number: '0x10',
  hash: BLOCK_HASH,
  parentHash: `0x${'11'.repeat(32)}`,
  timestamp: '0x65000000',
  baseFeePerGas: '0x3b9aca00',
  gasLimit: '0x1c9c380',
  gasUsed: '0x0',
  miner: `0x${'00'.repeat(20)}`,
  extraData: '0x',
  logsBloom: `0x${'00'.repeat(256)}`,
  transactions: [],
  uncles: [],
}

/**
 * 一条「Robinhood Chain」：EIP-1193 provider，按 Portal 的 ABI 回答 eth_call，记下每一个请求。
 * eth_fillTransaction 不支持（viem 会退回逐项填充）；其余未知方法一律 -32601。
 */
function portalChain({ chainId = sdk.CHAIN_ID, chainIdAt = () => chainId, from = CREATOR } = {}) {
  const calls = []
  let chainIdCalls = 0
  let receiptFrom = from
  const provider = {
    async request({ method, params = [] }) {
      calls.push({ method, params })
      switch (method) {
        case 'eth_chainId': return numberToHex(chainIdAt(++chainIdCalls))
        case 'eth_blockNumber': return '0x10'
        case 'eth_getBlockByNumber': return BLOCK_JSON
        case 'eth_getTransactionCount': return '0x0'
        case 'eth_maxPriorityFeePerGas': return '0x3b9aca00'
        case 'eth_gasPrice': return '0x3b9aca00'
        case 'eth_estimateGas': return '0x7a120'
        case 'eth_call': {
          const [{ to, from: caller, data }] = params
          assert.equal(getAddress(to), sdk.PORTAL)
          const { functionName, args } = decodeFunctionData({ abi: sdk.portalAbi, data })
          const out = (result) => encodeFunctionResult({ abi: sdk.portalAbi, functionName, result })
          if (functionName === 'predictToken') return out(sdk.predictToken(args[1], args[2]))
          if (functionName === 'fees') return out([FEE, 100, 2000, 0])
          if (functionName === 'launch') return out([sdk.predictToken(getAddress(caller), args[1]), LAUNCH_POOL])
          throw rpcError(3, 'execution reverted')
        }
        case 'eth_sendTransaction':
          if (params[0]?.from) receiptFrom = getAddress(params[0].from)
          return TX
        case 'eth_sendRawTransaction':
          receiptFrom = await recoverTransactionAddress({ serializedTransaction: params[0] })
          return TX
        case 'eth_getTransactionReceipt':
          return {
            transactionHash: params[0],
            transactionIndex: '0x0',
            blockHash: BLOCK_HASH,
            blockNumber: '0x10',
            from: receiptFrom.toLowerCase(),
            to: sdk.PORTAL.toLowerCase(),
            cumulativeGasUsed: '0x7a120',
            gasUsed: '0x7a120',
            effectiveGasPrice: '0x3b9aca00',
            contractAddress: null,
            logs: [],
            logsBloom: `0x${'00'.repeat(256)}`,
            status: '0x1',
            type: '0x2',
          }
        default:
          throw rpcError(-32601, `the method ${method} does not exist/is not available`)
      }
    },
  }
  return { provider, calls, sent: (m) => calls.filter((c) => c.method === m) }
}
const transportOf = (chain) => custom(chain.provider, { retryCount: 0 })
/** JSON-RPC 账户发送前，viem 会先问钱包 eth_chainId 并与传入的 chain 核对（assertCurrentChain）。 */
function assertChainCheckedBeforeSend(chain) {
  const methods = chain.calls.map((c) => c.method)
  const sendAt = methods.lastIndexOf('eth_sendTransaction')
  assert.ok(sendAt > 0, methods.join(','))
  assert.equal(methods[sendAt - 1], 'eth_chainId', `发送前要核对钱包的链：${methods.join(',')}`)
}

// ---------------------------------------------------------------- H-02：launch() 与真实 viem 钱包

test('H-02：JSON-RPC 账户（浏览器钱包形态）、client 不设 chain —— 裸 writeContract 抛 ChainNotFoundError；launch() 正常发出 4663 的交易', async () => {
  const chain = portalChain()
  const publicClient = createPublicClient({ transport: transportOf(chain) })
  const walletClient = createWalletClient({ account: CREATOR, transport: transportOf(chain) })
  assert.equal(walletClient.account.type, 'json-rpc')
  assert.equal(walletClient.chain, undefined)

  // 反例：这就是修复前 launch() 的调用方式 —— 不带 chain，viem 在发送前就拒绝
  await assert.rejects(
    walletClient.writeContract({ address: sdk.PORTAL, abi: sdk.portalAbi, functionName: 'launch', args: [PARAMS, SALT], value: FEE }),
    (e) => e.walk((x) => x.name === 'ChainNotFoundError') !== null,
  )
  assert.equal(chain.sent('eth_sendTransaction').length, 0)

  const r = await sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } })
  assert.equal(r.txHash, TX)
  assert.equal(r.token, sdk.predictToken(CREATOR, SALT))
  assert.equal(r.pool, LAUNCH_POOL)
  const sent = chain.sent('eth_sendTransaction')
  assert.equal(sent.length, 1)
  const [tx] = sent[0].params
  assert.equal(getAddress(tx.from), CREATOR)
  assert.equal(getAddress(tx.to), sdk.PORTAL)
  assert.equal(BigInt(tx.value), FEE)
  const { functionName, args } = decodeFunctionData({ abi: sdk.portalAbi, data: tx.data })
  assert.equal(functionName, 'launch')
  assert.equal(args[1], SALT)
  assertChainCheckedBeforeSend(chain) // 钱包报的 0x1237 与 robinhoodChain 对上才发
})

test('H-02：JSON-RPC 钱包在 launch() 校验之后、签名之前切到别的链 —— viem 按显式传入的 robinhoodChain 抛 ChainMismatchError，不发交易', async () => {
  // 前两次 eth_chainId（launch() 入口的 public / wallet 校验）是 4663，之后钱包「切」到了 1
  const chain = portalChain({ chainIdAt: (n) => (n <= 2 ? sdk.CHAIN_ID : 1) })
  const publicClient = createPublicClient({ transport: transportOf(chain) })
  const walletClient = createWalletClient({ account: CREATOR, transport: transportOf(chain) })
  await assert.rejects(
    sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
    (e) => e.walk((x) => x.name === 'ChainMismatchError') !== null,
  )
  assert.equal(chain.sent('eth_sendTransaction').length, 0)
})

test('H-02：本地私钥账户配错 chain（id 1）而 RPC 在 4663 —— 裸 writeContract 会签出 chainId=1 的交易；launch() 在任何 RPC 前拦下，0 次 eth_sendRawTransaction', async () => {
  const account = privateKeyToAccount(generatePrivateKey())

  // 反例：同样的配置直接交给 viem —— getChainId() 说 4663，签出来的却是 chainId 1 的交易
  const hazard = portalChain()
  const hazardWallet = createWalletClient({ account, chain: ethereum, transport: transportOf(hazard) })
  assert.equal(await hazardWallet.getChainId(), sdk.CHAIN_ID)
  await hazardWallet.writeContract({ address: sdk.PORTAL, abi: sdk.portalAbi, functionName: 'launch', args: [PARAMS, SALT], value: FEE })
  const [hazardRaw] = hazard.sent('eth_sendRawTransaction')[0].params
  assert.equal(parseTransaction(hazardRaw).chainId, 1)

  // launch()：同样的配置
  const chain = portalChain()
  const publicClient = createPublicClient({ transport: transportOf(chain) })
  const walletClient = createWalletClient({ account, chain: ethereum, transport: transportOf(chain) })
  await assert.rejects(
    sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
    /wrong chain: walletClient\.chain is 1/,
  )
  // 不传 salt（要挖盐）也一样，挖盐之前就拒绝
  await assert.rejects(sdk.launch({ publicClient, walletClient, params: PARAMS }), /wrong chain: walletClient\.chain is 1/)
  assert.equal(chain.sent('eth_sendRawTransaction').length, 0)
  assert.deepEqual(chain.calls, [], '连 eth_chainId 都没发')
})

test('H-02：本地私钥账户、client 不设 chain —— launch() 按 robinhoodChain 签名：chainId 4663、to Portal、value 发行费、签名人就是该账户', async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  const chain = portalChain()
  const publicClient = createPublicClient({ transport: transportOf(chain) })
  const walletClient = createWalletClient({ account, transport: transportOf(chain) })
  const r = await sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } })
  assert.equal(r.token, sdk.predictToken(account.address, SALT))
  const sent = chain.sent('eth_sendRawTransaction')
  assert.equal(sent.length, 1)
  const raw = sent[0].params[0]
  const tx = parseTransaction(raw)
  assert.equal(tx.chainId, sdk.CHAIN_ID)
  assert.equal(getAddress(tx.to), sdk.PORTAL)
  assert.equal(tx.value, FEE)
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw }), account.address)
  assert.equal(chain.sent('eth_sendTransaction').length, 0, '本地账户不会把交易交给节点去签')
})

test('H-02：publicClient 配错 chain —— 在任何 RPC 之前拒绝', async () => {
  const chain = portalChain()
  const publicClient = createPublicClient({ chain: ethereum, transport: transportOf(chain) })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  await assert.rejects(
    sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
    /wrong chain: publicClient\.chain is 1/,
  )
  assert.deepEqual(chain.calls, [])
})

test('README 推荐配置（两个 client 都传 chain: robinhoodChain）照常发；节点实际不在 4663 时，读链和签名之前就拒绝', async () => {
  const ok = portalChain()
  const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(ok) })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(ok) })
  const r = await sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } })
  assert.equal(r.txHash, TX)
  assert.equal(ok.sent('eth_sendTransaction').length, 1)
  assertChainCheckedBeforeSend(ok)

  const wrong = portalChain({ chainId: 1 })
  const p2 = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(wrong) })
  const w2 = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(wrong) })
  await assert.rejects(
    sdk.launch({ publicClient: p2, walletClient: w2, params: PARAMS, options: { salt: SALT } }),
    /wrong chain: publicClient is on 1, walletClient on 1/,
  )
  assert.ok(wrong.calls.every((c) => c.method === 'eth_chainId'), wrong.calls.map((c) => c.method).join(','))
})

// ---------------------------------------------------------------- R3：真实 waitForTransactionReceipt 回归测试（5+2 类）

const EXPECTED_LAUNCH_DATA = encodeFunctionData({ abi: sdk.portalAbi, functionName: 'launch', args: [PARAMS, SALT] })
const OTHER_CONTRACT = getAddress('0x9999999999999999999999999999999999999999')
const REPLACEMENT_TX = `0x${'ef'.repeat(32)}`

/**
 * 构造完整支持 eth_getTransactionByHash / eth_getBlockByNumber(includeTransactions=true) /
 * eth_getTransactionReceipt 的模拟链，用于驱动真实 viem waitForTransactionReceipt 的正常、revert、
 * repriced、cancelled、replaced、超时全路径。
 */
function receiptScenarioChain({
  scenario = 'success',
  from = CREATOR,
  replacementTx,
  replacementStatus = '0x1',
} = {}) {
  const calls = []
  let blockNum = 0x10n
  const makeRpcTx = (hash, { to, value, input, blockHash = null, blockNumber = null, transactionIndex = null, gasPrice = '0x3b9aca00' }) => ({
    hash,
    nonce: '0x0',
    blockHash,
    blockNumber,
    transactionIndex,
    from: from.toLowerCase(),
    to: to ? to.toLowerCase() : null,
    value: numberToHex(value),
    gas: '0x7a120',
    gasPrice,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: gasPrice,
    input,
    type: '0x2',
    chainId: numberToHex(sdk.CHAIN_ID),
    v: '0x0',
    r: `0x${'01'.repeat(32)}`,
    s: `0x${'02'.repeat(32)}`,
  })
  const makeReceipt = (hash, { to, status }) => ({
    transactionHash: hash,
    transactionIndex: '0x0',
    blockHash: BLOCK_HASH,
    blockNumber: numberToHex(blockNum),
    from: from.toLowerCase(),
    to: to ? to.toLowerCase() : null,
    cumulativeGasUsed: '0x7a120',
    gasUsed: '0x7a120',
    effectiveGasPrice: '0x3b9aca00',
    contractAddress: null,
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status,
    type: '0x2',
  })

  const originalPendingTx = makeRpcTx(TX, { to: sdk.PORTAL, value: FEE, input: EXPECTED_LAUNCH_DATA })
  const minedReplacement = replacementTx
    ? makeRpcTx(REPLACEMENT_TX, {
        ...replacementTx,
        blockHash: BLOCK_HASH,
        blockNumber: '0x11',
        transactionIndex: '0x0',
        gasPrice: '0x77359400',
      })
    : null

  const provider = {
    async request({ method, params = [] }) {
      calls.push({ method, params })
      switch (method) {
        case 'eth_chainId': return numberToHex(sdk.CHAIN_ID)
        case 'eth_blockNumber': {
          if (scenario === 'replacement' || scenario === 'timeout') blockNum += 1n
          return numberToHex(blockNum)
        }
        case 'eth_getBlockByNumber': {
          const [, includeTransactions] = params
          if (scenario === 'replacement' && includeTransactions && minedReplacement) {
            return { ...BLOCK_JSON, number: numberToHex(blockNum), transactions: [minedReplacement] }
          }
          return { ...BLOCK_JSON, number: numberToHex(blockNum), transactions: [] }
        }
        case 'eth_getTransactionCount': return '0x0'
        case 'eth_maxPriorityFeePerGas': return '0x3b9aca00'
        case 'eth_gasPrice': return '0x3b9aca00'
        case 'eth_estimateGas': return '0x7a120'
        case 'eth_call': {
          const [{ to, from: caller, data }] = params
          assert.equal(getAddress(to), sdk.PORTAL)
          const { functionName, args } = decodeFunctionData({ abi: sdk.portalAbi, data })
          const out = (result) => encodeFunctionResult({ abi: sdk.portalAbi, functionName, result })
          if (functionName === 'predictToken') return out(sdk.predictToken(args[1], args[2]))
          if (functionName === 'fees') return out([FEE, 100, 2000, 0])
          if (functionName === 'launch') return out([sdk.predictToken(getAddress(caller), args[1]), LAUNCH_POOL])
          throw rpcError(3, 'execution reverted')
        }
        case 'eth_sendTransaction':
        case 'eth_sendRawTransaction':
          return TX
        case 'eth_getTransactionByHash': {
          if (params[0].toLowerCase() === TX.toLowerCase()) return originalPendingTx
          if (minedReplacement && params[0].toLowerCase() === REPLACEMENT_TX.toLowerCase()) return minedReplacement
          return null
        }
        case 'eth_getTransactionReceipt': {
          const hash = params[0].toLowerCase()
          if (scenario === 'success' && hash === TX.toLowerCase()) {
            return makeReceipt(TX, { to: sdk.PORTAL, status: '0x1' })
          }
          if (scenario === 'reverted' && hash === TX.toLowerCase()) {
            return makeReceipt(TX, { to: sdk.PORTAL, status: '0x0' })
          }
          if (scenario === 'replacement' && minedReplacement && hash === REPLACEMENT_TX.toLowerCase()) {
            return makeReceipt(REPLACEMENT_TX, { to: replacementTx.to, status: replacementStatus })
          }
          return null
        }
        default:
          throw rpcError(-32601, `the method ${method} does not exist/is not available`)
      }
    },
  }
  return { provider, calls }
}

test('真实 waitForTransactionReceipt ①：正常成交返回原 txHash 与推导出的 token/pool', async () => {
  const chain = receiptScenarioChain({ scenario: 'success' })
  const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  const r = await sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } })
  assert.equal(r.txHash, TX)
  assert.equal(r.token, sdk.predictToken(CREATOR, SALT))
  assert.equal(r.pool, LAUNCH_POOL)
  assert.equal(r.salt, SALT)
})

test('真实 waitForTransactionReceipt ②：链上 revert 抛 LaunchError，保留原 txHash 与 salt', async () => {
  const chain = receiptScenarioChain({ scenario: 'reverted' })
  const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  await assert.rejects(
    sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
    (e) => {
      assert.ok(e instanceof sdk.LaunchError)
      assert.match(e.message, /reverted/)
      assert.equal(e.txHash, TX)
      assert.equal(e.salt, SALT)
      assert.equal(e.predictedToken, sdk.predictToken(CREATOR, SALT))
      assert.equal(e.phase, 'confirm')
      return true
    },
  )
})

test('真实 waitForTransactionReceipt ③：repriced 加速（同一发币成功）→ 返回最终上链的新 receipt.transactionHash', async () => {
  const chain = receiptScenarioChain({
    scenario: 'replacement',
    replacementTx: { to: sdk.PORTAL, value: FEE, input: EXPECTED_LAUNCH_DATA },
  })
  const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  const r = await sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } })
  assert.equal(r.txHash, REPLACEMENT_TX, '加速后必须返回最终上链的新哈希，不能返回作废的旧哈希')
  assert.notEqual(r.txHash, TX)
  assert.equal(r.token, sdk.predictToken(CREATOR, SALT))
  assert.equal(r.pool, LAUNCH_POOL)
  assert.equal(r.salt, SALT)
})

test('真实 waitForTransactionReceipt ④：cancelled 取消（0 ETH 自转成功）→ 必须抛 LaunchError，绝不报成功', async () => {
  const chain = receiptScenarioChain({
    scenario: 'replacement',
    replacementTx: { to: CREATOR, value: 0n, input: '0x' },
  })
  const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  await assert.rejects(
    sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
    (e) => {
      assert.ok(e instanceof sdk.LaunchError)
      assert.match(e.message, /cancelled/)
      assert.ok(e.message.includes(TX) && e.message.includes(REPLACEMENT_TX))
      assert.equal(e.txHash, TX)
      assert.equal(e.replacementHash, REPLACEMENT_TX)
      assert.equal(e.salt, SALT)
      assert.equal(e.predictedToken, sdk.predictToken(CREATOR, SALT))
      assert.equal(e.phase, 'confirm')
      return true
    },
  )
})

test('真实 waitForTransactionReceipt ⑤：replaced 改用途（调用其他合约或 Portal 其他 calldata 成功）→ 必须抛 LaunchError，绝不报成功', async () => {
  const differentLaunchData = encodeFunctionData({
    abi: sdk.portalAbi,
    functionName: 'launch',
    args: [sdk.instantParams({ name: 'Hijacked', symbol: 'HIJ' }), SALT],
  })
  for (const [label, replacementTx] of [
    ['调用其他合约', { to: OTHER_CONTRACT, value: 0n, input: '0xa9059cbb' }],
    ['调用同 Portal 但不同 calldata', { to: sdk.PORTAL, value: FEE, input: differentLaunchData }],
  ]) {
    const chain = receiptScenarioChain({ scenario: 'replacement', replacementTx })
    const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
    const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
    await assert.rejects(
      sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
      (e) => {
        assert.ok(e instanceof sdk.LaunchError, label)
        assert.match(e.message, /replaced by a different transaction/, label)
        assert.equal(e.txHash, TX, label)
        assert.equal(e.replacementHash, REPLACEMENT_TX, label)
        assert.equal(e.salt, SALT, label)
        assert.equal(e.predictedToken, sdk.predictToken(CREATOR, SALT), label)
        assert.equal(e.phase, 'confirm', label)
        return true
      },
    )
  }
})

test('真实 waitForTransactionReceipt ⑥：广播后 onProgress 抛错仍正常等回执并返回最终结果', async () => {
  const chain = receiptScenarioChain({
    scenario: 'replacement',
    replacementTx: { to: sdk.PORTAL, value: FEE, input: EXPECTED_LAUNCH_DATA },
  })
  const publicClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  const seen = []
  const r = await sdk.launch({
    publicClient,
    walletClient,
    params: PARAMS,
    options: {
      salt: SALT,
      onProgress(msg) {
        seen.push(msg)
        if (msg.startsWith('Waiting') || msg.startsWith('Transaction repriced')) {
          throw new Error('user progress callback exploded')
        }
      },
    },
  })
  assert.equal(r.txHash, REPLACEMENT_TX)
  assert.equal(r.token, sdk.predictToken(CREATOR, SALT))
  assert.ok(seen.includes('Waiting for confirmation'))
  assert.ok(seen.some((m) => m.startsWith('Transaction repriced')))
})

test('真实 waitForTransactionReceipt ⑥b：async onProgress 拒绝在无全局 unhandledRejection 监听的独立 Node 进程中不崩溃且正常返回回执', () => {
  const distUrl = new URL('../dist/index.js', import.meta.url).href
  const script = `
    import { launch, instantParams, PORTAL, CHAIN_ID, predictToken } from ${JSON.stringify(distUrl)};
    const CREATOR = '0x1111111111111111111111111111111111111111';
    const SALT = '0x' + '22'.repeat(32);
    const TX = '0x' + 'ab'.repeat(32);
    const POOL = '0x3333333333333333333333333333333333333333';
    const predicted = predictToken(CREATOR, SALT);
    const publicClient = {
      async getChainId() { return CHAIN_ID; },
      async readContract({ functionName }) {
        if (functionName === 'predictToken') return predicted;
        if (functionName === 'fees') return [2000000000000000n, 100, 2000, 0];
        throw new Error(functionName);
      },
      async simulateContract(req) { return { request: req, result: [predicted, POOL] }; },
      async waitForTransactionReceipt({ hash }) {
        return { transactionHash: hash, status: 'success', to: PORTAL, from: CREATOR };
      },
    };
    const walletClient = {
      account: { address: CREATOR, type: 'json-rpc' },
      async getChainId() { return CHAIN_ID; },
      async writeContract() { return TX; },
    };
    const res = await launch({
      publicClient,
      walletClient,
      params: instantParams({ name: 'AsyncTest', symbol: 'ASY' }),
      options: {
        salt: SALT,
        async onProgress(msg) {
          await Promise.resolve();
          throw new Error('async progress rejected: ' + msg);
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    console.log(res.txHash);
  `
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim()
  assert.equal(stdout, TX)
})

test('真实 waitForTransactionReceipt ⑦：等待回执超时抛 LaunchError，完整保留原 txHash、salt 与超时 cause', async () => {
  const chain = receiptScenarioChain({ scenario: 'timeout' })
  const baseClient = createPublicClient({ chain: sdk.robinhoodChain, transport: transportOf(chain), pollingInterval: 10 })
  // 仍执行真实 viem waitForTransactionReceipt，只是将测试超时缩至 80ms 以触发真实 WaitForTransactionReceiptTimeoutError
  const publicClient = baseClient.extend(() => ({
    waitForTransactionReceipt: (args) => viemWaitForTransactionReceipt(baseClient, { ...args, timeout: 80, pollingInterval: 10 }),
  }))
  const walletClient = createWalletClient({ account: CREATOR, chain: sdk.robinhoodChain, transport: transportOf(chain) })
  await assert.rejects(
    sdk.launch({ publicClient, walletClient, params: PARAMS, options: { salt: SALT } }),
    (e) => {
      assert.ok(e instanceof sdk.LaunchError)
      assert.equal(e.txHash, TX)
      assert.equal(e.salt, SALT)
      assert.equal(e.predictedToken, sdk.predictToken(CREATOR, SALT))
      assert.equal(e.phase, 'confirm')
      assert.ok(e.message.includes(TX) && e.message.includes(SALT))
      assert.equal(e.cause?.name, 'WaitForTransactionReceiptTimeoutError')
      return true
    },
  )
})

// ---------------------------------------------------------------- M-02：observe() 失败归因（真实 http transport）

const NVDA = getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC')
const QUOTE_POOL = getAddress('0x5000000000000000000000000000000000000500')
const BLOCK = 141_759_021n
// 主网 NVDA/WETH 0.05% 档在上面这个区块的真实读数（只读 eth_call 实测）
const L = 23708458831359063033626n
const SQRT = 263777618932904377412227176999n
const TICK = 24_056
const TWAP_TICK = 24_030
const quoteAbi = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)',
  'function token0() view returns (address)',
  'function liquidity() view returns (uint128)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives,uint160[] secondsPerLiquidityCumulativeX128s)',
  'function balanceOf(address) view returns (uint256)',
])
const OBSERVE_SELECTOR = toFunctionSelector('function observe(uint32[] secondsAgos)')
const OLD_DATA = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['OLD'] })

/** 127.0.0.1 上的 JSON-RPC 服务。handle(msg) 返回 {result} | {error} | {status, body?, json?} | {hang} | {destroy}。 */
async function startRpcServer(handle) {
  const requests = []
  const server = nodeHttp.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const msg = JSON.parse(body)
    requests.push(msg)
    const out = await handle(msg)
    if (out.destroy) return req.socket.destroy() // 节点断连
    if (out.hang) return // 一直不回，等客户端超时
    if (out.status) {
      if (out.json) {
        res.writeHead(out.status, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...out.json }))
      }
      res.writeHead(out.status, { 'content-type': 'text/plain' })
      return res.end(out.body ?? '')
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...('error' in out ? { error: out.error } : { result: out.result }) }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** 一个只有 0.05% 档 NVDA/WETH 池子的链；observe 的行为由参数决定。 */
function quoteChain({ chainId = sdk.CHAIN_ID, observe }) {
  return async ({ method, params }) => {
    if (method === 'eth_chainId') return { result: numberToHex(chainId) }
    if (method === 'eth_blockNumber') return { result: numberToHex(BLOCK) }
    if (method !== 'eth_call') return { error: { code: -32601, message: `the method ${method} does not exist/is not available` } }
    const [{ data }, block] = params
    assert.equal(block, numberToHex(BLOCK), '所有读数钉在同一个区块')
    const { functionName, args } = decodeFunctionData({ abi: quoteAbi, data })
    const ok = (result) => ({ result: encodeFunctionResult({ abi: quoteAbi, functionName, result }) })
    switch (functionName) {
      case 'getPool': return ok(args[2] === 500 ? QUOTE_POOL : sdk.ZERO)
      case 'liquidity': return ok(L)
      case 'slot0': return ok([SQRT, TICK, 7, 30_000, 30_000, 0, true])
      case 'token0': return ok(sdk.WETH)
      case 'balanceOf': return ok(492n * 10n ** 18n)
      case 'observe': return observe(args[0])
      default: return { error: { code: 3, message: 'execution reverted' } }
    }
  }
}
const observeOk = ([secondsAgo]) => {
  const start = 987_654_321n
  return { result: encodeFunctionResult({ abi: quoteAbi, functionName: 'observe', result: [[start, start + BigInt(TWAP_TICK) * BigInt(secondsAgo)], [0n, 0n]] }) }
}

async function withQuoteServer(observe, fn, { transport = () => ({}), chainId } = {}) {
  const server = await startRpcServer(quoteChain({ observe, chainId }))
  try {
    const client = createPublicClient({ transport: http(server.url, { retryCount: 0, timeout: 2_000, ...transport(server) }) })
    return await fn(client, server)
  } finally {
    await server.close()
  }
}

test('真实 http transport：正常路径 —— 主网实测读数下 activeWethDepth 与 magnitude 174000', async () => {
  await withQuoteServer(observeOk, async (client) => {
    const { magnitude, info } = await sdk.stockMagnitude(client, NVDA, { tiers: [500] })
    assert.equal(magnitude, 174_000)
    assert.equal(info.pool, QUOTE_POOL)
    assert.equal(info.activeWethDepth, 7121065224762127021900n)
    assert.equal(info.activeWethDepth, sdk.activeWethDepth({ liquidity: L, sqrtPriceX96: SQRT, wethIsToken0: true }))
    assert.equal(info.spotTick, TICK)
    assert.equal(info.twapTick, TWAP_TICK)
  }, { transport: () => ({}) })
})

const OLD_CONTRACT_REVERTS = [
  ['revert OLD（code 3 + Error(string) 数据）', () => ({ error: { code: 3, message: 'execution reverted: OLD', data: OLD_DATA } }), /reverted with "OLD"/],
  ['HTTP 500 但正文是 JSON-RPC revert OLD（兼容 viem 2.57+ RpcRequestError.status）', () => ({ status: 500, json: { error: { code: 3, message: 'execution reverted: OLD', data: OLD_DATA } } }), /reverted with "OLD"/],
]
for (const [name, observe, extra] of OLD_CONTRACT_REVERTS) {
  test(`真实 http transport：observe ${name} —— 按观测历史不够处理（给扩容 / 缩短窗口的出路）`, async () => {
    await withQuoteServer(observe, async (client) => {
      await assert.rejects(sdk.stockMagnitude(client, NVDA, { tiers: [500] }), (e) => {
        assert.match(e.message, /cannot report a 300s TWAP \(observation cardinality 30000\)/)
        assert.match(e.message, extra)
        assert.match(e.message, /increaseObservationCardinalityNext/)
        assert.match(e.message, /shorter twapSeconds/)
        assert.equal(sdk.isContractRevert(e.cause), true)
        return true
      })
    }, { transport: () => ({}) })
  })
}

const NON_OLD_CONTRACT_REVERTS = [
  ['revert 没有数据（code 3 无原因）', () => ({ error: { code: 3, message: 'execution reverted' } }), /observe\(\) reverted/],
  ['HTTP 500 JSON-RPC revert（无 OLD 原因）', () => ({ status: 500, json: { error: { code: 3, message: 'execution reverted' } } }), /observe\(\) reverted/],
]
for (const [name, observe, extra] of NON_OLD_CONTRACT_REVERTS) {
  test(`真实 http transport：observe ${name} —— 仍拒绝报价，但不误导性建议缩短 twapSeconds`, async () => {
    await withQuoteServer(observe, async (client) => {
      await assert.rejects(sdk.stockMagnitude(client, NVDA, { tiers: [500] }), (e) => {
        assert.match(e.message, /cannot report a 300s TWAP \(observation cardinality 30000\)/)
        assert.match(e.message, extra)
        assert.doesNotMatch(e.message, /increaseObservationCardinalityNext|shorter twapSeconds|oracle history does not cover/)
        assert.equal(sdk.isContractRevert(e.cause), true)
        return true
      })
    }, { transport: () => ({}) })
  })
}

const TRANSPORT_FAILURES = [
  ['HTTP 429（纯文本）', () => ({ status: 429, body: 'Too Many Requests' }), /HTTP 429/, 'HttpRequestError'],
  ['HTTP 429（JSON-RPC -32005 限流）', () => ({ status: 429, json: { error: { code: -32005, message: 'rate limit exceeded' } } }), /rate limit exceeded/, 'LimitExceededRpcError'],
  ['HTTP 500（纯文本，无 JSON-RPC revert 证据）', () => ({ status: 500, body: 'Internal Server Error' }), /HTTP 500/, 'HttpRequestError'],
  ['HTTP 500（JSON-RPC -32603 节点内部错误）', () => ({ status: 500, json: { error: { code: -32603, message: 'internal server error' } } }), /internal server error/, 'InternalRpcError'],
  ['HTTP 502', () => ({ status: 502, body: 'Bad Gateway' }), /HTTP 502/, 'HttpRequestError'],
  ['超时', () => ({ hang: true }), /timed out/i, 'TimeoutError'],
  ['节点断连（socket 被关）', () => ({ destroy: true }), /./, 'HttpRequestError'],
  ['-32603 request timed out（viem 会包成 ContractFunctionRevertedError）', () => ({ error: { code: -32603, message: 'request timed out' } }), /request timed out/, 'InternalRpcError'],
  ['-32000 header not found（节点状态问题）', () => ({ error: { code: -32000, message: 'header not found' } }), /header not found/, 'InvalidInputRpcError'],
]
for (const [name, observe, detail, errorName] of TRANSPORT_FAILURES) {
  test(`真实 http transport：observe ${name} —— 按 RPC 错误抛出，原错误在 cause 上，绝不建议缩短 / 关闭 TWAP`, async () => {
    await withQuoteServer(observe, async (client) => {
      await assert.rejects(sdk.stockMagnitude(client, NVDA, { tiers: [500] }), (e) => {
        assert.match(e.message, /RPC call observe\(\[300, 0\]\) failed before the pool could answer/)
        assert.match(e.message, /not a contract revert/)
        assert.match(e.message, detail)
        assert.doesNotMatch(e.message, /increaseObservationCardinalityNext|shorter twapSeconds|oracle history does not cover/)
        assert.ok(e.cause?.walk?.((x) => x.name === errorName), `cause 链上应有 ${errorName}`)
        assert.equal(sdk.isContractRevert(e.cause), false)
        return true
      })
    }, { transport: () => ({ timeout: 300 }) })
  })
}

test('真实 http transport：observe 时连接被拒（ECONNREFUSED）—— 按 RPC 错误抛出', async () => {
  const dead = await startRpcServer(() => ({ result: '0x' }))
  const deadUrl = dead.url
  await dead.close() // 这个端口现在没人听
  await withQuoteServer(observeOk, async (client) => {
    await assert.rejects(sdk.stockMagnitude(client, NVDA, { tiers: [500] }), (e) => {
      assert.match(e.message, /failed before the pool could answer/)
      assert.doesNotMatch(e.message, /increaseObservationCardinalityNext|shorter twapSeconds/)
      assert.ok(e.cause.walk((x) => x.code === 'ECONNREFUSED' || /ECONNREFUSED/.test(String(x.message))), '链底是 ECONNREFUSED')
      return true
    })
  }, {
    // 只有 observe 那一次请求被导到没人听的端口上，其余照常
    transport: (server) => ({
      fetchFn: (url, init) => fetch(String(init.body).includes(OBSERVE_SELECTOR.slice(2)) ? deadUrl : url, init),
    }),
  })
})

test('真实 http transport：readQuote 的链校验 —— client.chain 配错时一个请求都不发；节点报的链不对时只问了 eth_chainId', async () => {
  const server = await startRpcServer(quoteChain({ observe: observeOk }))
  try {
    const wrongConfig = createPublicClient({ chain: ethereum, transport: http(server.url, { retryCount: 0 }) })
    await assert.rejects(sdk.readQuote(wrongConfig, NVDA), /wrong chain: client\.chain is 1/)
    assert.equal(server.requests.length, 0)
  } finally {
    await server.close()
  }
  const other = await startRpcServer(quoteChain({ observe: observeOk, chainId: 1 }))
  try {
    const client = createPublicClient({ transport: http(other.url, { retryCount: 0 }) })
    await assert.rejects(sdk.stockMagnitude(client, NVDA), /connected to chain 1/)
    assert.deepEqual(other.requests.map((r) => r.method), ['eth_chainId'])
  } finally {
    await other.close()
  }
})
