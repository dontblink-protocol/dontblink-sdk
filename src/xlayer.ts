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

/** Live deployed deterministic CREATE2 addresses on X Layer Mainnet (Chain ID 196) — V1 Core. */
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

/** Live deployed V2 Single-Sided 3-Tranche Curve + On-Chain Avatar/ERC-7572 Metadata deployments on X Layer Mainnet (Chain ID 196). */
export const XLAYER_MAINNET196_V2_DEPLOYMENTS = Object.freeze({
  chainId: XLAYER_CHAIN_ID,
  create2Deployer: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as Address,
  CleanTokenFactoryV2: '0xf51b06330aab7B847Db8AB66d950a9C619C7DE0B' as Address,
  GenesisBundleRouterV2: '0xABb36c1BC1b7Ddac439E68D5FB68538A037671B7' as Address,
  // Reused live Chain 196 core contracts
  CleanTokenFactoryV1: XLAYER_MAINNET196_V1_DEPLOYMENTS.CleanTokenFactory,
  QuantumVerifier: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumVerifier,
  QuantumLpVault: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
  TokenTimelock: XLAYER_MAINNET196_V1_DEPLOYMENTS.TokenTimelock,
  GenesisBundleRouterV1: XLAYER_MAINNET196_V1_DEPLOYMENTS.GenesisBundleRouter,
  liveV2ProofTokenQfox: '0x402B10D1d513DcB893Df3aCb1d9B5473c02AF204' as Address,
  liveV2ProofPoolQfox: '0x48421fa9D218b518c22166424E71b8A383dcc122' as Address,
})

/** Live deployed 60-OKB Inner Bonding Curve + Atomic V3 Graduation contracts on X Layer Mainnet (Chain ID 196). */
export const XLAYER_MAINNET196_CURVE60_DEPLOYMENTS = Object.freeze({
  chainId: XLAYER_CHAIN_ID,
  create2Deployer: '0x4e59b44847b379578588920cA78FbF26c0B4956C' as Address,
  QuantumBondingCurve60: '0xeD13220d404Df9CC1964c6D6BA8ebfE3D865cD4E' as Address,
  CleanTokenFactoryV2: XLAYER_MAINNET196_V2_DEPLOYMENTS.CleanTokenFactoryV2,
  QuantumVerifier: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumVerifier,
  QuantumLpVault: XLAYER_MAINNET196_V1_DEPLOYMENTS.QuantumLpVault,
  liveCurve60TokenQ60: '0x7d85C6721f8865151E4644Dfb07494feC291F204' as Address,
})

export const XLAYER_CURVE60_GRADUATION_OKB = 60n * 10n ** 18n
export const XLAYER_CURVE60_VIRTUAL_OKB = 20n * 10n ** 18n
export const XLAYER_CURVE60_SALE_SUPPLY = 800_000_000n * 10n ** 18n
export const XLAYER_CURVE60_LP_RESERVE_SUPPLY = 200_000_000n * 10n ** 18n
export const XLAYER_CURVE60_TRADE_FEE_BPS = 100 as const
export const XLAYER_CURVE60_GRADUATION_FEE_BPS = 0 as const

/** Default public HTTPS avatar PNG & ERC-7572 metadata JSON URLs for X Layer V2 & Curve60 launches. */
export const XLAYER_TOKEN_ASSETS = Object.freeze({
  qv2: Object.freeze({
    imageUrl:
      'https://raw.githubusercontent.com/wosh1xxs/dontblink-sdk/feat/xlayer-quantum-launchpad/packages/dontblink-sdk/assets/xlayer-tokens/qv2-avatar.png',
    contractURI:
      'https://raw.githubusercontent.com/wosh1xxs/dontblink-sdk/feat/xlayer-quantum-launchpad/packages/dontblink-sdk/assets/xlayer-tokens/qv2-metadata.json',
  }),
  qshd: Object.freeze({
    imageUrl:
      'https://raw.githubusercontent.com/wosh1xxs/dontblink-sdk/feat/xlayer-quantum-launchpad/packages/dontblink-sdk/assets/xlayer-tokens/qshd-avatar.png',
    contractURI:
      'https://raw.githubusercontent.com/wosh1xxs/dontblink-sdk/feat/xlayer-quantum-launchpad/packages/dontblink-sdk/assets/xlayer-tokens/qshd-metadata.json',
  }),
  q60: Object.freeze({
    imageUrl:
      'https://raw.githubusercontent.com/wosh1xxs/dontblink-sdk/feat/xlayer-quantum-launchpad/packages/dontblink-sdk/assets/xlayer-tokens/qcurve60-avatar.png',
    contractURI:
      'https://raw.githubusercontent.com/wosh1xxs/dontblink-sdk/feat/xlayer-quantum-launchpad/packages/dontblink-sdk/assets/xlayer-tokens/qcurve60-metadata.json',
  }),
})

export const XLAYER_OFFICIAL_WEBSITE = 'https://dontblink.community' as const
export const XLAYER_OFFICIAL_X = 'https://x.com/dontblink_cto?s=11' as const

/** Official keyless OKLink Etherscan-compatible X Layer Mainnet (Chain ID 196) contract verification plugin endpoint. */
export const XLAYER_OKLINK_VERIFY_API_URL =
  'https://www.oklink.com/api/v5/explorer/contract/verify-source-code-plugin/XLAYER' as const
