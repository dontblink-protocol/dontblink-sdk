// X Layer (Chain ID 196) Quantum-Safe Native Launchpad Builders & Competitor X-Ray (`src/xlayer.ts`).
//
// Zero private keys, zero runtime dependencies (viem + ES2022 only).
// Integrates with X Layer Mainnet (Chain ID 196) live-deployed `xlayer-launchpad-contracts-v1`:
//   - Native X Layer NIST FIPS-204 ML-DSA-65 precompile (`0x786C617965720000000000000000000000000100`)
//   - Native X Layer NIST FIPS-205 SLH-DSA-SHA2-128s precompile (`0x786C617965720000000000000000000000000101`)
//   - Zero-tax CleanToken + permanent QuantumLpVault with 0.50% auto buyback-and-burn Flywheel
//   - Strictly non-zero slippage protection (`amount0Min`, `amount1Min`, `minTokenBuybackOut`)
//   - Read-only X-Ray fee & risk comparator for X Layer venues (`xeno-xlayer`, `vect-xlayer`, `fadepad-xlayer`)

import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  stringToHex,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { isBytes32Hex, ZERO } from './core.js'

// ---------------------------------------------------------------- Constants

export const XLAYER_CHAIN_ID = 196 as const
export const XLAYER_TESTNET_CHAIN_ID = 1952 as const
export const XLAYER_CAIP2 = 'eip155:196' as const
export const XLAYER_RPC_URL = 'https://rpc.xlayer.tech' as const
export const XLAYER_TESTNET_RPC_URL = 'https://testrpc.xlayer.tech' as const

export const XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n
export const XLAYER_ZERO_BYTES32 =
  '0x0000000000000000000000000000000000000000000000000000000000000000' as Hash

export const XLAYER_ML_DSA_65_PRECOMPILE = '0x786C617965720000000000000000000000000100' as Address
export const XLAYER_SLH_DSA_128S_PRECOMPILE = '0x786C617965720000000000000000000000000101' as Address
export const XLAYER_ML_DSA_65_PUBKEY_BYTES = 1_952 as const
export const XLAYER_ML_DSA_65_SIG_BYTES = 3_309 as const
export const XLAYER_SLH_DSA_PUBKEY_BYTES = 32 as const
export const XLAYER_SLH_DSA_SIG_BYTES = 7_856 as const

/** Verified X Layer Mainnet (Chain ID 196) Uniswap V3 fee tiers (`2500` is disabled on X Layer). */
export const XLAYER_VALID_V3_FEE_TIERS = Object.freeze([100, 500, 3_000, 10_000] as const)
export type XLayerV3FeeTier = (typeof XLAYER_VALID_V3_FEE_TIERS)[number]

export const XLAYER_TICK_SPACINGS: Readonly<Record<XLayerV3FeeTier, number>> = Object.freeze({
  100: 1,
  500: 10,
  3000: 60,
  10000: 200,
})

/** Verified canonical X Layer Mainnet (Chain ID 196) DEX, quote asset, and PQC precompile addresses. */
export const XLAYER_CANONICAL_ADDRESSES_196 = Object.freeze({
  chainId: XLAYER_CHAIN_ID,
  create2Deployer: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as Address,
  uniswapV3Factory: '0x4B2ab38DBF28D31D467aA8993f6c2585981D6804' as Address,
  nonfungiblePositionManager: '0x315e413A11AB0df498eF83873012430ca36638Ae' as Address,
  swapRouter02: '0x4f0C28f5926AFDA16bf2506D5D9e57Ea190f9bcA' as Address,
  quoterV2: '0xD1b797D92d87B688193A2B976eFc8D577D204343' as Address,
  wokb: '0xe538905cf8410324e03A5A23C1c177a474D59b2b' as Address,
  usdcBridged: '0x74b7F16337b8972027F6196A17a631aC6dE26d22' as Address,
  usdcNative: '0xb6ceceab302e2e4948951ee7843fc24e92933061' as Address,
  usdt: '0x1e4a5963abfd975d8c9021ce480b42188849d41d' as Address,
  mlDsa65Precompile: XLAYER_ML_DSA_65_PRECOMPILE,
  slhDsaSha2128sPrecompile: XLAYER_SLH_DSA_128S_PRECOMPILE,
})

