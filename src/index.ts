// @dontblink/sdk —— 从代码里发币。
//
// **你自己签名，我们不碰你的钥匙。** 这个包做的是把交易构造对：正确的模式参数、
// 挖靓号盐、股票计价那个算错也不报错的 tick。签名和广播用你自己的 viem WalletClient。
//
// 这不是「一个 HTTP 请求发币」那种托管式 API。我们整套东西的卖点是可验证、
// 不用信任我们（LP 锁死在字节码里、账本无许可、攻击复盘公开）——
// 替用户签名会突然多出一个「你得信我们不乱来」的环节。

import {
  encodeFunctionData,
  getAddress,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem'
import {
  CHAIN_ID,
  PORTAL,
  portalAbi,
  predictToken,
  mineVanitySalt,
  verifyOnChain,
  isBytes32Hex,
  robinhoodChain,
  VANITY_SUFFIX,
  type LaunchParams,
} from './core.js'

export * from './core.js'
export * from './params.js'
export * from './stock.js'

export type LaunchResult = {
  /** 新币地址。 */
  token: Address
  /** Uniswap V3 池子。内盘（Curve）模式毕业前是零地址。 */
  pool: Address
  /** 最终上链成交的交易哈希（若钱包对同一发币交易做了加速，此处为加速后的新哈希）。 */
  txHash: Hash
  /** 用的盐 —— 存下来，出问题时能复现这次发行。 */
  salt: Hash
  /** 有没有拿到靓号后缀。挖不到会退回随机盐，这里就是 false。 */
  vanity: boolean
}

export type LaunchErrorPhase = 'confirm'

/**
 * 交易已广播，但在等待或校验回执阶段失败时抛出的结构化错误。
 *
 * 调用方可以直接从错误对象读取已广播的 `txHash`、替换成交的 `replacementHash`（如有）、
 * `salt` 与 `predictedToken` 去核对链上状态，避免在超时、断连或替换后盲目重复提交。
 */
export class LaunchError extends Error {
  /** 最初签名并广播的交易哈希。 */
  readonly txHash: Hash
  /** 交易被加速 / 取消 / 替换时，实际落块的替换交易哈希。 */
  readonly replacementHash?: Hash
  /** 本次发行使用的盐。 */
  readonly salt: Hash
  /** 推导并经模拟核对的代币地址。 */
  readonly predictedToken: Address
  /** 失败所处的阶段。 */
  readonly phase: LaunchErrorPhase

  constructor(
    message: string,
    info: {
      txHash: Hash
      replacementHash?: Hash
      salt: Hash
      predictedToken: Address
      phase: LaunchErrorPhase
      cause?: unknown
    },
  ) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined)
    this.name = 'LaunchError'
    this.txHash = info.txHash
    if (info.replacementHash !== undefined) this.replacementHash = info.replacementHash
    this.salt = info.salt
    this.predictedToken = info.predictedToken
    this.phase = info.phase
  }
}

export type LaunchOptions = {
  /** 自己指定盐则不挖。必须是 32 字节 hex（`0x` + 64 位），空串或长度不对直接拒绝。 */
  salt?: Hash
  /** 靓号后缀，默认 `dbdb`。每多一位期望次数乘 16。 */
  vanitySuffix?: string
  /** 挖盐预算，默认 15s。用完退回随机盐，**不会**因此发不出币。 */
  vanityBudgetMs?: number
  /**
   * 发之前拿本地算的地址去链上 `predictToken` 再问一次，默认 **true**。
   * 关掉它省一次 RPC 往返，但也就失去了「本地推导和合约不一致」这条防线 ——
   * 那种错误的表现是币发到了另一个地址上，而钱已经花了。
   */
  verify?: boolean
  /**
   * 愿意付的发行费上限（wei）。链上读到的发行费超过它，就在签名之前拒绝。
   *
   * 发行费是每次调用时从 Portal 现读的，而 Portal 是可升级代理 —— 费率可能突变，
   * RPC 也可能出错或作恶。设了上限，最坏情况是一次报错，而不是签出一笔远超预期的 ETH。
   */
  maxLaunchFee?: bigint
  onProgress?: (msg: string) => void
}