/** Official keyless Sourcify v2 verification base URL for X Layer Mainnet (Chain ID 196). */
export const XLAYER_SOURCIFY_V2_VERIFY_BASE_URL = 'https://sourcify.dev/server/v2/verify/196' as const
export const XLAYER_CLEAN_TOKEN_V2_COMPILER_VERSION = 'v0.8.26+commit.8a97fa7a' as const

export const XLAYER_V2_DEFAULT_INITIAL_FDV_WOKB = 300n * 10n ** 18n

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

export const xlayerCleanTokenV2Abi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function imageUrl() view returns (string)',
  'function image() view returns (string)',
  'function contractURI() view returns (string)',
  'function tokenURI() view returns (string)',
  'function description() view returns (string)',
  'function metadata() view returns (string)',
])

export const xlayerGenesisBundleRouterV2Abi = parseAbi([
  'function predictBundleCandidateToken(address caller,string name,string symbol,(string imageUrl,string contractURI,string description) meta,bytes32 userSalt,uint256 attempt) view returns (address)',
  'function launchSingleSidedQuantumCurve((string name,string symbol,bytes32 salt,(string imageUrl,string contractURI,string description) meta,address inputQuoteToken,uint24 feeTier,uint256 initialFdvQuoteWei,uint160 customInitialSqrtPriceX96,uint256 curveSupplyWei,uint256 lpQuoteAmount,int24 customBidTickLower,int24 customBidTickUpper,uint256 initialBuyQuoteAmount,uint256 minInitialBuyTokensOut,address initialBuyRecipient,uint16 maxInsiderBps,bool requireOfficialGreenBadge,bool allowClassicalUnsealed,bytes32 subLaunchpadId,address refHead,uint256 deadline) p,(address recipient,uint256 amount,uint64 lockUntilUnix,uint8 role)[] allocations,bytes pqPubKey,bytes pqSignature) payable returns ((address token,address pool,address[3] lpVaults,uint256[3] lpTokenIds,address quoteLpVault,uint256 quoteLpTokenId,uint256 quoteLpUsedWei,int24 tickStart,uint256 initialBuyTokensOut,uint256 timelockExemptTokens,uint16 unlockedInsiderBps,uint16 totalOutsidePoolBps,bool officialGreenBadge,bytes32 pqPubKeyHash))',
])

export const xlayerQuantumBondingCurve60Abi = parseAbi([
  'function predictCurveTokenAddress(address caller,string name,string symbol,(string imageUrl,string contractURI,string description) meta,bytes32 userSalt) view returns (address)',
  'function computeCurveCharterDigest(string name,string symbol,bytes32 userSalt) view returns (bytes32)',
  'function createCurveToken((string name,string symbol,bytes32 salt,(string imageUrl,string contractURI,string description) meta,address creatorFeeRecipient,uint256 minInitialTokensOut,address initialBuyRecipient,bool requireQuantumSeal) p,bytes mlDsaPubKey,bytes mlDsaSignature) payable returns (address token,uint256 initialTokensOut)',
  'function buy(address token,uint256 minTokensOut,address recipient) payable returns (uint256 tokensOut)',
  'function sell(address token,uint256 tokensIn,uint256 minOkbOut,address recipient) returns (uint256 netOkbOut)',
  'function claimFees() returns (uint256 amount)',
  'function claimFeesTo(address recipient) returns (uint256 amount)',
  'function quoteBuy(address token,uint256 grossOkbIn) view returns (uint256 tokensOut,uint256 grossOkbUsed,uint256 feeOkb,uint256 refundOkb,bool willGraduate)',
  'function quoteSell(address token,uint256 tokensIn) view returns (uint256 netOkbOut,uint256 grossOkbOut,uint256 feeOkb)',
  'function getCurveDashboard(address token) view returns ((address token,address creator,address creatorFeeRecipient,bool exists,bool graduated,bool pqSealed,bytes32 pqPubKeyHash,uint256 realOkb,uint256 graduationOkb,uint256 progressBps,uint256 tokensSold,uint256 tokensRemaining,uint256 currentPriceWei,uint256 currentFdvOkbWei,uint256 totalVolumeOkb,uint256 tradeCount,uint64 createdAt,uint64 graduatedAt,address graduatedPool,uint24 graduatedFeeTier,address lpVault,uint256 lpTokenId))',
  'function allTokensLength() view returns (uint256)',
  'function allTokens(uint256 index) view returns (address)',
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

// ---------------------------------------------------------------- V2 Single-Sided Curve & Avatar/ERC-7572 Metadata Builders

export type XLayerTokenMetadataInput = {
  readonly imageUrl: string
  readonly contractURI: string
  readonly description: string
}

export type XLayerErc7572MetadataJsonInput = {
  readonly name: string
  readonly symbol: string
  readonly description: string
  readonly imageUrl: string
  readonly website?: string
  readonly externalUrl?: string
  readonly twitter?: string
  readonly telegram?: string
}

/** Builds an ERC-7572 / Metaplex / X Layer ($XENO & $FADE compatible) metadata JSON object for public HTTPS hosting. */
export function buildXLayerErc7572MetadataJson(input: XLayerErc7572MetadataJsonInput) {
  const ext = input.externalUrl ?? input.website ?? XLAYER_OFFICIAL_WEBSITE
  const twitter = input.twitter ?? XLAYER_OFFICIAL_X
  const links: Record<string, string> = {}
  if (input.website ?? ext) links.website = input.website ?? ext
  if (twitter) {
    links.twitter = twitter
    links.x = twitter
  }
  if (input.telegram) links.telegram = input.telegram
  return Object.freeze({
    name: input.name,
    symbol: input.symbol,
    description: input.description,
    image: input.imageUrl,
    external_url: ext,
    external_link: ext,
    website: input.website ?? ext,
    ...(twitter ? { twitter, x: twitter } : {}),
    ...(input.telegram ? { telegram: input.telegram } : {}),
    links: Object.freeze(links),
    launchpad: 'dontblink',
    launchpadUrl: XLAYER_OFFICIAL_WEBSITE,
  })
}

export function predictXLayerModeBV2TokenAddress(input: {
  caller: Address
  name: string
  symbol: string
  meta: XLayerTokenMetadataInput
  userSalt: Hash
  cleanTokenFactoryV2?: Address
  genesisBundleRouterV2?: Address
  cleanTokenV2CreationCode?: Hex
  tokenInitCodeHash?: Hash
  totalSupplyWei?: bigint
}) {
  const caller = getAddress(input.caller)
  const cleanTokenFactoryV2 = getAddress(
    input.cleanTokenFactoryV2 ?? XLAYER_MAINNET196_V2_DEPLOYMENTS.CleanTokenFactoryV2,
  )
  const genesisBundleRouterV2 = getAddress(
    input.genesisBundleRouterV2 ?? XLAYER_MAINNET196_V2_DEPLOYMENTS.GenesisBundleRouterV2,
  )
  if (!isBytes32Hex(input.userSalt)) throw new Error('userSalt must be 32-byte 0x hex')

  let tokenInitCodeHash: Hash
  if (input.tokenInitCodeHash) {
    tokenInitCodeHash = input.tokenInitCodeHash
  } else if (input.cleanTokenV2CreationCode) {
    const ctor = encodeAbiParameters(
      [
        { type: 'string' },
        { type: 'string' },
        { type: 'uint256' },
        { type: 'address' },
        {
          type: 'tuple',
          components: [
            { name: 'imageUrl', type: 'string' },
            { name: 'contractURI', type: 'string' },
            { name: 'description', type: 'string' },
          ],
        },
      ],
      [
        input.name,
        input.symbol,
        input.totalSupplyWei ?? XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY,
        genesisBundleRouterV2,
        input.meta,
      ],
    )
    tokenInitCodeHash = keccak256(concatHex([input.cleanTokenV2CreationCode, ctor]))
  } else {
    throw new Error('Provide either cleanTokenV2CreationCode or tokenInitCodeHash')
  }

  const routerSalt0 = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }, { type: 'uint256' }], [caller, input.userSalt, 0n]),
  )
  const factoryCreate2Salt0 = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [genesisBundleRouterV2, routerSalt0]),
  )
  const raw = keccak256(concatHex(['0xff', cleanTokenFactoryV2, factoryCreate2Salt0, tokenInitCodeHash]))
  return Object.freeze({
    predictedTokenAddress: getAddress(`0x${raw.slice(26)}`),
    routerSalt0,
    factoryCreate2Salt0,
    tokenInitCodeHash,
  })
}