/** Live deployed deterministic CREATE2 addresses on X Layer Mainnet (Chain ID 196). */
export const XLAYER_MAINNET196_V1_DEPLOYMENTS = Object.freeze({
  chainId: XLAYER_CHAIN_ID,
  create2Deployer: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as Address,
  CleanTokenFactory: '0x6e1dD3DfF3f20cE1264357b1e699b433bB559cF7' as Address,
  QuantumVerifier: '0x60c7EfEf0d104C762979E902d17F6DED31799CDc' as Address,
  QuantumLpVault: '0xC9eDB54BB439E42804242CF5bA2095BdBaFB71dd' as Address,
  TokenTimelock: '0x1825347142D953789221A932948d2AB52Fa9841f' as Address,
  SaleEscrow: '0xBF949Fc0533676155c1544D483Fd1aC078d61ffC' as Address,
  IdoHub: '0x854D556798A42bd1ef406D4c0C1D059381C7d45A' as Address,
  PoolLauncher: '0xd5db22ad96dEeE6E23817f29D5aE7d0761a7845a' as Address,
  GenesisBundleRouter: '0x8015F4DbDF7a104D1425D89AD1663D61Ec98b37d' as Address,
})

export const QUANTUM_CHARTER_TYPEHASH = keccak256(
  stringToHex(
    'QuantumLaunchCharter(uint256 chainId,address verifyingContract,bytes32 tokenNameHash,bytes32 tokenSymbolHash,address quoteToken,uint24 feeTier,uint16 maxInsiderBps,bytes32 salt)',
  ),
)

export const PQ_ROTATE_BENEFICIARY_TYPEHASH = keccak256(
  stringToHex(
    'QuantumLpVaultRotateBeneficiary(uint256 chainId,address vault,uint256 tokenId,address newCreatorRecipient,uint256 pqNonce,uint256 deadline)',
  ),
)

// ---------------------------------------------------------------- ABIs

export const xlayerGenesisBundleRouterV1Abi = parseAbi([
  'function predictBundleCandidateToken(address caller,string name,string symbol,bytes32 userSalt,uint256 attempt) view returns (address)',
  'function launchWithAtomicGenesisBundle((string name,string symbol,bytes32 salt,address inputQuoteToken,uint24 feeTier,uint160 initialSqrtPriceX96,int24 tickLower,int24 tickUpper,uint256 lpQuoteAmount,uint256 lpTokenAmount,uint256 amount0Min,uint256 amount1Min,uint256 genesisBuyQuoteAmount,uint256 minGenesisBuyTokensOut,uint256 maxPriceRecoveryQuoteSpend,uint16 maxInsiderBps,bool requireOfficialGreenBadge,bool singleTierOnly,bytes32 subLaunchpadId,address refHead,uint256 deadline) p,(address recipient,uint256 weight)[] recipients,(address recipient,uint256 amount,uint64 lockUntilUnix,uint8 role)[] allocations) payable returns ((address token,bytes32 tokenBytecodeHash,address pool,address lpVault,uint256 lpTokenId,uint24 launchedFeeTier,address quoteToken,uint256 totalRecipientTokens,uint256 totalAllocatedTokens,uint256 totalLockedAllocationTokens,uint256 finalCirculatingSupply,uint16 insiderBps,bool officialGreenBadge,bytes32 pqPubKeyHash,bytes32 charterDigest))',
  'function launchWithQuantumGenesisBundle((string name,string symbol,bytes32 salt,address inputQuoteToken,uint24 feeTier,uint160 initialSqrtPriceX96,int24 tickLower,int24 tickUpper,uint256 lpQuoteAmount,uint256 lpTokenAmount,uint256 amount0Min,uint256 amount1Min,uint256 genesisBuyQuoteAmount,uint256 minGenesisBuyTokensOut,uint256 maxPriceRecoveryQuoteSpend,uint16 maxInsiderBps,bool requireOfficialGreenBadge,bool singleTierOnly,bytes32 subLaunchpadId,address refHead,uint256 deadline) p,(address recipient,uint256 weight)[] recipients,(address recipient,uint256 amount,uint64 lockUntilUnix,uint8 role)[] allocations,bytes pqPubKey,bytes pqSignature) payable returns ((address token,bytes32 tokenBytecodeHash,address pool,address lpVault,uint256 lpTokenId,uint24 launchedFeeTier,address quoteToken,uint256 totalRecipientTokens,uint256 totalAllocatedTokens,uint256 totalLockedAllocationTokens,uint256 finalCirculatingSupply,uint16 insiderBps,bool officialGreenBadge,bytes32 pqPubKeyHash,bytes32 charterDigest))',
])

