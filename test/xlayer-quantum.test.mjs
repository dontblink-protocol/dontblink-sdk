// Public unit tests for X Layer (Chain ID 196) Quantum-Safe Builders & Competitor X-Ray.

import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, keccak256, stringToHex } from 'viem'

import {
  XLAYER_CHAIN_ID,
  XLAYER_CANONICAL_ADDRESSES_196,
  XLAYER_MAINNET196_V1_DEPLOYMENTS,
  XLAYER_MAINNET196_V2_DEPLOYMENTS,
  XLAYER_MAINNET196_CURVE60_DEPLOYMENTS,
  XLAYER_CURVE60_GRADUATION_OKB,
  XLAYER_CURVE60_TRADE_FEE_BPS,
  XLAYER_CURVE60_GRADUATION_FEE_BPS,
  XLAYER_TOKEN_ASSETS,
  XLAYER_OKLINK_VERIFY_API_URL,
  XLAYER_SOURCIFY_V2_VERIFY_BASE_URL,
  XLAYER_CLEAN_TOKEN_V2_COMPILER_VERSION,
  XLAYER_ML_DSA_65_PRECOMPILE,
  XLAYER_ML_DSA_65_PUBKEY_BYTES,
  XLAYER_ML_DSA_65_SIG_BYTES,
  XLAYER_XRAY_PROFILES,
  compareXLayerLaunchpads,
  computeXLayerQuantumCharterDigest,
  computeXLayerRotateBeneficiaryDigest,
  encodeMlDsa65PrecompileCalldata,
  encodeCleanTokenV2ConstructorArgs,
  sanitizeStandardJsonForOklink,
  verifyXLayerContractOnOklink,
  verifyXLayerContractOnSourcify,
  predictXLayerModeBTokenAddress,
  predictXLayerModeBV2TokenAddress,
  predictXLayerCurve60TokenAddress,
  mineXLayerVanitySalt,
  validateQuantumBirthCertificateV1,
  buildXLayerErc7572MetadataJson,
  buildXLayerAtomicGenesisLaunchTx,
  buildXLayerQuantumGenesisLaunchTx,
  buildXLayerSingleSidedQuantumCurveTx,
  buildXLayerCurve60CreateTx,
  buildXLayerCurve60BuyTx,
  buildXLayerCurve60SellTx,
  buildXLayerExecuteFlywheelTx,
  buildXLayerRotateBeneficiaryWithPqTx,
  xlayerGenesisBundleRouterV1Abi,
  xlayerGenesisBundleRouterV2Abi,
  xlayerQuantumBondingCurve60Abi,
  xlayerQuantumLpVaultV1Abi,
} from '../dist/index.js'

const CALLER = '0x40Cc97D493416bf5fBAc04202F08eF7Fc6A8a24B'
const ADDR_A = '0x1111111111111111111111111111111111111111'
const ADDR_B = '0x2222222222222222222222222222222222222222'
const ADDR_C = '0x3333333333333333333333333333333333333333'
const SALT_1 = keccak256(stringToHex('xlayer-public-test-salt'))
const PK_1952 = '0x' + 'aa'.repeat(XLAYER_ML_DSA_65_PUBKEY_BYTES)
const SIG_3309 = '0x' + 'bb'.repeat(XLAYER_ML_DSA_65_SIG_BYTES)
const E18 = 10n ** 18n

test('X Layer X-Ray comparison enforces maxTotalRakeBps and marks external venues read-only', () => {
  assert.equal(XLAYER_XRAY_PROFILES['dontblink-xlayer-native'].launchCapable, true)
  assert.equal(XLAYER_XRAY_PROFILES['xeno-xlayer'].launchCapable, false)
  assert.equal(XLAYER_XRAY_PROFILES['vect-xlayer'].launchCapable, false)
  assert.equal(XLAYER_XRAY_PROFILES['fadepad-xlayer'].launchCapable, false)

  const cmp = compareXLayerLaunchpads({ maxTotalRakeBps: 50 })
  assert.equal(cmp.recommended.venueId, 'dontblink-xlayer-native')
  assert.equal(cmp.passing.length, 1)
  assert.equal(cmp.blockedByRakeCap.length, 3)
})