export type XLayerSingleSidedCurveLaunchInput = {
  routerAddress?: Address
  chainId?: 196 | 1952
  name: string
  symbol: string
  salt: Hash
  /** Immutable on-chain CleanTokenV2 avatar & ERC-7572 metadata. */
  imageUrl?: string
  contractUri?: string
  description?: string
  meta?: XLayerTokenMetadataInput
  inputQuoteToken?: Address
  payWithNativeOkb?: boolean
  feeTier?: XLayerV3FeeTier
  /** Opening FDV in quoteToken wei; defaults to 300 OKB (~$26.7k) when quoteToken is WOKB. */
  initialFdvQuoteWei?: bigint
  /** Optional exact custom opening sqrtPriceX96 (0n => compute from initialFdvQuoteWei). */
  customInitialSqrtPriceX96?: bigint
  /** Tokens placed into the 3-tranche single-sided curve (defaults to 1_000_000_000e18 when allocations empty). */
  curveSupplyWei?: bigint
  /** 0n for 0-OKB principal launch; >0n for hybrid/seeded concentrated bid-side quote cushion locked in 4th QuantumLpVault. */
  lpQuoteAmount?: bigint
  customBidTickLower?: number
  customBidTickUpper?: number
  /** Optional atomic creator market-price buy along the opening curve (requires minInitialBuyTokensOut > 0n). */
  initialBuyQuoteAmount?: bigint
  minInitialBuyTokensOut?: bigint
  initialBuyRecipient?: Address
  maxInsiderBps?: number
  /** true => enforces unlockedInsiderBps <= 1500 (TokenTimelock >7d exempt); false => whitelabel splits allowed without reverting. */
  requireOfficialGreenBadge?: boolean
  allowClassicalUnsealed?: boolean
  subLaunchpadId?: Hash
  refHead?: Address
  deadline: bigint
  allocations?: readonly XLayerDirectAllocationInput[]
  pqPubKey?: Hex
  pqSignature?: Hex
}

/**
 * Builds an unsigned X Layer V2 `GenesisBundleRouterV2.launchSingleSidedQuantumCurve` transaction supporting:
 *   - 0-OKB principal 3-tranche single-sided concentrated V3 curve (default 300 OKB ~= $26.7k opening FDV)
 *   - Optional hybrid/seeded bid-side quote cushion (lpQuoteAmount > 0n) locked permanently in a 4th QuantumLpVault
 *   - Immutable CleanTokenV2 avatar & ERC-7572 metadata (`imageUrl`, `image`, `contractURI`, `tokenURI`, `description`, `metadata`)
 *   - TokenTimelock (> 7 days) exemption & whitelabel splits (`requireOfficialGreenBadge: false`)
 */