export const xlayerIdoHubV1Abi = parseAbi([
  'function createSale((bytes32 platformId,address quoteToken,uint256 hardCap,uint256 softCap,uint256 perAccountCap,uint256 investorSupply,uint256 lpSupply,uint64 startTime,uint64 deadline,uint24 feeTier,address defaultRefHead,uint256 maxPriceRecoveryQuoteSpend,bytes32 salt,string name,string symbol) p) returns (uint256 saleId, address escrow)',
  'function createQuantumSale((bytes32 platformId,address quoteToken,uint256 hardCap,uint256 softCap,uint256 perAccountCap,uint256 investorSupply,uint256 lpSupply,uint64 startTime,uint64 deadline,uint24 feeTier,address defaultRefHead,uint256 maxPriceRecoveryQuoteSpend,bytes32 salt,string name,string symbol) p,bytes pqPubKey,bytes pqSignature) returns (uint256 saleId, address escrow)',
])

export const xlayerSaleEscrowV1Abi = parseAbi([
  'function commit(uint256 amount, address refHead)',
  'function commitNativeOKB() payable',
  'function commitNativeOKB(address refHead) payable',
  'function claimRefund() returns (uint256 amount)',
  'function claimTokens() returns (uint256 tokenAmount)',
  'function concentrationSummary() view returns (uint256 participantCount_, uint256 maxSingleCommitted_, uint256 totalCommittedAmount, bool creatorParticipated, address mintedToken)',
])

export const xlayerQuantumLpVaultV1Abi = parseAbi([
  'function collectFees() returns (uint256 tokenBurned, uint256 quoteCollected)',
  'function collectFees(uint256 expectedTokenId) returns (uint256 tokenBurned, uint256 quoteCollected)',
  'function collectAndExecuteFlywheel(uint256 expectedTokenId, uint256 minTokenBuybackOut, uint256 deadline) returns (uint256 quoteSwappedForBurn, uint256 totalTokensBurned, uint256 newTotalSupply)',
  'function withdraw() returns (uint256 amount)',
  'function rotateCreatorBeneficiaryWithPQ(address newCreatorRecipient, uint256 deadline, bytes pqPubKey, bytes pqSignature)',
  'function pqPubKeyHash() view returns (bytes32)',
  'function pqNonce() view returns (uint256)',
  'function pendingBuybackQuote() view returns (uint256)',
])

// ---------------------------------------------------------------- Types

export type XLayerUnsignedTx = {
  readonly kind: 'evm-unsigned-tx'
  readonly unsignedOnly: true
  readonly chain: string
  readonly chainId: 196 | 1952
  readonly to: Address
  readonly data: Hex
  readonly value: bigint
  readonly functionName: string
  readonly summary: string
}

export type XLayerAllocationRole = 'mm_inventory' | 'treasury_reserve' | 'ecosystem_vault'

export type XLayerDirectAllocationInput = {
  readonly recipient: Address
  readonly amount: bigint
  readonly lockUntilUnix: bigint
  readonly role: XLayerAllocationRole | 1 | 2 | 3
}

export type QuantumBirthCertificateV1 = {
  readonly schema: 'dontblink.quantum-birth-certificate/v1'
  readonly chainId: 196 | 1952
  readonly token: Address
  readonly pool: Address
  readonly lpVault: Address
  readonly lpTokenId: string
  readonly feeTier: XLayerV3FeeTier
  readonly quoteToken: Address
  readonly pqScheme: 'ML-DSA-65'
  readonly pqPrecompile: typeof XLAYER_ML_DSA_65_PRECOMPILE
  readonly pqPubKeyHash: Hash
  readonly charterDigest: Hash
  readonly lpVaultPqGuarded: boolean
  readonly buyTaxBps: 0
  readonly sellTaxBps: 0
  readonly insiderBps: number
  readonly officialGreenBadge: boolean
}

export type XLayerVenueXRayProfile = {
  readonly venueId: 'dontblink-xlayer-native' | 'xeno-xlayer' | 'vect-xlayer' | 'fadepad-xlayer'
  readonly displayName: string
  readonly chain: typeof XLAYER_CAIP2
  readonly launchCapable: boolean
  readonly totalSideRakeBps: number
  readonly effectiveBuybackBurnBps: number
  readonly tokenTransferTaxBps: number
  readonly onChainMlDsa65Charter: boolean
  readonly onChainMlDsa65LpVaultGuard: boolean
  readonly upgradeableOrAdminControlled: boolean
  readonly referenceContracts: Readonly<Record<string, Address>>
  readonly notes: readonly string[]
}