test('Mode B attempt=0 address predictor, vanity miner, and ML-DSA-65 precompile payload encoding', () => {
  const initHash = keccak256(stringToHex('clean-token-init'))
  const pred = predictXLayerModeBTokenAddress({
    caller: CALLER,
    name: 'Quantum Genesis',
    symbol: 'QGEN',
    userSalt: SALT_1,
    tokenInitCodeHash: initHash,
  })
  assert.match(pred.predictedTokenAddress, /^0x[0-9a-fA-F]{40}$/)

  const mined = mineXLayerVanitySalt({
    caller: CALLER,
    name: 'Quantum Genesis',
    symbol: 'QGEN',
    tokenInitCodeHash: initHash,
    suffixHex: 'a',
    maxTries: 200,
  })
  assert.equal(mined.found, true)

  const digest = computeXLayerQuantumCharterDigest({
    chainId: XLAYER_CHAIN_ID,
    verifyingContract: XLAYER_MAINNET196_V1_DEPLOYMENTS.GenesisBundleRouter,
    name: 'Quantum Genesis',
    symbol: 'QGEN',
    quoteToken: XLAYER_CANONICAL_ADDRESSES_196.wokb,
    feeTier: 10_000,
    maxInsiderBps: 1500,
    salt: SALT_1,
  })
  const rotDigest = computeXLayerRotateBeneficiaryDigest({
    chainId: XLAYER_CHAIN_ID,
    vault: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
    tokenId: 101619n,
    newCreatorRecipient: ADDR_B,
    pqNonce: 0n,
    deadline: 1_893_456_000n,
  })
  assert.notEqual(digest, rotDigest)
  const payload = encodeMlDsa65PrecompileCalldata({ pqPubKey: PK_1952, pqSignature: SIG_3309, digest })
  assert.equal((payload.length - 2) / 2, 1952 + 3309 + 32)
})

test('Quantum launch, Flywheel, and PQ beneficiary rotation builders enforce non-zero slippage & supply conservation', () => {
  const lpToken = 240_000_000n * E18
  const lpQuote = 72n * E18
  const tx = buildXLayerQuantumGenesisLaunchTx({
    name: 'Quantum Genesis',
    symbol: 'QGEN',
    salt: SALT_1,
    inputQuoteToken: XLAYER_CANONICAL_ADDRESSES_196.wokb,
    payWithNativeOkb: true,
    feeTier: 10_000,
    lpQuoteAmount: lpQuote,
    lpTokenAmount: lpToken,
    amount0Min: (lpToken * 98n) / 100n,
    amount1Min: (lpQuote * 98n) / 100n,
    maxInsiderBps: 7600,
    requireOfficialGreenBadge: false,
    deadline: 1_893_456_000n,
    allocations: [
      { recipient: ADDR_A, amount: 110_000_000n * E18, lockUntilUnix: 0n, role: 'mm_inventory' },
      { recipient: ADDR_B, amount: 350_000_000n * E18, lockUntilUnix: 1_830_297_600n, role: 'treasury_reserve' },
      { recipient: ADDR_C, amount: 300_000_000n * E18, lockUntilUnix: 0n, role: 'ecosystem_vault' },
    ],
    pqPubKey: PK_1952,
    pqSignature: SIG_3309,
  })
  assert.equal(tx.chainId, 196)
  assert.equal(tx.value, lpQuote)
  assert.equal(decodeFunctionData({ abi: xlayerGenesisBundleRouterV1Abi, data: tx.data }).functionName, 'launchWithQuantumGenesisBundle')

  assert.throws(() =>
    buildXLayerAtomicGenesisLaunchTx({
      name: 'ZeroSlip',
      symbol: 'ZSL',
      salt: SALT_1,
      inputQuoteToken: XLAYER_CANONICAL_ADDRESSES_196.wokb,
      feeTier: 10_000,
      lpQuoteAmount: lpQuote,
      lpTokenAmount: lpToken,
      amount0Min: 0n,
      amount1Min: 1n,
      deadline: 1_893_456_000n,
    }),
  )

  const flyTx = buildXLayerExecuteFlywheelTx({
    vaultAddress: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
    tokenId: 101619n,
    minTokenBuybackOut: 1000n,
    deadline: 1_893_456_000n,
  })
  assert.equal(decodeFunctionData({ abi: xlayerQuantumLpVaultV1Abi, data: flyTx.data }).functionName, 'collectAndExecuteFlywheel')

  assert.throws(() =>
    buildXLayerExecuteFlywheelTx({
      vaultAddress: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
      tokenId: 101619n,
      minTokenBuybackOut: 0n,
      deadline: 1_893_456_000n,
    }),
  )

  const rotTx = buildXLayerRotateBeneficiaryWithPqTx({
    vaultAddress: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
    newCreatorRecipient: ADDR_B,
    deadline: 1_893_456_000n,
    pqPubKey: PK_1952,
    pqSignature: SIG_3309,
  })
  assert.equal(decodeFunctionData({ abi: xlayerQuantumLpVaultV1Abi, data: rotTx.data }).functionName, 'rotateCreatorBeneficiaryWithPQ')

  const cert = validateQuantumBirthCertificateV1({
    schema: 'dontblink.quantum-birth-certificate/v1',
    chainId: 196,
    token: ADDR_A,
    pool: ADDR_B,
    lpVault: ADDR_C,
    lpTokenId: '101619',
    feeTier: 10_000,
    quoteToken: XLAYER_CANONICAL_ADDRESSES_196.wokb,
    pqScheme: 'ML-DSA-65',
    pqPrecompile: XLAYER_ML_DSA_65_PRECOMPILE,
    pqPubKeyHash: SALT_1,
    charterDigest: SALT_1,
    lpVaultPqGuarded: true,
    buyTaxBps: 0,
    sellTaxBps: 0,
    insiderBps: 0,
    officialGreenBadge: true,
  })
  assert.equal(cert.valid, true)
})