export function buildXLayerSingleSidedQuantumCurveTx(input: XLayerSingleSidedCurveLaunchInput): XLayerUnsignedTx {
  assertNoSecrets(input)
  const feeTier: XLayerV3FeeTier = input.feeTier ?? 10_000
  assertFeeTier(feeTier)
  if (!isBytes32Hex(input.salt)) throw new Error('salt must be 32-byte 0x hex')

  const quoteToken = getAddress(input.inputQuoteToken ?? XLAYER_CANONICAL_ADDRESSES_196.wokb)
  const lpQuoteAmount = input.lpQuoteAmount ?? 0n
  const buyQuote = input.initialBuyQuoteAmount ?? 0n
  const minBuyOut = input.minInitialBuyTokensOut ?? 0n
  if (buyQuote > 0n && minBuyOut <= 0n) {
    throw new Error('Zero-slippage buy forbidden: minInitialBuyTokensOut must be strictly > 0n when initialBuyQuoteAmount > 0n')
  }

  const allocations = (input.allocations ?? []).map((a) => ({
    recipient: getAddress(a.recipient),
    amount: a.amount,
    lockUntilUnix: a.lockUntilUnix,
    role: resolveRoleCode(a.role),
  }))
  const allocSum = allocations.reduce((s, a) => s + a.amount, 0n)
  const curveSupplyWei = input.curveSupplyWei ?? XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY - allocSum
  if (curveSupplyWei <= 0n || curveSupplyWei + allocSum !== XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY) {
    throw new Error('Supply conservation violated: curveSupplyWei + sum(allocations) !== 1_000_000_000e18')
  }

  const payNative = input.payWithNativeOkb !== false && quoteToken === getAddress(XLAYER_CANONICAL_ADDRESSES_196.wokb)
  if (input.payWithNativeOkb === true && quoteToken !== getAddress(XLAYER_CANONICAL_ADDRESSES_196.wokb)) {
    throw new Error('payWithNativeOkb=true requires canonical WOKB quoteToken')
  }

  const allowClassical = input.allowClassicalUnsealed === true
  let pk: Hex = '0x'
  let sig: Hex = '0x'
  if (!allowClassical || input.pqPubKey || input.pqSignature) {
    if (!input.pqPubKey || !input.pqSignature) {
      throw new Error('ML-DSA-65 pqPubKey and pqSignature are required unless allowClassicalUnsealed=true')
    }
    pk = assertHexBytes(input.pqPubKey, XLAYER_ML_DSA_65_PUBKEY_BYTES, 'pqPubKey')
    sig = assertHexBytes(input.pqSignature, XLAYER_ML_DSA_65_SIG_BYTES, 'pqSignature')
  }

  const meta: XLayerTokenMetadataInput = input.meta ?? {
    imageUrl: input.imageUrl ?? XLAYER_TOKEN_ASSETS.qshd.imageUrl,
    contractURI: input.contractUri ?? XLAYER_TOKEN_ASSETS.qshd.contractURI,
    description: input.description ?? `${input.name} (${input.symbol}) on X Layer (Chain ID 196)`,
  }

  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const router = getAddress(input.routerAddress ?? XLAYER_MAINNET196_V2_DEPLOYMENTS.GenesisBundleRouterV2)
  const initialFdvQuoteWei =
    input.customInitialSqrtPriceX96 && input.customInitialSqrtPriceX96 > 0n
      ? (input.initialFdvQuoteWei ?? 0n)
      : (input.initialFdvQuoteWei ?? XLAYER_V2_DEFAULT_INITIAL_FDV_WOKB)

  const data = encodeFunctionData({
    abi: xlayerGenesisBundleRouterV2Abi,
    functionName: 'launchSingleSidedQuantumCurve',
    args: [
      {
        name: input.name,
        symbol: input.symbol,
        salt: input.salt,
        meta,
        inputQuoteToken: quoteToken,
        feeTier,
        initialFdvQuoteWei,
        customInitialSqrtPriceX96: input.customInitialSqrtPriceX96 ?? 0n,
        curveSupplyWei,
        lpQuoteAmount,
        customBidTickLower: input.customBidTickLower ?? 0,
        customBidTickUpper: input.customBidTickUpper ?? 0,
        initialBuyQuoteAmount: buyQuote,
        minInitialBuyTokensOut: minBuyOut,
        initialBuyRecipient: input.initialBuyRecipient ? getAddress(input.initialBuyRecipient) : ZERO,
        maxInsiderBps: input.maxInsiderBps ?? 1500,
        requireOfficialGreenBadge: input.requireOfficialGreenBadge ?? true,
        allowClassicalUnsealed: allowClassical,
        subLaunchpadId: input.subLaunchpadId ?? XLAYER_ZERO_BYTES32,
        refHead: input.refHead ? getAddress(input.refHead) : ZERO,
        deadline: input.deadline,
      },
      allocations,
      pk,
      sig,
    ],
  })

  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${chainId}`,
    chainId,
    to: router,
    data,
    value: payNative ? lpQuoteAmount + buyQuote : 0n,
    functionName: 'launchSingleSidedQuantumCurve',
    summary: `XLayer GenesisBundleRouterV2.launchSingleSidedQuantumCurve(${input.symbol}, lpQuote=${lpQuoteAmount}, fdv=${initialFdvQuoteWei})`,
  })
}

// ---------------------------------------------------------------- QuantumBondingCurve60 (60-OKB Inner Curve) Builders

export function predictXLayerCurve60TokenAddress(input: {
  caller: Address
  name: string
  symbol: string
  meta: XLayerTokenMetadataInput
  userSalt: Hash
  cleanTokenFactoryV2?: Address
  curve60Address?: Address
  cleanTokenV2CreationCode?: Hex
  tokenInitCodeHash?: Hash
  totalSupplyWei?: bigint
}) {
  const caller = getAddress(input.caller)
  const cleanTokenFactoryV2 = getAddress(
    input.cleanTokenFactoryV2 ?? XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.CleanTokenFactoryV2,
  )
  const curve60Address = getAddress(
    input.curve60Address ?? XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60,
  )
  if (!isBytes32Hex(input.userSalt)) throw new Error('userSalt must be 32-byte 0x hex')

  let tokenInitCodeHash: Hash
  if (input.tokenInitCodeHash) {
    tokenInitCodeHash = input.tokenInitCodeHash
  } else if (input.cleanTokenV2CreationCode) {
    const ctor = encodeAbiParameters(
      [
        { type: 'string' },
        { type: 'string' },
        { type: 'uint256' },
        { type: 'address' },
        {
          type: 'tuple',
          components: [
            { name: 'imageUrl', type: 'string' },
            { name: 'contractURI', type: 'string' },
            { name: 'description', type: 'string' },
          ],
        },
      ],
      [input.name, input.symbol, input.totalSupplyWei ?? XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY, curve60Address, input.meta],
    )
    tokenInitCodeHash = keccak256(concatHex([input.cleanTokenV2CreationCode, ctor]))
  } else {
    throw new Error('Provide either cleanTokenV2CreationCode or tokenInitCodeHash')
  }

  const curveSalt = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [caller, input.userSalt]),
  )
  const factoryCreate2Salt = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [curve60Address, curveSalt]),
  )
  const raw = keccak256(concatHex(['0xff', cleanTokenFactoryV2, factoryCreate2Salt, tokenInitCodeHash]))
  return Object.freeze({
    predictedTokenAddress: getAddress(`0x${raw.slice(26)}`),
    curveSalt,
    factoryCreate2Salt,
    tokenInitCodeHash,
  })
}

export type XLayerCurve60CreateInput = {
  curve60Address?: Address
  chainId?: 196 | 1952
  name: string
  symbol: string
  salt: Hash
  imageUrl?: string
  contractUri?: string
  description?: string
  meta?: XLayerTokenMetadataInput
  creatorFeeRecipient?: Address
  initialBuyOkbWei?: bigint
  minInitialTokensOut?: bigint
  initialBuyRecipient?: Address
  requireQuantumSeal?: boolean
  pqPubKey?: Hex
  pqSignature?: Hex
}

/** Builds an unsigned `QuantumBondingCurve60.createCurveToken` tx (0 OKB upfront or atomic first buy). */
export function buildXLayerCurve60CreateTx(input: XLayerCurve60CreateInput): XLayerUnsignedTx {
  assertNoSecrets(input)
  if (!isBytes32Hex(input.salt)) throw new Error('salt must be 32-byte 0x hex')
  const initialBuyOkbWei = input.initialBuyOkbWei ?? 0n
  const minInitialTokensOut = input.minInitialTokensOut ?? 0n
  if (initialBuyOkbWei > 0n && minInitialTokensOut <= 0n) {
    throw new Error('Zero-slippage initial buy forbidden: minInitialTokensOut must be strictly > 0n')
  }

  const requireQuantumSeal = input.requireQuantumSeal ?? Boolean(input.pqPubKey || input.pqSignature)
  let pk: Hex = '0x'
  let sig: Hex = '0x'
  if (requireQuantumSeal || input.pqPubKey || input.pqSignature) {
    if (!input.pqPubKey || !input.pqSignature) {
      throw new Error('ML-DSA-65 pqPubKey and pqSignature are required when requireQuantumSeal=true')
    }
    pk = assertHexBytes(input.pqPubKey, XLAYER_ML_DSA_65_PUBKEY_BYTES, 'pqPubKey')
    sig = assertHexBytes(input.pqSignature, XLAYER_ML_DSA_65_SIG_BYTES, 'pqSignature')
  }

  const meta: XLayerTokenMetadataInput = input.meta ?? {
    imageUrl: input.imageUrl ?? XLAYER_TOKEN_ASSETS.q60.imageUrl,
    contractURI: input.contractUri ?? XLAYER_TOKEN_ASSETS.q60.contractURI,
    description: input.description ?? `${input.name} (${input.symbol}) on X Layer 60-OKB Quantum Bonding Curve`,
  }

  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const to = getAddress(input.curve60Address ?? XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60)
  const data = encodeFunctionData({
    abi: xlayerQuantumBondingCurve60Abi,
    functionName: 'createCurveToken',
    args: [
      {
        name: input.name,
        symbol: input.symbol,
        salt: input.salt,
        meta,
        creatorFeeRecipient: input.creatorFeeRecipient ? getAddress(input.creatorFeeRecipient) : ZERO,
        minInitialTokensOut,
        initialBuyRecipient: input.initialBuyRecipient ? getAddress(input.initialBuyRecipient) : ZERO,
        requireQuantumSeal,
      },
      pk,
      sig,
    ],
  })

  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${chainId}`,
    chainId,
    to,
    data,
    value: initialBuyOkbWei,
    functionName: 'createCurveToken',
    summary: `XLayer QuantumBondingCurve60.createCurveToken(${input.symbol}, pqSealed=${requireQuantumSeal}, firstBuyWei=${initialBuyOkbWei})`,
  })
}