/** Verified read-only X-Ray profiles on X Layer Mainnet (Chain ID 196). External venues are strictly read-only. */
export const XLAYER_XRAY_PROFILES: Readonly<Record<XLayerVenueXRayProfile['venueId'], XLayerVenueXRayProfile>> =
  Object.freeze({
    'dontblink-xlayer-native': Object.freeze({
      venueId: 'dontblink-xlayer-native',
      displayName: 'dontblink X Layer Quantum-Safe Native (0% Tax V3 + ML-DSA-65)',
      chain: XLAYER_CAIP2,
      launchCapable: true,
      totalSideRakeBps: 0,
      effectiveBuybackBurnBps: 50,
      tokenTransferTaxBps: 0,
      onChainMlDsa65Charter: true,
      onChainMlDsa65LpVaultGuard: true,
      upgradeableOrAdminControlled: false,
      referenceContracts: Object.freeze({
        router: XLAYER_MAINNET196_V1_DEPLOYMENTS.GenesisBundleRouter,
        quantumLpVault: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
        quantumVerifier: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumVerifier,
      }),
      notes: Object.freeze([
        '0% ERC-20 transfer tax; 0 owner, 0 mint, 0 pause, 0 upgradeability.',
        '0.50% volume auto buyback-and-burn via QuantumLpVault.collectAndExecuteFlywheel with non-zero slippage guard.',
        'On-chain ML-DSA-65 verification on both QuantumLaunchCharter and QuantumLpVault fee beneficiary rotation.',
      ]),
    }),
    'xeno-xlayer': Object.freeze({
      venueId: 'xeno-xlayer',
      displayName: 'xeno.cash (External Read-Only X-Ray)',
      chain: XLAYER_CAIP2,
      launchCapable: false,
      totalSideRakeBps: 200,
      effectiveBuybackBurnBps: 6.25,
      tokenTransferTaxBps: 0,
      onChainMlDsa65Charter: false,
      onChainMlDsa65LpVaultGuard: false,
      upgradeableOrAdminControlled: true,
      referenceContracts: Object.freeze({
        factory: '0xd8661274b6b7e4c576a18cbd797f7727d73608e4' as Address,
        hook: '0xe6962A9523Ae386C231B195892F0C6CD478AE8Ec' as Address,
        proofsRegistry: '0x149a6d8c368ed50e0e08d0c5c250bab779cad1a2' as Address,
        xenoToken: '0x69D144E18322B8e128C881F0947c76D4001fC9E9' as Address,
      }),
      notes: Object.freeze([
        'Read-only X-Ray venue (launchCapable=false).',
        '100-300 bps per-side V4 hook fee ($XENO charges 200 bps = 125 bps creator + 75 bps protocol; actual buyback is 5% of creator share = 6.25 bps).',
        'PQ signing is optional standalone attestation with zero authority over LP fees or token contracts; factory has owner() and launchesPaused().',
      ]),
    }),
    'vect-xlayer': Object.freeze({
      venueId: 'vect-xlayer',
      displayName: 'vect.fun (External Read-Only X-Ray)',
      chain: XLAYER_CAIP2,
      launchCapable: false,
      totalSideRakeBps: 200,
      effectiveBuybackBurnBps: 0,
      tokenTransferTaxBps: 100,
      onChainMlDsa65Charter: true,
      onChainMlDsa65LpVaultGuard: false,
      upgradeableOrAdminControlled: true,
      referenceContracts: Object.freeze({
        platform: '0xDc64F8397198777875b011634af122Ec87fC0Aac' as Address,
        vectCurve: '0x57350aAC04DcbfDa0aDCCE69808232D138f57Bd4' as Address,
        vectTokenImpl: '0x9FDb158F789F224a6F373f0E98BA0210e7945143' as Address,
        quantumCatToken: '0x1ec639bd0da5b45b63f2939fc9b9bf3c36aa98bb' as Address,
      }),
      notes: Object.freeze([
        'Read-only X-Ray venue (launchCapable=false).',
        'UUPS upgradeable proxies controlled by single admin; 100 bps curve fee; graduated V2 tokens support 0%/1%/3% buy/sell taxes.',
        'PQ-20 (planned 2 OKB deploy fee) is still COMING SOON; ML-DSA-65 verified once at creation only.',
      ]),
    }),
    'fadepad-xlayer': Object.freeze({
      venueId: 'fadepad-xlayer',
      displayName: 'FadePad (External Read-Only X-Ray)',
      chain: XLAYER_CAIP2,
      launchCapable: false,
      totalSideRakeBps: 100,
      effectiveBuybackBurnBps: 45,
      tokenTransferTaxBps: 0,
      onChainMlDsa65Charter: false,
      onChainMlDsa65LpVaultGuard: false,
      upgradeableOrAdminControlled: false,
      referenceContracts: Object.freeze({
        fadeToken: '0x2d75a31e7aa5149b4fd9633472640c083629fade' as Address,
        v4Hook: '0xba0bc2212d7859145ce1cab5afb381a7aecc68cc' as Address,
        buybackBurnExecutor: '0x185075252cbf8816daa32060cfbeec5c97dc7d31' as Address,
      }),
      notes: Object.freeze([
        'Read-only X-Ray venue (launchCapable=false).',
        '100 bps total V4 hook fee (45 bps buyback-burn, 15 bps holder, 15 bps dev, 25 bps platform) with no on-chain ML-DSA-65 charter or quantum-guarded LP vault.',
      ]),
    }),
  })