test('X Layer V2 0-OKB Single-Sided 3-Tranche Curve, Hybrid Seeded LP, and Avatar/ERC-7572 Metadata builders', () => {
  assert.equal(XLAYER_MAINNET196_V2_DEPLOYMENTS.CleanTokenFactoryV2, '0xf51b06330aab7B847Db8AB66d950a9C619C7DE0B')
  assert.equal(XLAYER_MAINNET196_V2_DEPLOYMENTS.GenesisBundleRouterV2, '0xABb36c1BC1b7Ddac439E68D5FB68538A037671B7')

  // 1. 0-OKB principal 300-OKB-FDV ML-DSA-65 quantum curve launch with avatar & ERC-7572 metadata
  const zeroOkbTx = buildXLayerSingleSidedQuantumCurveTx({
    name: 'Quantum Fox',
    symbol: 'QFOX',
    salt: SALT_1,
    imageUrl: XLAYER_TOKEN_ASSETS.qv2.imageUrl,
    contractUri: XLAYER_TOKEN_ASSETS.qv2.contractURI,
    description: 'Quantum Fox 0-OKB 3-tranche curve',
    deadline: 1_893_456_000n,
    pqPubKey: PK_1952,
    pqSignature: SIG_3309,
  })
  assert.equal(zeroOkbTx.chainId, 196)
  assert.equal(zeroOkbTx.to, XLAYER_MAINNET196_V2_DEPLOYMENTS.GenesisBundleRouterV2)
  assert.equal(zeroOkbTx.value, 0n)
  const decZero = decodeFunctionData({ abi: xlayerGenesisBundleRouterV2Abi, data: zeroOkbTx.data })
  assert.equal(decZero.functionName, 'launchSingleSidedQuantumCurve')
  assert.equal(decZero.args[0].initialFdvQuoteWei, 300n * E18)
  assert.equal(decZero.args[0].lpQuoteAmount, 0n)
  assert.equal(decZero.args[0].meta.imageUrl, XLAYER_TOKEN_ASSETS.qv2.imageUrl)
  assert.equal(decZero.args[0].meta.contractURI, XLAYER_TOKEN_ASSETS.qv2.contractURI)

  // 2. Mason Hybrid 72 OKB bid cushion + 24% LP + timelocked treasury (whitelabel requireOfficialGreenBadge=false, QSHD default avatar)
  const hybridTx = buildXLayerSingleSidedQuantumCurveTx({
    name: 'Quantum Shield',
    symbol: 'QSHD',
    salt: SALT_1,
    lpQuoteAmount: 72n * E18,
    curveSupplyWei: 240_000_000n * E18,
    requireOfficialGreenBadge: false,
    maxInsiderBps: 0,
    deadline: 1_893_456_000n,
    allocations: [
      { recipient: ADDR_A, amount: 110_000_000n * E18, lockUntilUnix: 0n, role: 'mm_inventory' },
      { recipient: ADDR_B, amount: 350_000_000n * E18, lockUntilUnix: 1_830_297_600n, role: 'treasury_reserve' },
      { recipient: ADDR_C, amount: 300_000_000n * E18, lockUntilUnix: 0n, role: 'ecosystem_vault' },
    ],
    pqPubKey: PK_1952,
    pqSignature: SIG_3309,
  })
  assert.equal(hybridTx.value, 72n * E18)
  const decHybrid = decodeFunctionData({ abi: xlayerGenesisBundleRouterV2Abi, data: hybridTx.data })
  assert.equal(decHybrid.args[0].meta.imageUrl, XLAYER_TOKEN_ASSETS.qshd.imageUrl)

  // 3. Rejects zero-slippage initial buy and missing PQ signature when allowClassicalUnsealed is false
  assert.throws(() =>
    buildXLayerSingleSidedQuantumCurveTx({
      name: 'ZeroBuySlip',
      symbol: 'ZBS',
      salt: SALT_1,
      initialBuyQuoteAmount: 1n * E18,
      minInitialBuyTokensOut: 0n,
      deadline: 1_893_456_000n,
      pqPubKey: PK_1952,
      pqSignature: SIG_3309,
    }),
  )
  assert.throws(() =>
    buildXLayerSingleSidedQuantumCurveTx({
      name: 'MissingPQ',
      symbol: 'MPQ',
      salt: SALT_1,
      deadline: 1_893_456_000n,
    }),
  )

  // 4. V2 address predictor & ERC-7572 metadata JSON helper
  const v2Pred = predictXLayerModeBV2TokenAddress({
    caller: CALLER,
    name: 'Quantum Fox',
    symbol: 'QFOX',
    meta: { imageUrl: XLAYER_TOKEN_ASSETS.qv2.imageUrl, contractURI: XLAYER_TOKEN_ASSETS.qv2.contractURI, description: 'test' },
    userSalt: SALT_1,
    tokenInitCodeHash: keccak256(stringToHex('clean-token-v2-init')),
  })
  assert.match(v2Pred.predictedTokenAddress, /^0x[0-9a-fA-F]{40}$/)

  const metaJson = buildXLayerErc7572MetadataJson({
    name: 'Quantum Shield',
    symbol: 'QSHD',
    description: 'Quantum Shield on X Layer',
    imageUrl: XLAYER_TOKEN_ASSETS.qshd.imageUrl,
    website: 'https://dontblink.community',
    twitter: 'https://x.com/dontblink_cto?s=11',
  })
  assert.equal(metaJson.image, XLAYER_TOKEN_ASSETS.qshd.imageUrl)
  assert.equal(metaJson.external_link, 'https://dontblink.community')
  assert.equal(metaJson.launchpadUrl, 'https://dontblink.community')
  assert.equal(metaJson.twitter, 'https://x.com/dontblink_cto?s=11')
  assert.equal(metaJson.x, 'https://x.com/dontblink_cto?s=11')
  assert.equal(metaJson.links.twitter, 'https://x.com/dontblink_cto?s=11')
})