/**
 * 发一枚币。
 *
 * ```ts
 * import { createPublicClient, createWalletClient, http } from 'viem'
 * import { privateKeyToAccount } from 'viem/accounts'
 * import { launch, instantParams, robinhoodChain } from '@dontblink/sdk'
 *
 * const account = privateKeyToAccount(process.env.PK as `0x${string}`)
 * const publicClient = createPublicClient({ chain: robinhoodChain, transport: http(RPC) })
 * const walletClient = createWalletClient({ account, chain: robinhoodChain, transport: http(RPC) })
 *
 * const { token, pool } = await launch({
 *   publicClient, walletClient,
 *   params: instantParams({ name: 'My Token', symbol: 'MTK' }),
 * })
 * ```
 *
 * client 没设 `chain` 时，模拟与签名会显式带上 {@link robinhoodChain}；设了别的链（`chain.id !== 4663`）
 * 则在任何 RPC 之前拒绝 —— 否则本地私钥账户会按 `client.chain.id` 签出另一条链的交易。
 */
export async function launch(args: {
  publicClient: PublicClient
  walletClient: WalletClient
  params: LaunchParams
  options?: LaunchOptions
}): Promise<LaunchResult> {
  const { publicClient, walletClient, params } = args
  const o = args.options ?? {}
  const say = o.onProgress ?? (() => {})

  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account — pass one when you create it')
  const creator = getAddress(account.address)

  // 0) 入口校验：版本、费用上限与盐的形状、两个客户端都在 Robinhood Chain 上 —— 全在挖盐和签名之前。
  //    地址推导（TOKEN_IMPL_V1）和下面的检查都只对 version 1 成立。
  if (params.version !== 1) {
    throw new Error(`params.version must be 1, got ${params.version} — this SDK only builds version-1 launches`)
  }
  if (o.maxLaunchFee !== undefined && (typeof o.maxLaunchFee !== 'bigint' || o.maxLaunchFee < 0n)) {
    throw new Error('maxLaunchFee must be a non-negative bigint in wei (e.g. parseEther("0.01"))')
  }
  if (o.salt !== undefined && !isBytes32Hex(o.salt)) {
    const got = typeof o.salt === 'string' ? JSON.stringify(o.salt) : `${typeof o.salt} ${String(o.salt)}`
    throw new Error(
      `options.salt must be a 32-byte hex string (0x followed by 64 hex characters), got ${got} — omit it to mine one`,
    )
  }
  // client 上配置的链先同步核一遍（不花一次 RPC）：viem 签名时按 client.chain.id 定 chainId，
  // 配错了链而 transport 指着 4663 时，下面的 getChainId() 会放行，签出来的却是另一条链的交易。
  for (const [label, client] of [['publicClient', publicClient], ['walletClient', walletClient]] as const) {
    if (client.chain && client.chain.id !== CHAIN_ID) {
      throw new Error(
        `wrong chain: ${label}.chain is ${client.chain.id} — dontblink launches only on Robinhood Chain (${CHAIN_ID}). ` +
          `Create the client with chain: robinhoodChain.`,
      )
    }
  }
  const [publicChainId, walletChainId] = await Promise.all([publicClient.getChainId(), walletClient.getChainId()])
  if (publicChainId !== CHAIN_ID || walletChainId !== CHAIN_ID) {
    throw new Error(
      `wrong chain: publicClient is on ${publicChainId}, walletClient on ${walletChainId} — ` +
        `dontblink launches only on Robinhood Chain (${CHAIN_ID})`,
    )
  }
  // 模拟和签名都显式带上链：JSON-RPC / 浏览器钱包账户在 client 没有 chain 时，viem 的 writeContract
  // 会直接抛 ChainNotFoundError。上面已经保证这三者的 id 都是 4663。
  const chain = walletClient.chain ?? publicClient.chain ?? robinhoodChain

  // 1) 盐
  let salt = o.salt
  let vanity = false
  let predicted: Address
  if (salt !== undefined) {
    predicted = predictToken(creator, salt)
  } else {
    say(`Mining a …${o.vanitySuffix ?? VANITY_SUFFIX} address`)
    const mined = mineVanitySalt(creator, {
      suffix: o.vanitySuffix,
      budgetMs: o.vanityBudgetMs,
      onProgress: (n) => say(`  ${(n / 1000).toFixed(0)}k tries…`),
    })
    salt = mined.salt
    predicted = mined.address
    vanity = mined.vanity
    if (!vanity) say('  budget spent — falling back to a random salt (launch still works)')
  }

  // 2) 自证：本地推导和合约必须一致，否则币会发到别的地址上
  if (o.verify !== false) {
    say('Verifying the predicted address against the contract')
    await verifyOnChain(publicClient, creator, salt, predicted)
  }

  // 3) 发行费 —— **只发这一笔，一分不多**。
  //    多付的部分合约会原路退回（不会变成首买），所以别指望用 value 做首买。
  const fees = (await publicClient.readContract({
    address: PORTAL,
    abi: portalAbi,
    functionName: 'fees',
  })) as readonly [bigint, number, number, number]
  const value = fees[0]
  if (o.maxLaunchFee !== undefined && value > o.maxLaunchFee) {
    throw new Error(
      `launch fee ${value} wei exceeds maxLaunchFee ${o.maxLaunchFee} wei — refusing to sign. ` +
        `The fee is read live from the Portal (an upgradeable proxy); check it before raising the cap.`,
    )
  }

  // 4) 先模拟。参数错了要在这里炸，而不是花完 gas 才发现。
  say('Simulating')
  const { request, result } = await publicClient.simulateContract({
    address: PORTAL,
    abi: portalAbi,
    functionName: 'launch',
    args: [params, salt],
    account: creator,
    value,
    chain,
  })
  const [token, pool] = result as unknown as [Address, Address]
  // 模拟出来的币必须就是上面推导（并在链上核过）的地址 —— 对不上就不签。
  if (getAddress(token) !== getAddress(predicted)) {
    throw new Error(`simulation returned token ${token}, expected ${predicted} — refusing to sign`)
  }

  // 5) 签名 + 广播 —— 用**你的**钱包
  const expectedToken = getAddress(token)
  const expectedPool = getAddress(pool)
  const expectedPortal = getAddress(PORTAL)
  const expectedData: Hex = encodeFunctionData({
    abi: portalAbi,
    functionName: 'launch',
    args: [params, salt],
  })

  say('Signing')
  const txHash = await walletClient.writeContract({ ...request, account, chain })

  // 交易已广播：后续的日志回调必须隔离，绝不能因用户 onProgress 抛错跳过回执等待或丢掉 txHash。
  const safeSay = (msg: string) => {
    try {
      say(msg)
    } catch {
      // ignore user progress callback errors after broadcast
    }
  }
  safeSay('Waiting for confirmation')

  type ReplacementEvent = {
    reason: 'cancelled' | 'replaced' | 'repriced'
    transaction?: {
      hash?: Hash
      to?: Address | null
      from?: Address | null
      input?: Hex
      value?: bigint
    }
  }
  let replaced: ReplacementEvent | undefined
  let receipt: Awaited<ReturnType<PublicClient['waitForTransactionReceipt']>>
  try {
    receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      onReplaced: (info) => {
        replaced = info as ReplacementEvent
        if (info.reason === 'repriced' && info.transaction?.hash) {
          safeSay(`Transaction repriced (${info.transaction.hash}) — waiting for confirmation`)
        }
      },
    })
  } catch (cause) {
    const replacementHash =
      replaced?.transaction?.hash && replaced.transaction.hash.toLowerCase() !== txHash.toLowerCase()
        ? replaced.transaction.hash
        : undefined
    throw new LaunchError(
      `launch transaction ${txHash} was broadcast (salt: ${salt}, predicted token: ${expectedToken}), ` +
        `but waiting for its receipt failed: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        `Check this transaction on-chain before retrying to avoid submitting a duplicate launch.`,
      { txHash, replacementHash, salt, predictedToken: expectedToken, phase: 'confirm', cause },
    )
  }

  const finalTxHash = receipt.transactionHash
  const isDifferentHash = finalTxHash.toLowerCase() !== txHash.toLowerCase()
  const replacementHash = isDifferentHash ? finalTxHash : undefined

  // 1. 被打包 ≠ 成功。revert 的交易也有回执，不检查就会把一枚不存在的币当结果返回。
  if (receipt.status !== 'success') {
    const txNote = replacementHash
      ? `launch transaction ${txHash} (replaced by ${replacementHash})`
      : `launch transaction ${txHash}`
    throw new LaunchError(
      `${txNote} was mined but reverted (status: ${receipt.status}, salt: ${salt}) — no token was launched. ` +
        `A reverted transaction transfers no ETH; only the gas was spent.`,
      { txHash, replacementHash, salt, predictedToken: expectedToken, phase: 'confirm' },
    )
  }

  // 2. 钱包取消交易（如 0 ETH 自转成功）—— 绝不能把预先模拟的地址当成发币成功返回。
  if (replaced?.reason === 'cancelled') {
    throw new LaunchError(
      `launch transaction ${txHash} was cancelled by replacement transaction ${finalTxHash} (salt: ${salt}) — ` +
        `no token was launched.`,
      { txHash, replacementHash: finalTxHash, salt, predictedToken: expectedToken, phase: 'confirm' },
    )
  }

  const receiptToMatches = receipt.to != null && getAddress(receipt.to) === expectedPortal
  const receiptFromMatches = receipt.from == null || getAddress(receipt.from) === creator

  // 3. 若发生了同 nonce 替换（replaced / repriced），校验最终成交的确实是同一笔发币交易。
  if (replaced) {
    const rtx = replaced.transaction
    const txToMatches = rtx?.to != null && getAddress(rtx.to) === expectedPortal
    const txFromMatches = rtx?.from == null || getAddress(rtx.from) === creator
    const txInputMatches = typeof rtx?.input === 'string' && rtx.input.toLowerCase() === expectedData.toLowerCase()
    const txValueMatches = rtx?.value === value

    let isSameLaunch =
      receiptToMatches && receiptFromMatches && txToMatches && txFromMatches && txInputMatches && txValueMatches

    const hasExplicitConflict =
      !receiptToMatches ||
      !receiptFromMatches ||
      (rtx?.to !== undefined && !txToMatches) ||
      (rtx?.from !== undefined && !txFromMatches) ||
      (rtx?.input !== undefined && !txInputMatches) ||
      (rtx?.value !== undefined && !txValueMatches)

    if (!isSameLaunch && !hasExplicitConflict) {
      try {
        const launchRecord = (await publicClient.readContract({
          address: PORTAL,
          abi: portalAbi,
          functionName: 'launches',
          args: [expectedToken],
        })) as readonly [Address, Address, Address, bigint, bigint, number, number, number, bigint, number, boolean]
        const [launchCreator, , , , , , , , , , exists] = launchRecord
        isSameLaunch = exists === true && getAddress(launchCreator) === creator
      } catch {
        isSameLaunch = false
      }
    }

    if (!isSameLaunch) {
      throw new LaunchError(
        `launch transaction ${txHash} was ${replaced.reason} by a different transaction ${finalTxHash} ` +
          `(not this Portal.launch call, salt: ${salt}) — no token was launched by this request.`,
        { txHash, replacementHash: finalTxHash, salt, predictedToken: expectedToken, phase: 'confirm' },
      )
    }
  } else {
    // 4. 未触发替换事件时的基本一致性校验：哈希、目标合约与发送方必须一致。
    if (isDifferentHash) {
      throw new LaunchError(
        `receipt hash ${finalTxHash} does not match broadcast launch transaction ${txHash} (salt: ${salt}) ` +
          `without a verified replacement — refusing to report success.`,
        { txHash, replacementHash: finalTxHash, salt, predictedToken: expectedToken, phase: 'confirm' },
      )
    }
    if (!receiptToMatches || !receiptFromMatches) {
      throw new LaunchError(
        `launch transaction ${txHash} receipt target/sender mismatch (expected to=${expectedPortal}, from=${creator}; ` +
          `got to=${receipt.to ?? 'null'}, from=${receipt.from ?? 'null'}, salt: ${salt}) — refusing to report success.`,
        { txHash, salt, predictedToken: expectedToken, phase: 'confirm' },
      )
    }
  }

  return { token: expectedToken, pool: expectedPool, txHash: finalTxHash, salt, vanity }
}