/** Compares X Layer launchpad venues and enforces a strict `maxTotalRakeBps` pre-sign filter. */
export function compareXLayerLaunchpads(opts?: { maxTotalRakeBps?: number }) {
  const cap = opts?.maxTotalRakeBps ?? 100
  const all = Object.values(XLAYER_XRAY_PROFILES)
  const passing = all.filter((v) => v.totalSideRakeBps <= cap)
  const blocked = all.filter((v) => v.totalSideRakeBps > cap)
  return Object.freeze({
    chain: XLAYER_CAIP2,
    maxTotalRakeBps: cap,
    recommended: XLAYER_XRAY_PROFILES['dontblink-xlayer-native'],
    passing: Object.freeze(passing),
    blockedByRakeCap: Object.freeze(blocked),
  })
}

// ---------------------------------------------------------------- Pure Helpers

const FORBIDDEN_SECRET_KEYS = new Set([
  'privateKey',
  'private_key',
  'pk',
  'mnemonic',
  'seedPhrase',
  'secretKey',
  'secret_key',
])

function assertNoSecrets(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_SECRET_KEYS.has(k) && v !== undefined) {
      throw new Error(`FORBIDDEN_SECRET_FIELD: "${k}" is forbidden in non-custodial SDK builders`)
    }
  }
}

function assertFeeTier(feeTier: number): asserts feeTier is XLayerV3FeeTier {
  if (!XLAYER_VALID_V3_FEE_TIERS.includes(feeTier as XLayerV3FeeTier)) {
    throw new Error(`Invalid X Layer V3 feeTier ${feeTier}; supported: [100, 500, 3000, 10000]`)
  }
}

function assertHexBytes(hex: Hex, expectedBytes: number, field: string): Hex {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex) || (hex.length - 2) / 2 !== expectedBytes) {
    throw new Error(`${field} must be exactly ${expectedBytes} bytes of 0x hex`)
  }
  return hex
}

function resolveRoleCode(role: XLayerAllocationRole | 1 | 2 | 3): number {
  if (role === 1 || role === 'mm_inventory') return 1
  if (role === 2 || role === 'treasury_reserve') return 2
  if (role === 3 || role === 'ecosystem_vault') return 3
  throw new Error(`Invalid allocation role: ${String(role)}`)
}

export function computeXLayerQuantumCharterDigest(input: {
  chainId?: number | bigint
  verifyingContract: Address
  name: string
  symbol: string
  quoteToken: Address
  feeTier: XLayerV3FeeTier
  maxInsiderBps: number
  salt: Hash
}): Hash {
  assertFeeTier(input.feeTier)
  if (!isBytes32Hex(input.salt)) throw new Error('salt must be 32-byte 0x hex')
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint24' },
        { type: 'uint16' },
        { type: 'bytes32' },
      ],
      [
        QUANTUM_CHARTER_TYPEHASH,
        BigInt(input.chainId ?? XLAYER_CHAIN_ID),
        getAddress(input.verifyingContract),
        keccak256(stringToHex(input.name)),
        keccak256(stringToHex(input.symbol)),
        getAddress(input.quoteToken),
        input.feeTier,
        input.maxInsiderBps,
        input.salt,
      ],
    ),
  )
}

export function computeXLayerRotateBeneficiaryDigest(input: {
  chainId?: number | bigint
  vault: Address
  tokenId: bigint
  newCreatorRecipient: Address
  pqNonce: bigint
  deadline: bigint
}): Hash {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [
        PQ_ROTATE_BENEFICIARY_TYPEHASH,
        BigInt(input.chainId ?? XLAYER_CHAIN_ID),
        getAddress(input.vault),
        input.tokenId,
        getAddress(input.newCreatorRecipient),
        input.pqNonce,
        input.deadline,
      ],
    ),
  )
}