test('X Layer OKLink + Sourcify verification helpers encode CleanTokenV2 args, sanitize WAF files, and poll via POST', async () => {
  assert.equal(
    XLAYER_OKLINK_VERIFY_API_URL,
    'https://www.oklink.com/api/v5/explorer/contract/verify-source-code-plugin/XLAYER',
  )
  assert.equal(XLAYER_SOURCIFY_V2_VERIFY_BASE_URL, 'https://sourcify.dev/server/v2/verify/196')
  assert.equal(XLAYER_CLEAN_TOKEN_V2_COMPILER_VERSION, 'v0.8.26+commit.8a97fa7a')

  const encoded = encodeCleanTokenV2ConstructorArgs({
    name: 'Quantum Fox',
    symbol: 'QFOX',
    imageUrl: XLAYER_TOKEN_ASSETS.qv2.imageUrl,
    contractURI: XLAYER_TOKEN_ASSETS.qv2.contractURI,
    description: 'Quantum Fox on X Layer',
  })
  assert.match(encoded.hex, /^0x[0-9a-f]+$/)
  assert.equal(encoded.hexNoPrefix, encoded.hex.slice(2))
  assert.ok(encoded.hexNoPrefix.includes(XLAYER_MAINNET196_V2_DEPLOYMENTS.GenesisBundleRouterV2.slice(2).toLowerCase()))

  const sanitized = sanitizeStandardJsonForOklink({
    language: 'Solidity',
    sources: {
      'src/CleanTokenFactoryV2.sol': { content: 'contract CleanTokenV2 {}' },
      '@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol': { content: 'import "../Strings.sol";' },
      '@openzeppelin/contracts/utils/Strings.sol': { content: 'library Strings {}' },
      '@openzeppelin/contracts/utils/Bytes.sol': { content: 'library Bytes {}' },
      '@openzeppelin/contracts/utils/math/SignedMath.sol': { content: 'library SignedMath {}' },
    },
    settings: { evmVersion: 'cancun', optimizer: { enabled: true, runs: 20 }, viaIR: true },
  })
  assert.equal('@openzeppelin/contracts/utils/Strings.sol' in sanitized.sources, false)
  assert.equal('@openzeppelin/contracts/utils/Bytes.sol' in sanitized.sources, false)
  assert.equal('@openzeppelin/contracts/utils/math/SignedMath.sol' in sanitized.sources, false)
  assert.ok(
    sanitized.sources['@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol'].content.includes(
      'toTypedDataHash',
    ),
  )

  // Mock OKLink submit + POST checkverifystatus polling
  const calls = []
  const mockOklinkFetch = async (url, init) => {
    calls.push({ url, method: init.method, body: String(init.body) })
    if (String(init.body).includes('action=verifysourcecode')) {
      return {
        status: 200,
        text: async () => JSON.stringify({ status: '1', message: 'ok', result: XLAYER_MAINNET196_V2_DEPLOYMENTS.liveV2ProofTokenQfox.toLowerCase() }),
      }
    }
    return {
      status: 200,
      json: async () => ({ status: '1', message: 'OK', result: 'Pass - Verified' }),
    }
  }
  const okRes = await verifyXLayerContractOnOklink({
    contractAddress: XLAYER_MAINNET196_V2_DEPLOYMENTS.liveV2ProofTokenQfox,
    contractName: 'src/CleanTokenFactoryV2.sol:CleanTokenV2',
    sourceCode: sanitized,
    constructorArgsHex: encoded.hex,
    pollIntervalMs: 0,
    fetchImpl: mockOklinkFetch,
  })
  assert.equal(okRes.verified, true)
  assert.equal(okRes.status, 'Pass - Verified')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[1].method, 'POST')
  assert.ok(calls[0].body.includes('constructorArguements=' + encoded.hexNoPrefix))
  assert.ok(calls[1].body.includes('action=checkverifystatus'))

  // Mock Sourcify v2 verify + poll -> exact_match
  let sCount = 0
  const mockSourcifyFetch = async () => {
    sCount += 1
    if (sCount === 1) {
      return { ok: true, status: 202, json: async () => ({ verificationId: 'vid-123' }) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ isJobCompleted: true, contract: { match: 'exact_match', matchId: '64507354' } }),
    }
  }
  const sRes = await verifyXLayerContractOnSourcify({
    contractAddress: XLAYER_MAINNET196_V2_DEPLOYMENTS.liveV2ProofTokenQfox,
    contractIdentifier: 'src/CleanTokenFactoryV2.sol:CleanTokenV2',
    stdJsonInput: sanitized,
    pollIntervalMs: 0,
    fetchImpl: mockSourcifyFetch,
  })
  assert.equal(sRes.verified, true)
  assert.equal(sRes.match, 'exact_match')
  assert.equal(sRes.matchId, '64507354')
})