/** Builds an unsigned `QuantumBondingCurve60.buy` tx with mandatory non-zero `minTokensOut`. */
export function buildXLayerCurve60BuyTx(input: {
  token: Address
  okbInWei: bigint
  minTokensOut: bigint
  recipient?: Address
  curve60Address?: Address
  chainId?: 196 | 1952
}): XLayerUnsignedTx {
  assertNoSecrets(input)
  if (input.okbInWei <= 0n) throw new Error('okbInWei must be strictly > 0n')
  if (input.minTokensOut <= 0n) throw new Error('Zero-slippage buy forbidden: minTokensOut must be strictly > 0n')
  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const to = getAddress(input.curve60Address ?? XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60)
  const token = getAddress(input.token)
  const recipient = input.recipient ? getAddress(input.recipient) : ZERO
  const data = encodeFunctionData({
    abi: xlayerQuantumBondingCurve60Abi,
    functionName: 'buy',
    args: [token, input.minTokensOut, recipient],
  })
  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${chainId}`,
    chainId,
    to,
    data,
    value: input.okbInWei,
    functionName: 'buy',
    summary: `XLayer QuantumBondingCurve60.buy(${token}, value=${input.okbInWei}, minOut=${input.minTokensOut})`,
  })
}

/** Builds an unsigned `QuantumBondingCurve60.sell` tx with mandatory non-zero `minOkbOut`. */
export function buildXLayerCurve60SellTx(input: {
  token: Address
  tokensInWei: bigint
  minOkbOut: bigint
  recipient?: Address
  curve60Address?: Address
  chainId?: 196 | 1952
}): XLayerUnsignedTx {
  assertNoSecrets(input)
  if (input.tokensInWei <= 0n) throw new Error('tokensInWei must be strictly > 0n')
  if (input.minOkbOut <= 0n) throw new Error('Zero-slippage sell forbidden: minOkbOut must be strictly > 0n')
  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const to = getAddress(input.curve60Address ?? XLAYER_MAINNET196_CURVE60_DEPLOYMENTS.QuantumBondingCurve60)
  const token = getAddress(input.token)
  const recipient = input.recipient ? getAddress(input.recipient) : ZERO
  const data = encodeFunctionData({
    abi: xlayerQuantumBondingCurve60Abi,
    functionName: 'sell',
    args: [token, input.tokensInWei, input.minOkbOut, recipient],
  })
  return Object.freeze({
    kind: 'evm-unsigned-tx' as const,
    unsignedOnly: true as const,
    chain: `eip155:${chainId}`,
    chainId,
    to,
    data,
    value: 0n,
    functionName: 'sell',
    summary: `XLayer QuantumBondingCurve60.sell(${token}, tokensIn=${input.tokensInWei}, minOkbOut=${input.minOkbOut})`,
  })
}

// ---------------------------------------------------------------- OKLink & Sourcify Automatic Source Verification

const OKLINK_MINIMAL_MESSAGE_HASH_UTILS_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
library MessageHashUtils {
    function toTypedDataHash(bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes32 digest) {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, hex"19_01")
            mstore(add(ptr, 0x02), domainSeparator)
            mstore(add(ptr, 0x22), structHash)
            digest := keccak256(ptr, 0x42)
        }
    }
}
`

export type EncodeCleanTokenV2ConstructorArgsInput = {
  readonly name: string
  readonly symbol: string
  readonly totalSupplyWei?: bigint
  readonly initialHolder?: Address
  readonly imageUrl?: string
  readonly contractURI?: string
  readonly description?: string
  readonly meta?: XLayerTokenMetadataInput
}

/**
 * ABI-encodes exact `CleanTokenV2` constructor arguments for OKLink / Sourcify verification:
 * `(string name_, string symbol_, uint256 totalSupply_, address initialHolder_, TokenMetadata meta_)`.
 */
export function encodeCleanTokenV2ConstructorArgs(input: EncodeCleanTokenV2ConstructorArgsInput): Readonly<{
  hex: Hex
  hexNoPrefix: string
}> {
  const meta: XLayerTokenMetadataInput = input.meta ?? {
    imageUrl: input.imageUrl ?? '',
    contractURI: input.contractURI ?? '',
    description: input.description ?? '',
  }
  const initialHolder = getAddress(input.initialHolder ?? XLAYER_MAINNET196_V2_DEPLOYMENTS.GenesisBundleRouterV2)
  const hex = encodeAbiParameters(
    [
      { type: 'string' },
      { type: 'string' },
      { type: 'uint256' },
      { type: 'address' },
      {
        type: 'tuple',
        components: [
          { name: 'imageUrl', type: 'string' },
          { name: 'contractURI', type: 'string' },
          { name: 'description', type: 'string' },
        ],
      },
    ],
    [input.name, input.symbol, input.totalSupplyWei ?? XLAYER_CLEAN_TOKEN_TOTAL_SUPPLY, initialHolder, meta],
  )
  return Object.freeze({
    hex,
    hexNoPrefix: hex.slice(2),
  })
}

export type SolcStandardJsonInput = {
  readonly language: string
  readonly sources: Readonly<Record<string, { readonly content: string }>>
  readonly settings?: Readonly<Record<string, unknown>>
}

/**
 * Removes unused OpenZeppelin `Strings.sol` / `Bytes.sol` / `SignedMath.sol` files (replacing
 * `MessageHashUtils.sol` with bytecode-identical `toTypedDataHash`) when `Strings` is not directly
 * imported by project contracts, preventing Cloudflare 403 rejections on OKLink's form-urlencoded plugin API.
 */
export function sanitizeStandardJsonForOklink(stdJsonInput: SolcStandardJsonInput): SolcStandardJsonInput {
  const sources: Record<string, { content: string }> = {}
  for (const [k, v] of Object.entries(stdJsonInput.sources)) {
    sources[k] = { content: v.content }
  }
  const projectUsesStrings = Object.entries(sources).some(
    ([k, v]) => !k.startsWith('@openzeppelin/') && /\bStrings\b/.test(v.content),
  )
  if (!projectUsesStrings && sources['@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol']) {
    sources['@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol'] = {
      content: OKLINK_MINIMAL_MESSAGE_HASH_UTILS_SOL,
    }
    delete sources['@openzeppelin/contracts/utils/Strings.sol']
    delete sources['@openzeppelin/contracts/utils/Bytes.sol']
    delete sources['@openzeppelin/contracts/utils/math/SignedMath.sol']
  }
  return {
    language: stdJsonInput.language,
    sources,
    ...(stdJsonInput.settings ? { settings: stdJsonInput.settings } : {}),
  }
}

export type VerifyXLayerContractOnOklinkInput = {
  readonly contractAddress: Address
  /** Fully qualified name e.g. `src/CleanTokenFactoryV2.sol:CleanTokenV2` or flattened `CleanTokenV2.sol:CleanTokenV2`. */
  readonly contractName: string
  /** Solidity standard JSON input object or JSON string (or single-file source when `codeFormat` is `solidity-single-file`). */
  readonly sourceCode: SolcStandardJsonInput | string
  readonly codeFormat?: 'solidity-standard-json-input' | 'solidity-single-file'
  readonly compilerVersion?: string
  /** ABI-encoded constructor arguments (with or without `0x` prefix). */
  readonly constructorArgsHex?: string
  readonly licenseType?: string
  readonly apiKey?: string
  readonly oklinkApiUrl?: string
  readonly pollIntervalMs?: number
  readonly maxPolls?: number
  readonly sanitizeForOklinkWaf?: boolean
  readonly fetchImpl?: typeof fetch
}

export type VerifyXLayerContractOnOklinkResult = Readonly<{
  verified: boolean
  alreadyVerified: boolean
  status: string
  guid: string | null
  explorerUrl: string
  raw: unknown
}>

/**
 * Verifies a deployed X Layer Mainnet (Chain ID 196) contract via OKLink's official keyless
 * Etherscan-compatible plugin API (`POST` submit + `POST` `checkverifystatus` polling).
 */
export async function verifyXLayerContractOnOklink(
  input: VerifyXLayerContractOnOklinkInput,
): Promise<VerifyXLayerContractOnOklinkResult> {
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable; provide fetchImpl')
  }
  const address = getAddress(input.contractAddress)
  const explorerUrl = `https://www.oklink.com/x-layer/address/${address}`
  const endpoint = input.oklinkApiUrl ?? XLAYER_OKLINK_VERIFY_API_URL
  const codeFormat = input.codeFormat ?? 'solidity-standard-json-input'
  const compilerVersion = input.compilerVersion ?? XLAYER_CLEAN_TOKEN_V2_COMPILER_VERSION
  const ctorNoPrefix = (input.constructorArgsHex ?? '').replace(/^0x/i, '')

  let sourcePayload: string
  if (typeof input.sourceCode === 'string') {
    sourcePayload = input.sourceCode
  } else {
    const prepared =
      input.sanitizeForOklinkWaf !== false ? sanitizeStandardJsonForOklink(input.sourceCode) : input.sourceCode
    sourcePayload = JSON.stringify(prepared)
  }

  // Note: Etherscan/OKLink plugin API uses the canonical spelling `constructorArguements`.
  const submitForm = new URLSearchParams({
    apikey: input.apiKey ?? 'oklink',
    module: 'contract',
    action: 'verifysourcecode',
    codeformat: codeFormat,
    sourceCode: sourcePayload,
    contractaddress: address,
    contractname: input.contractName,
    compilerversion: compilerVersion,
    constructorArguements: ctorNoPrefix,
    licenseType: input.licenseType ?? '3',
  })

  const submitRes = await fetchFn(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: submitForm.toString(),
  })
  const submitText = await submitRes.text()
  let submitJson: { status?: string; message?: string; result?: string }
  try {
    submitJson = JSON.parse(submitText)
  } catch {
    return Object.freeze({
      verified: false,
      alreadyVerified: false,
      status: `HTTP_${submitRes.status}_NON_JSON`,
      guid: null,
      explorerUrl,
      raw: submitText.slice(0, 300),
    })
  }

  const submitResult = String(submitJson.result ?? '')
  if (/already verified/i.test(submitResult)) {
    return Object.freeze({
      verified: true,
      alreadyVerified: true,
      status: submitResult,
      guid: address.toLowerCase(),
      explorerUrl,
      raw: submitJson,
    })
  }
  if (submitJson.status !== '1' || !submitResult) {
    return Object.freeze({
      verified: false,
      alreadyVerified: false,
      status: submitResult || submitJson.message || 'SUBMIT_FAILED',
      guid: null,
      explorerUrl,
      raw: submitJson,
    })
  }

  const guid = submitResult
  const maxPolls = input.maxPolls ?? 15
  const pollIntervalMs = input.pollIntervalMs ?? 3_000
  let lastRaw: unknown = submitJson
  let lastStatus = 'Pending in queue'

  for (let i = 0; i < maxPolls; i++) {
    if (pollIntervalMs > 0) {
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }
    // OKLink requires POST for checkverifystatus (GET returns "Parameter guid error.").
    const pollForm = new URLSearchParams({
      apikey: input.apiKey ?? 'oklink',
      module: 'contract',
      action: 'checkverifystatus',
      guid,
    })
    const pollRes = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: pollForm.toString(),
    })
    const pollJson = (await pollRes.json()) as { status?: string; message?: string; result?: string }
    lastRaw = pollJson
    lastStatus = String(pollJson.result ?? '')
    if (/pass - verified|already verified/i.test(lastStatus)) {
      return Object.freeze({
        verified: true,
        alreadyVerified: /already verified/i.test(lastStatus),
        status: lastStatus,
        guid,
        explorerUrl,
        raw: pollJson,
      })
    }
    if (/fail/i.test(lastStatus)) {
      return Object.freeze({
        verified: false,
        alreadyVerified: false,
        status: lastStatus,
        guid,
        explorerUrl,
        raw: pollJson,
      })
    }
  }

  return Object.freeze({
    verified: false,
    alreadyVerified: false,
    status: `TIMEOUT (${lastStatus})`,
    guid,
    explorerUrl,
    raw: lastRaw,
  })
}