export function encodeMlDsa65PrecompileCalldata(input: { pqPubKey: Hex; pqSignature: Hex; digest: Hash }): Hex {
  const pk = assertHexBytes(input.pqPubKey, XLAYER_ML_DSA_65_PUBKEY_BYTES, 'pqPubKey')
  const sig = assertHexBytes(input.pqSignature, XLAYER_ML_DSA_65_SIG_BYTES, 'pqSignature')
  if (!isBytes32Hex(input.digest)) throw new Error('digest must be 32-byte 0x hex')
  return concatHex([pk, sig, input.digest])
}

export function predictXLayerModeBTokenAddress(input: {
  caller: Address
  name: string
  symbol: string
  userSalt: Hash
  cleanTokenFactory?: Address
  genesisBundleRouter?: Address
  cleanTokenCreationCode?: Hex
  tokenInitCodeHash?: Hash
  totalSupplyWei?: bigint
}) {
  const caller = getAddress(input.caller)
  const cleanTokenFactory = getAddress(input.cleanTokenFactory ?? XLAYER_MAINNET196_V1_DEPLOYMENTS.CleanTokenFactory)
  const genesisBundleRouter = getAddress(
    input.genesisBundleRouter ?? XLAYER_MAINNET196_V1_DEPLOYMENTS.GenesisBundleRouter,
  )
  if (!isBytes32Hex(input.userSalt)) throw new Error('userSalt must be 32-byte 0x hex')

  let tokenInitCodeHash: Hash
  if (input.tokenInitCodeHash) {
    tokenInitCodeHash = input.tokenInitCodeHash
  } else if (input.cleanTokenCreationCode) {
    const ctor = encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'uint256' }, { type: 'address' }],
      [input.name, input.symbol, input.totalSupplyWei ?? XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY, genesisBundleRouter],
    )
    tokenInitCodeHash = keccak256(concatHex([input.cleanTokenCreationCode, ctor]))
  } else {
    throw new Error('Provide either cleanTokenCreationCode or tokenInitCodeHash')
  }

  const routerSalt0 = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }, { type: 'uint256' }], [caller, input.userSalt, 0n]),
  )
  const factoryCreate2Salt0 = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [genesisBundleRouter, routerSalt0]),
  )
  const raw = keccak256(concatHex(['0xff', cleanTokenFactory, factoryCreate2Salt0, tokenInitCodeHash]))
  return Object.freeze({
    predictedTokenAddress: getAddress(`0x${raw.slice(26)}`),
    routerSalt0,
    factoryCreate2Salt0,
    tokenInitCodeHash,
  })
}

export function mineXLayerVanitySalt(input: {
  caller: Address
  name: string
  symbol: string
  cleanTokenCreationCode?: Hex
  tokenInitCodeHash?: Hash
  cleanTokenFactory?: Address
  genesisBundleRouter?: Address
  prefixHex?: string
  suffixHex?: string
  maxTries?: number
  seedLabel?: string
}) {
  const prefix = (input.prefixHex ?? '').replace(/^0x/, '').toLowerCase()
  const suffix = (input.suffixHex ?? '').replace(/^0x/, '').toLowerCase()
  const maxTries = input.maxTries ?? 50_000
  const seedBase = input.seedLabel ?? 'xlayer-quantum-vanity'
  let lastSalt: Hash = keccak256(stringToHex(`${seedBase}:0`))
  let lastAddr: Address = ZERO
  for (let i = 0; i < maxTries; i++) {
    const userSalt = keccak256(stringToHex(`${seedBase}:${i}`))
    const pred = predictXLayerModeBTokenAddress({ ...input, userSalt })
    lastSalt = userSalt
    lastAddr = pred.predictedTokenAddress
    const hex = lastAddr.slice(2).toLowerCase()
    if ((!prefix || hex.startsWith(prefix)) && (!suffix || hex.endsWith(suffix))) {
      return Object.freeze({ found: true, tries: i + 1, userSalt, predictedTokenAddress: lastAddr })
    }
  }
  return Object.freeze({ found: false, tries: maxTries, userSalt: lastSalt, predictedTokenAddress: lastAddr })
}

export function validateQuantumBirthCertificateV1(cert: QuantumBirthCertificateV1) {
  const issues: string[] = []
  if (cert.schema !== 'dontblink.quantum-birth-certificate/v1') issues.push('invalid schema')
  if (cert.chainId !== 196 && cert.chainId !== 1952) issues.push('invalid X Layer chainId')
  if (cert.pqScheme !== 'ML-DSA-65') issues.push('pqScheme must be ML-DSA-65')
  if (getAddress(cert.pqPrecompile) !== getAddress(XLAYER_ML_DSA_65_PRECOMPILE)) issues.push('precompile mismatch')
  if (!isBytes32Hex(cert.pqPubKeyHash) || cert.pqPubKeyHash === XLAYER_ZERO_BYTES32) issues.push('missing pqPubKeyHash')
  if (!isBytes32Hex(cert.charterDigest) || cert.charterDigest === XLAYER_ZERO_BYTES32) issues.push('missing charterDigest')
  if (cert.buyTaxBps !== 0 || cert.sellTaxBps !== 0) issues.push('token tax must be 0 bps')
  if (!XLAYER_VALID_V3_FEE_TIERS.includes(cert.feeTier)) issues.push('invalid feeTier')
  if (!cert.lpVaultPqGuarded) issues.push('lpVault must be PQ-guarded')
  return Object.freeze({ valid: issues.length === 0, issues: Object.freeze(issues) })
}