test('X Layer QuantumBondingCurve60 (60-OKB inner curve) constants, predictor, and create/buy/sell unsigned builders', () => {
  assert.equal(XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60, '0xeD13220d404Df9CC1964c6D6BA8ebfE3D865cD4E')
  assert.equal(XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.liveCurve60TokenQ60, '0x7d85C6721f8865151E4644Dfb07494feC291F204')
  assert.equal(XLAYER_CURVE60_GRADUATION_OKB, 60n * E18)
  assert.equal(XLAYER_CURVE60_TRADE_FEE_BPS, 100)
  assert.equal(XLAYER_CURVE60_GRADUATION_FEE_BPS, 0)
  assert.ok(XLAYER_TOKEN_ASSETS.q60.imageUrl.endsWith('/qcurve60-avatar.png'))
  assert.ok(XLAYER_TOKEN_ASSETS.q60.contractURI.endsWith('/qcurve60-metadata.json'))

  const pred = predictXLayerCurve60TokenAddress({
    caller: CALLER,
    name: 'Quantum Ignition',
    symbol: 'Q60',
    meta: {
      imageUrl: XLAYER_TOKEN_ASSETS.q60.imageUrl,
      contractURI: XLAYER_TOKEN_ASSETS.q60.contractURI,
      description: 'Q60 curve token',
    },
    userSalt: SALT_1,
    tokenInitCodeHash: keccak256(stringToHex('q60-init')),
  })
  assert.match(pred.predictedTokenAddress, /^0x[0-9a-fA-F]{40}$/)

  const createTx = buildXLayerCurve60CreateTx({
    name: 'Quantum Ignition',
    symbol: 'Q60',
    salt: SALT_1,
    creatorFeeRecipient: CALLER,
    requireQuantumSeal: true,
    pqPubKey: PK_1952,
    pqSignature: SIG_3309,
  })
  assert.equal(createTx.to, XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60)
  assert.equal(createTx.value, 0n)
  const decCreate = decodeFunctionData({ abi: xlayerQuantumBondingCurve60Abi, data: createTx.data })
  assert.equal(decCreate.functionName, 'createCurveToken')
  assert.equal(decCreate.args[0].meta.imageUrl, XLAYER_TOKEN_ASSETS.q60.imageUrl)
  assert.equal(decCreate.args[0].requireQuantumSeal, true)

  const buyTx = buildXLayerCurve60BuyTx({
    token: XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.liveCurve60TokenQ60,
    okbInWei: 500_000_000_000_000n,
    minTokensOut: 20_000n * E18,
    recipient: CALLER,
  })
  assert.equal(buyTx.to, XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60)
  assert.equal(buyTx.value, 500_000_000_000_000n)
  assert.equal(decodeFunctionData({ abi: xlayerQuantumBondingCurve60Abi, data: buyTx.data }).functionName, 'buy')

  const sellTx = buildXLayerCurve60SellTx({
    token: XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.liveCurve60TokenQ60,
    tokensInWei: 10_000n * E18,
    minOkbOut: 100_000_000_000_000n,
    recipient: CALLER,
  })
  assert.equal(sellTx.to, XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60)
  assert.equal(sellTx.value, 0n)
  assert.equal(decodeFunctionData({ abi: xlayerQuantumBondingCurve60Abi, data: sellTx.data }).functionName, 'sell')

  // Rejects zero-slippage buy, sell, and initial buy
  assert.throws(() =>
    buildXLayerCurve60BuyTx({
      token: XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.liveCurve60TokenQ60,
      okbInWei: E18,
      minTokensOut: 0n,
    }),
  )
  assert.throws(() =>
    buildXLayerCurve60SellTx({
      token: XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.liveCurve60TokenQ60,
      tokensInWei: E18,
      minOkbOut: 0n,
    }),
  )
  assert.throws(() =>
    buildXLayerCurve60CreateTx({
      name: 'ZeroSlip',
      symbol: 'ZS',
      salt: SALT_1,
      initialBuyOkbWei: E18,
      minInitialTokensOut: 0n,
      requireQuantumSeal: false,
    }),
  )
})