export type VerifyXLayerContractOnSourcifyInput = {
  readonly contractAddress: Address
  /** Fully qualified identifier e.g. `src/CleanTokenFactoryV2.sol:CleanTokenV2`. */
  readonly contractIdentifier: string
  readonly stdJsonInput: SolcStandardJsonInput
  /** Compiler version without leading `v`, e.g. `0.8.26+commit.8a97fa7a`. */
  readonly compilerVersion?: string
  readonly chainId?: 196 | 1952
  readonly sourcifyBaseUrl?: string
  readonly pollIntervalMs?: number
  readonly maxPolls?: number
  readonly fetchImpl?: typeof fetch
}

export type VerifyXLayerContractOnSourcifyResult = Readonly<{
  verified: boolean
  alreadyVerified: boolean
  match: string | null
  matchId: string | null
  verificationId: string | null
  repoUrl: string
  raw: unknown
}>

/** Verifies a deployed X Layer contract on Sourcify v2 (`exact_match` / `match`). */
export async function verifyXLayerContractOnSourcify(
  input: VerifyXLayerContractOnSourcifyInput,
): Promise<VerifyXLayerContractOnSourcifyResult> {
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable; provide fetchImpl')
  }
  const chainId = input.chainId ?? XLAYER_CHAIN_ID
  const address = getAddress(input.contractAddress)
  const baseUrl = (input.sourcifyBaseUrl ?? `https://sourcify.dev/server/v2/verify/${chainId}`).replace(/\/$/, '')
  const pollBase = baseUrl.replace(new RegExp(`/${chainId}$`), '')
  const repoUrl = `https://repo.sourcify.dev/${chainId}/${address}`
  const compilerVersion = (input.compilerVersion ?? XLAYER_CLEAN_TOKEN_V2_COMPILER_VERSION).replace(/^v/i, '')

  const res = await fetchFn(`${baseUrl}/${address}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      stdJsonInput: input.stdJsonInput,
      compilerVersion,
      contractIdentifier: input.contractIdentifier,
    }),
  })
  const j = (await res.json()) as {
    verificationId?: string
    customCode?: string
    message?: string
    contract?: { match?: string; matchId?: string }
  }
  if (res.status === 409 || j.customCode === 'already_verified') {
    return Object.freeze({
      verified: true,
      alreadyVerified: true,
      match: 'exact_match',
      matchId: j.contract?.matchId ?? null,
      verificationId: null,
      repoUrl,
      raw: j,
    })
  }
  if (!res.ok || !j.verificationId) {
    return Object.freeze({
      verified: false,
      alreadyVerified: false,
      match: null,
      matchId: null,
      verificationId: null,
      repoUrl,
      raw: j,
    })
  }

  const verificationId = j.verificationId
  const maxPolls = input.maxPolls ?? 15
  const pollIntervalMs = input.pollIntervalMs ?? 2_000
  let lastRaw: unknown = j

  for (let i = 0; i < maxPolls; i++) {
    if (pollIntervalMs > 0) {
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }
    const pr = await fetchFn(`${pollBase}/${verificationId}`)
    const pj = (await pr.json()) as {
      isJobCompleted?: boolean
      contract?: { match?: string | null; matchId?: string | null }
      error?: { customCode?: string } | null
    }
    lastRaw = pj
    if (pj.isJobCompleted) {
      if (pj.error?.customCode === 'already_verified') {
        return Object.freeze({
          verified: true,
          alreadyVerified: true,
          match: 'exact_match',
          matchId: pj.contract?.matchId ?? null,
          verificationId,
          repoUrl,
          raw: pj,
        })
      }
      const match = pj.contract?.match ?? null
      return Object.freeze({
        verified: match === 'exact_match' || match === 'match',
        alreadyVerified: false,
        match,
        matchId: pj.contract?.matchId ?? null,
        verificationId,
        repoUrl,
        raw: pj,
      })
    }
  }

  return Object.freeze({
    verified: false,
    alreadyVerified: false,
    match: null,
    matchId: null,
    verificationId,
    repoUrl,
    raw: lastRaw,
  })
}