// ---------------------------------------------------------------- Non-Custodial Unsigned Builders

export type XLayerGenesisLaunchInput = {
  routerAddress?: Address
  chainId?: 196 | 1952
  name: string
  symbol: string
  salt: Hash
  inputQuoteToken: Address
  payWithNativeOkb?: boolean
  feeTier: XLayerV3FeeTier
  initialSqrtPriceX96?: bigint
  tickLower?: number
  tickUpper?: number
  lpQuoteAmount: bigint
  lpTokenAmount: bigint
  amount0Min: bigint
  amount1Min: bigint
  genesisBuyQuoteAmount?: bigint
  minGenesisBuyTokensOut?: bigint
  maxPriceRecoveryQuoteSpend?: bigint
  maxInsiderBps?: number
  requireOfficialGreenBadge?: boolean
  singleTierOnly?: boolean
  subLaunchpadId?: Hash
  refHead?: Address
  deadline: bigint
  recipients?: readonly { recipient: Address; weight: bigint }[]
  allocations?: readonly XLayerDirectAllocationInput[]
}

function normalizeGenesisLaunch(input: XLayerGenesisLaunchInput) {
  assertNoSecrets(input)
  assertFeeTier(input.feeTier)
  if (!isBytes32Hex(input.salt)) throw new Error('salt must be 32-byte 0x hex')
  if (input.amount0Min <= 0n || input.amount1Min <= 0n) {
    throw new Error('Zero-slippage mints forbidden: amount0Min and amount1Min must both be strictly > 0n')
  }
  const buyQuote = input.genesisBuyQuoteAmount ?? 0n
  const minBuyOut = input.minGenesisBuyTokensOut ?? 0n
  if (buyQuote > 0n && minBuyOut <= 0n) {
    throw new Error('minGenesisBuyTokensOut must be strictly > 0n when genesisBuyQuoteAmount > 0n')
  }
  const allocations = (input.allocations ?? []).map((a) => ({
    recipient: getAddress(a.recipient),
    amount: a.amount,
    lockUntilUnix: a.lockUntilUnix,
    role: resolveRoleCode(a.role),
  }))
  if (allocations.length > 0) {
    const sum = allocations.reduce((s, a) => s + a.amount, 0n)
    if (input.lpTokenAmount + sum !== XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY) {
      throw new Error('Supply conservation violated: lpTokenAmount + sum(allocations) !== 1_000_000_000e18')
    }
  }
  const quoteToken = getAddress(input.inputQuoteToken)
  const recovery = input.maxPriceRecoveryQuoteSpend ?? 0n
  const payNative = input.payWithNativeOkb === true
  if (payNative && quoteToken !== getAddress(XLAYER_CANONICAL_ADDRESSES_196.wokb)) {
    throw new Error('payWithNativeOkb=true requires canonical WOKB quoteToken')
  }
  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const router = getAddress(input.routerAddress ?? XLAYER_MAINNET196_V1_DEPLOYMENTS.GenesisBundleRouter)
  const paramsTuple = {
    name: input.name,
    symbol: input.symbol,
    salt: input.salt,
    inputQuoteToken: quoteToken,
    feeTier: input.feeTier,
    initialSqrtPriceX96: input.initialSqrtPriceX96 ?? 0n,
    tickLower: input.tickLower ?? 0,
    tickUpper: input.tickUpper ?? 0,
    lpQuoteAmount: input.lpQuoteAmount,
    lpTokenAmount: input.lpTokenAmount,
    amount0Min: input.amount0Min,
    amount1Min: input.amount1Min,
    genesisBuyQuoteAmount: buyQuote,
    minGenesisBuyTokensOut: minBuyOut,
    maxPriceRecoveryQuoteSpend: recovery,
    maxInsiderBps: input.maxInsiderBps ?? 1500,
    requireOfficialGreenBadge: input.requireOfficialGreenBadge ?? true,
    singleTierOnly: input.singleTierOnly ?? false,
    subLaunchpadId: input.subLaunchpadId ?? XLAYER_ZERO_BYTES32,
    refHead: input.refHead ? getAddress(input.refHead) : ZERO,
    deadline: input.deadline,
  }
  const recipients = (input.recipients ?? []).map((r) => ({ recipient: getAddress(r.recipient), weight: r.weight }))
  return { router, chainId, paramsTuple, recipients, allocations, value: payNative ? input.lpQuoteAmount + buyQuote + recovery : 0n }
}

export function buildXLayerAtomicGenesisLaunchTx(input: XLayerGenesisLaunchInput): XLayerUnsignedTx {
  const n = normalizeGenesisLaunch(input)
  const data = encodeFunctionData({
    abi: xlayerGenesisBundleRouterV1Abi,
    functionName: 'launchWithAtomicGenesisBundle',
    args: [n.paramsTuple, n.recipients, n.allocations],
  })
  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${n.chainId}`,
    chainId: n.chainId,
    to: n.router,
    data,
    value: n.value,
    functionName: 'launchWithAtomicGenesisBundle',
    summary: `XLayer GenesisBundleRouter.launchWithAtomicGenesisBundle(${input.symbol}, feeTier=${input.feeTier})`,
  })
}

export function buildXLayerQuantumGenesisLaunchTx(
  input: XLayerGenesisLaunchInput & { pqPubKey: Hex; pqSignature: Hex },
): XLayerUnsignedTx {
  const n = normalizeGenesisLaunch(input)
  const pk = assertHexBytes(input.pqPubKey, XLAYER_ML_DSA_65_PUBKEY_BYTES, 'pqPubKey')
  const sig = assertHexBytes(input.pqSignature, XLAYER_ML_DSA_65_SIG_BYTES, 'pqSignature')
  const data = encodeFunctionData({
    abi: xlayerGenesisBundleRouterV1Abi,
    functionName: 'launchWithQuantumGenesisBundle',
    args: [n.paramsTuple, n.recipients, n.allocations, pk, sig],
  })
  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${n.chainId}`,
    chainId: n.chainId,
    to: n.router,
    data,
    value: n.value,
    functionName: 'launchWithQuantumGenesisBundle',
    summary: `XLayer GenesisBundleRouter.launchWithQuantumGenesisBundle(${input.symbol}, ML-DSA-65, feeTier=${input.feeTier})`,
  })
}

export function buildXLayerExecuteFlywheelTx(input: {
  vaultAddress: Address
  tokenId: bigint
  minTokenBuybackOut: bigint
  deadline: bigint
  chainId?: 196 | 1952
}): XLayerUnsignedTx {
  assertNoSecrets(input)
  if (input.minTokenBuybackOut <= 0n) {
    throw new Error('Zero-slippage buyback forbidden: minTokenBuybackOut must be strictly > 0n')
  }
  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const data = encodeFunctionData({
    abi: xlayerQuantumLpVaultV1Abi,
    functionName: 'collectAndExecuteFlywheel',
    args: [input.tokenId, input.minTokenBuybackOut, input.deadline],
  })
  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${chainId}`,
    chainId,
    to: getAddress(input.vaultAddress),
    data,
    value: 0n,
    functionName: 'collectAndExecuteFlywheel',
    summary: `XLayer QuantumLpVault.collectAndExecuteFlywheel(tokenId=${input.tokenId}, minOut=${input.minTokenBuybackOut})`,
  })
}

export function buildXLayerRotateBeneficiaryWithPqTx(input: {
  vaultAddress: Address
  newCreatorRecipient: Address
  deadline: bigint
  pqPubKey: Hex
  pqSignature: Hex
  chainId?: 196 | 1952
}): XLayerUnsignedTx {
  assertNoSecrets(input)
  const pk = assertHexBytes(input.pqPubKey, XLAYER_ML_DSA_65_PUBKEY_BYTES, 'pqPubKey')
  const sig = assertHexBytes(input.pqSignature, XLAYER_ML_DSA_65_SIG_BYTES, 'pqSignature')
  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const data = encodeFunctionData({
    abi: xlayerQuantumLpVaultV1Abi,
    functionName: 'rotateCreatorBeneficiaryWithPQ',
    args: [getAddress(input.newCreatorRecipient), input.deadline, pk, sig],
  })
  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${chainId}`,
    chainId,
    to: getAddress(input.vaultAddress),
    data,
    value: 0n,
    functionName: 'rotateCreatorBeneficiaryWithPQ',
    summary: `XLayer QuantumLpVault.rotateCreatorBeneficiaryWithPQ(${input.newCreatorRecipient})`,
  })
}
