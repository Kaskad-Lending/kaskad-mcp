# AGENTS Guide: Interacting With Kaskad Lending

Welcome to the Kaskad Lending integration guide for Agents. This document provides clear, **verified** examples of how you should collect protocol and user data, and how to execute on-chain transactions against the Aave V3 core contracts deployed on Igra.

> **Network:** This MCP server is configured via the `KASKAD_NETWORK` env var. `mainnet` selects Igra Mainnet (chain 38833); any other value, or none, selects Igra Galleon Testnet (chain 38836). On mainnet, `KASKAD_*` variables override the built-in RPC, addresses and endpoints; the README lists them under "Environment variables".

---

> **CRITICAL**: Igra network silently drops transactions with insufficient gas. If a transaction disappears or `ethers.js` throws a timeout/revert without a reason, it is almost certainly a gas exception. The node incorrectly estimates `maxPriorityFeePerGas` at 500 Gwei, but the actual network minimum is **`2000 Gwei`**. Any transaction below `2000 Gwei` will be dropped.

## MCP Tools (Recommended)

If you have the `kaskad-mcp` server connected, **use MCP tools instead of raw RPC/subgraph calls**. They handle ABI encoding, decimals, dead pool filtering, and error wrapping automatically.

| Tool | Use for |
|------|---------|
| `getMarkets` | All reserve APYs, TVL, utilization — replaces manual `getReserveData` loops |
| `getPosition` | Wallet collateral/debt/health factor + stKSKD balance |
| `checkHealthFactor` | Health factor against a threshold, with an alert level for monitoring loops |
| `getGovernanceParams` | Live DAO-voted parameters (emission split, eligibility thresholds) |
| `getEmissions` | Emission vault state, epoch timing, TWAL TVL |
| `getUserRewards` | Claimable KSKD rewards for a wallet |
| `getProtocolInfo` | Static metadata + this guide |
| `getHistory` | Subgraph: liquidations, APY snapshots, user tx history |
| `supply` / `borrow` / `repay` / `withdraw` | Execute pool operations (real funds on mainnet — use with care) |

**Always call `getGovernanceParams` before strategizing** — the emission split directly affects optimal positioning.

---

## Igra output semantics

These rules cover `getMarkets`, `getPosition` and `checkHealthFactor` of the Igra server (`dist/index.js`). The Robinhood server follows its own rules, listed in its section below.

### Price sources

Every market and every position has a `priceSource`; `getPosition` and `checkHealthFactor` also report `accountPriceSource`.

| Value | Meaning |
|-------|---------|
| `fresh-signed` | A price from the signed price service that the oracle accepted (`updatePrice`) and the pool used, in an `eth_call` simulation at the pinned block. Nothing is submitted on chain. `priceTimestamp` is the signing time (ISO 8601); `priceAgeSeconds` is the seconds since signing, never negative. |
| `stored` | A price already on chain: the price oracle's `getAssetPrice`, or the price the pool reported in the simulation when it differs from the signed one. `priceTimestamp` and `priceAgeSeconds` are `null`. |
| `unavailable` | No price was read. Every USD value of that market or position is `null`. |

Signed prices are requested only with `KASKAD_NETWORK=mainnet` and chain id 38833. With another `KASKAD_CHAIN_ID` on mainnet, every market has `signedPriceError` `signed prices disabled: chain id <id>` and no gap is added. On testnet no signed price is requested: prices are `stored` or `unavailable` and `signedPriceError` is `null`.

A signed price is used when the service returns exactly one entry for the asset's feed, the oracle's `validSigner` accepts its signer, it is at most 3600 s old and at most 300 s ahead of the server clock, `updatePrice` does not revert and the pool then reports that same price. `signedPriceError` names the check that failed, for example `signed price is too old`, `signed price signer is not authorized`, `wrapper rejected signed price: <reason>` or `signed price not applied` (the pool valued the asset at another price). A failure of the price service, the chain id check, the deployment check or the deadline applies to every asset.

### `status` and `gaps`

`status` is `available` when every value was read and `partial` when at least one was not, except `kskdPriceUSD` (see [`null`](#null)). Each other value that was not read is listed in `gaps` as `{ "field", "reason", "data"? }`: `reason` is the failure text (at most 300 characters, cut with `…`) and `data` is revert data when the call returned some. A stored read that reverted has the reason `contract call reverted: <reason>`: `Error("<message>")` for an `Error(string)` revert, `Panic(0x<code>)` for a `Panic(uint256)` revert, the error's name for an error this server knows, `custom error 0x<selector>` for another one; without revert data, the node's message (such as `execution reverted: <message>`), or `revert without data` when that message is only `execution reverted`.

- `getMarkets`: each market has its own `status` and `gaps`. The top-level `status` is `partial` when any market is partial or no market is listed. `oracle.status` is `available`, `partial` or `unavailable` by how many markets have a `priceUSD`; `oracle.reason` joins the `priceUSD` reasons.
- `getPosition`: `gaps` holds account-level gaps and each entry of `positions` has its own `gaps`; `status` is `partial` when any of them is non-empty. `positions` leaves out a reserve whose two balances were read as zero, unless its decimals were not read: that reserve is listed with a `decimals` gap and `supplied` and `borrowed` `null`.
- `checkHealthFactor`: `gaps` holds the account gaps followed by every position gap, its reason prefixed with `<asset> (<address>): `.

| `field` | Meaning |
|---------|---------|
| `accountData` | The stored account read failed: the price oracle base check (USD / 1e8) or the pool's `getUserAccountData` at `latest`; every account value is `null`. |
| `borrowed` | The position's debt balance was not read; `borrowed` and `borrowedUSD` are `null`. |
| `decimals` | Token decimals were not read; the token amounts and USD values of that market or position are `null`. |
| `eligibility` | Emission eligibility was not read; the `eligibility` values are `null` or `n/a` and its `note` is `Eligibility unavailable`. |
| `emissionAPY` | Rewards were not read (`pendingKSKDRewards` is `null`), the KSKD price was not read while `pendingKSKDRewards` is not `0`, `null` included (reason prefixed with `KSKD price: `), or `pendingKSKDRewards` is above `0` with total collateral zero; `netPositionAPYWithEmissions` is `null`. With `pendingKSKDRewards` `0` it equals `netPositionAPY`. |
| `positionAPY` | `avgSupplyAPY` and `netPositionAPY` are `null` (account valuation or markets unavailable), or one position without market rates or a USD value is left out of them (reason prefixed with `<asset> (<address>): `): they are computed over the other positions, and are `null` when every held position is left out. A wallet without positions has `0` for both. |
| `priceSource` | Chain 38833 only: the asset has no fresh signed price; the reason is its signed-path error and the price falls back to `stored` or `unavailable`. |
| `priceUSD` | No on-chain price was read: the price oracle base check (USD / 1e8) or `getAssetPrice` failed, or the price was not positive; `priceSource` is `unavailable`. |
| `reserve` | `getReserveData` failed; the APYs, totals and reserve factor of that market, or the balances of that position, are `null`. |
| `signedAccountData` | Chain 38833 only: the account was not valued with signed prices; the reason lists `<asset>: <error>` per position, or holds the error alone when the wallet has no position (such as `no fresh signed prices to apply`), and the account falls back to `stored`. |
| `stakedKSKD` | The stKSKD balance was not read; `staking.stakedKSKD` is `null`. |
| `supplied` | The position's supply balance was not read; `supplied` and `suppliedUSD` are `null`. |
| `symbol` | The token symbol was not read; `asset` holds the token address. |
| `totalBorrowTokens` | The reserve's total debt was not read; the borrow totals, available liquidity and utilization are `null`. |
| `totalSupplyTokens` | The reserve's total supply was not read; the supply totals, available liquidity and utilization are `null`. |

### `null`

`null` means the value was not read or does not apply. It never stands for zero: a value read as zero is `0`. A value computed from a `null` input is `null` too, except `avgSupplyAPY` and `netPositionAPY`, which leave out a position without market rates or a USD value and are `null` only when every held position is left out (see [`positionAPY`](#status-and-gaps)); `netPositionAPYWithEmissions` is `null` whenever `netPositionAPY` is. A value that was not read has a gap naming the cause, except `kskdPriceUSD`: it is always the price oracle's stored `getAssetPrice`, has no `priceSource`, and a failed read adds an `emissionAPY` gap only while `pendingKSKDRewards` is not `0`. These `null`s have no gap:

- `priceTimestamp` and `priceAgeSeconds` of a price that is not `fresh-signed`;
- `signedPriceError` of a `fresh-signed` market and of every market on testnet;
- `eligibility.supplierEligibleSince` and `borrowerEligibleSince` when the strategy reports no start time;
- `recommendedAction` of a `safe` or `no_position` result;
- `kskdPriceUSD` when `pendingKSKDRewards` is `0` and the KSKD price was not read;
- `oracle.reason` when every market has a price.

### `accountPriceSource`

It says how `totalCollateralUSD`, `totalDebtUSD`, `availableBorrowsUSD`, `ltv`, `liquidationThreshold` and `healthFactor` were valued:

- `fresh-signed`: the pool's `getUserAccountData`, run through the UiDataProviderWrapper in an `eth_call` at the pinned block with the call's signed prices applied. Used only when every listed position is `fresh-signed` and the wrapper accepts all of their prices.
- `stored`: the pool's `getUserAccountData` at `latest` with on-chain prices. On chain 38833 a `signedAccountData` gap says why the signed valuation was not used.
- `unavailable`: neither read succeeded; every account value is `null` and an `accountData` gap says why.

A position's `priceSource` can differ from `accountPriceSource`: positions are priced one by one, the account in one read. `healthFactor` is the pool's value truncated to 4 decimals, or `"∞"` when that value is above 1e12, which is how the pool reports an account without debt.

### `checkHealthFactor` results

| `alertLevel` | Condition |
|--------------|-----------|
| `critical` | `healthFactor` < 1.05 |
| `danger` | 1.05 ≤ `healthFactor` < 1.2 |
| `warning` | 1.2 ≤ `healthFactor` < `threshold` |
| `safe` | `healthFactor` ≥ 1.2 and ≥ `threshold` |
| `no_position` | `healthFactor` is `"∞"` (above 1e12, as for an account without debt) and `alert` is `false` |

`alert` is `healthFactor < threshold`; `critical` and `danger` do not depend on `threshold`, so `alert` does not follow `alertLevel`. With threshold 1.01 a health factor of 1.03 is `critical` with `alert: false`; with threshold 1.1 a health factor of 1.06 is `danger` with `alert: true`. Read `alertLevel`, not `alert` alone.

A result with an `error` key carries no health factor: do not act on it and do not read it as `safe`. Such results are normal tool content without `isError`:

| `error` | Other keys | When |
|---------|------------|------|
| `Health factor unavailable: incomplete account valuation` | `details`: the account gaps | The account values were not read. |
| `On-chain read failed` | `detail`, `rpc`, `data` when revert data exists | A read outside the gap rules failed, such as the reserve list. |
| `Invalid Ethereum address` | `details`: the input | The address is not a valid address. |
| `Threshold must be between 1.0 and 10.0` | `details`: `Got: <threshold>` | `threshold` is not a finite number, or is ≤ 1.0 or > 10; 1.0 itself is refused. An absent or `null` threshold is 1.5. A non-blank string is read as JavaScript's `Number()` reads it (`"2"` is 2, `"1e1"` is 10, `"0x2"` is 2); a blank string, a string that is not a finite number and any other non-number are refused. |
| `Missing required parameter: address` | none | No `address` argument. |

`getPosition` returns the same `Invalid Ethereum address`, `On-chain read failed` and `Missing required parameter: address` results. `getMarkets` returns `{ "error": "Market enumeration failed before pricing", "rpc", "detail" }` when the block number or the reserve list was not read. Only an exception inside the server is flagged `isError: true`, with `{ "error" }`.

### Which block a value comes from

A signed read checks the RPC chain id, pins the latest block once and sends each of its `eth_call`s at that block through a provider that allows only `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber` and `eth_call`. Read at the pinned block:

- the asset's feed (`getSourceOfAsset`), its `assetId` and `oracle`, `validSigner` and the `updatePrice` simulation;
- the wrapper's `getReservesData` and `getUserAccountData` simulations, which give every `fresh-signed` price and the `fresh-signed` account values, and the deployment checks before them;
- `BASE_CURRENCY` and `BASE_CURRENCY_UNIT` of the price oracle, checked before a `stored` price or account value is used (at a newly pinned block when the call has none);
- emission eligibility (`userEpochState` and the uptime thresholds), through the same kind of provider; at `latest`, without the chain id check, when the call has no pinned block.

Everything else is read at `latest` through `src/rpc.ts`, which does not check the chain id: the reserve list, `getReserveData`, decimals, symbols, token totals and balances, the stored `getAssetPrice`, the stored `getUserAccountData`, the stKSKD balance and rewards. One result can therefore combine the pinned block with later blocks. `blockNumber` in `getMarkets` is read at `latest` before pricing; it is not the pinned block.

Limits: the price service request times out after 8 s, its response is capped at 1 MiB and redirects are refused; each signed read has 20 s in total; each RPC request times out after 10 s.

---

## Network & Key Addresses

Addresses below are resolved dynamically by the MCP server based on `KASKAD_NETWORK`. Call `getProtocolInfo()` to get live addresses for the active network.

### Igra Mainnet (chain 38833) — KASKAD_NETWORK=mainnet

- **RPC URL:** `https://rpc.igralabs.com:8545`
- **Subgraph Endpoint:** `https://kaskad.live/subgraphs/name/igra-mainnet-aave-v3`
- **Explorer:** `https://explorer.igralabs.com`
- **Signed price service:** `https://nuntius.kaskad.live/prices`

| Contract | Address |
|----------|---------|
| Pool Proxy (Aave V3) | `0x1Fc4f91E99eFDC90c4B2B8F69fE0b4BFd819a330` |
| PoolAddressesProvider | `0x4e718714BF19c7BBcf402ecA92f971B8a65c716D` |
| UiPoolDataProvider | `0xC76656F7dd9B155DaA57430cb5B5b97eAB64B4b5` |
| UiDataProviderWrapper | `0x072f25f17f8b31a77e7B0e0E4ec10a3E1d75cd1e` |
| PriceOracle | `0xcf5C2E2509e28a225115FD51Fad1a45c7E91A08A` |
| KaskadGovernor | `0x89fB31943F1bF5f1FB0315283d915c9f4643f930` |
| RewardsController | `0xf8dbB86662B63c4a8cF5a88D9517c22bD78C73dB` |
| ActivityTracker | `0xBD305cA31Ea88dA80D7e5B48b965B004f6e1aB93` |
| KaskadStrategy | `0x59d9E10B6e6e446A919Ed6d9aaE42178D1069307` |
| EmissionManager | `0xCaA80C8222e8A239F40c4e72293E849772a230D6` |
| EmissionVault | `0xBf30B72Ff8ad6bB4103A72272A2C3fa17194274b` |
| stKSKD Vault | `0xC86764586f2cF1D1014B88E51956965C6d7db524` |
| WrappedTokenGateway | `0xC8885FAa4A15e7f66a198666df469C9DD33c672d` |

| Token | Address |
|-------|---------|
| KSKD | `0x16d92794F5B81d2CdEd0F0958779A410401e6435` |
| USDC | `0xA5b8BF902b2844dA17d4506cc827F7F1681735E7` |
| USDT | `0x46346F49b4fe8c640c5FCdbed2d6741056FEB959` |
| WETH | `0x69790024D44504F05973E127197E6df17e283859` |
| cbBTC | `0xF2B48b6e560af8834622203a8EEff6960d6172De` |
| iKAS | `0x17Ec7E1768c813E2a3a9b0f94A35605CA520C242` |

### Igra Galleon Testnet (chain 38836) — KASKAD_NETWORK=testnet

- **RPC URL:** `https://galleon-testnet.igralabs.com:8545`
- **Subgraph Endpoint:** `https://testnet.kaskad.live/subgraphs/name/galleon-testnet-aave-v3`
- **Explorer:** `https://explorer.galleon-testnet.igralabs.com`

| Contract | Address |
|----------|---------|
| Pool Proxy (Aave V3) | `0xA1D84fc43f7F2D803a2d64dbBa4A90A9A79E3F24` |
| PoolAddressesProvider | `0x9DB9797733FE5F734724Aa05D29Fa39563563Af5` |
| UiPoolDataProvider | `0xbe38809914b552f295cD3e8dF2e77b3DA69cBC8b` |
| PriceOracle | `0xc1198A9d400306a0406fD3E3Ad67140b3D059f48` |
| KaskadGovernor | `0xE89b59a211C4645150830Bc63c112d01eE47e888` |
| RewardsController | `0x0eB9dc7DD4eDc2226a20093Ca0515D84b7529468` |
| ActivityTracker | `0xa11FbfB7E69c3D8443335d30c5E6271bEE78b128` |
| KaskadStrategy | `0x895016f79282D9A5C8faEA7FcB935310042fF836` |
| EmissionManager | `0xcbcb1c3be7f32bf718b702f7b1700c36058edd8b` |
| EmissionVault | `0x18E5d69862E088B1ca326ACf48615875DF1763Af` |
| stKSKD Vault | `0xbA98cd5cC5E99058834072B3428de126b433d594` |
| WrappedTokenGateway | `0xaeb50b9b0340f760ab7c17eafcde90971083b4f9` |

| Token | Address |
|-------|---------|
| KSKD | `0x2d17780a59044D49FeEf0AA9cEaB1B6e3161aFf7` |
| USDC | `0x32F59763c4b7F385DFC1DBB07742DaD4eeEccdb2` |
| WBTC | `0x9dAc4c79bE2C541BE3584CE5244F3942554D6355` |
| WETH | `0xB4129cEBD85bDEcdD775f539Ec8387619a0f1FAC` |
| WIKAS (iKAS) | `0xA7CEd4eFE5C3aE0e5C26735559A77b1e38950a14` |
| IGRA | `0x04443457b050BBaa195bb71Ef6CCDb519CcB1f0f` |

### Robinhood Chain (chain 4663) — separate read-only server

The Kaskad market on Robinhood Chain is served by its own MCP server, `node dist/robinhood-readonly.js`. It is not selected by `KASKAD_NETWORK`, takes no wallet key and exposes no write tool. Everything else in this guide (gas rules, subgraph, emissions, governance, transactions) describes Igra and does not apply to it.

- **RPC URL:** `https://rpc.mainnet.chain.robinhood.com`
- **Explorer:** `https://robinhoodchain.blockscout.com`
- **Signed price service:** `https://nuntius.kaskad.live/prices`

| Tool | Use for |
|------|---------|
| `getProtocolInfo` | Network, contract addresses, tool list, limitations |
| `getMarkets` | Every reserve at one block: APR/APY, totals, liquidity, utilization, caps, price, risk parameters |
| `getPosition` | Wallet balances and the account health the pool computes |
| `getProtocolModes` | Risk configuration per reserve and the price-oracle sentinel state |

| Contract | Address |
|----------|---------|
| Pool Proxy (Aave V3) | `0x91D1D9294a5e735746FA3e68BF88286cA6c485d5` |
| PoolAddressesProvider | `0x3e9a28d988eE889B47bF257F0e103960721475d0` |
| UiPoolDataProvider | `0x246d0527B89DA0126876De377666902647600EA9` |
| UiDataProviderWrapper | `0xD0aeCb6d38a09C33d02396ed2D3b0F7eDcF8F669` |
| PriceOracle | `0x1fB1Bb18297467181a0698D2BA332B95cD13FB30` |
| KaskadPriceOracle | `0xB4922b744cc395E05Cc962d55FA63FBab0599ec2` |

Reading its output:

- Every response describes one block (`blockNumber`, `capturedAt`). Read the reserve list from `getMarkets` or `getProtocolModes`; do not assume a fixed asset list.
- A `null` USD field means the on-chain oracle accepts no price for that reserve at that block with the signed updates this call offered. It is not zero. Check `priceSource` (`fresh-signed`, `stored`, `unavailable`), `oracle.unavailableAssets` and `oracle.signedPriceService`: when the price service was not readable, no update is offered and only reserves with a valid stored price are priced.
- A signed update the oracle does not accept does not fail the call: that reserve is reported as `stored` or `unavailable` and the other reserves are unaffected.
- If you read the UiPoolDataProvider directly instead of using these tools, `getReservesData` reports `priceInMarketReferenceCurrency` 0 for a reserve the oracle cannot price at that block. Treat 0 as no price.
- `oracle.reason` is a note, not an error. It names the unpriced reserves, the signed updates left out when the price service sends more than the 64 a call offers (`oracle.signedUpdatesReceived` against `oracle.signedUpdatesOffered`) and a price service that was not readable.
- `accountRisk: null` means the pool could not value the account; `accountRiskReason` explains it. Do not treat such an account as healthy or as having no debt: its balances are still listed under `positions`.
- `accountRisk.healthFactorBelowOne` is only the comparison of the pool's health factor with 1. Do not report it as "can be liquidated now": the pool also requires both reserves to be active, not paused and out of their liquidation grace period, the chosen collateral to be enabled as collateral for the account and the account to owe the chosen debt asset. While the health factor is at least 0.95 it also requires the price-oracle sentinel to allow liquidations (`sentinel.liquidationAllowed`); below 0.95 the pool does not consult the sentinel.
- A failed call has `isError: true` and a JSON body `{ "error", "code" }`.

---

## 1. Reading Data (The Graph & Subgraph)

The Subgraph is the fastest way to get human-readable, aggregated metrics. We have fixed the Nginx proxy to allow any GraphQL IDE or native cURL request to successfully query the interface without strict CORS `Access-Control-Allow-Headers` rules blocking it.

**Endpoint:** `https://testnet.kaskad.live/subgraphs/name/galleon-testnet-aave-v3` (testnet, used in the examples below); mainnet: `https://kaskad.live/subgraphs/name/igra-mainnet-aave-v3`.

### Example: Fetch Active Reserves
```bash
curl -s -X POST -H 'Content-Type: application/json' \
 https://testnet.kaskad.live/subgraphs/name/galleon-testnet-aave-v3 \
 -d '{"query": "{ reserves(first: 5) { id symbol decimals totalLiquidity totalCurrentVariableDebt } }"}'
```

### Example: Fetch User's Active Position (Balances & Debts)
```bash
curl -s -X POST -H 'Content-Type: application/json' \
 https://testnet.kaskad.live/subgraphs/name/galleon-testnet-aave-v3 \
 -d '{"query": "{ users(where: { id: \"<USER_WALLET_LOWERCASE>\" }) { id borrowedReservesCount reserves { reserve { symbol decimals } currentATokenBalance currentTotalDebt } } }"}'
```

### Example: Fetch Recent Liquidations
```bash
curl -s -X POST -H 'Content-Type: application/json' \
 https://testnet.kaskad.live/subgraphs/name/galleon-testnet-aave-v3 \
 -d '{"query": "{ liquidationCalls(first: 5, orderBy: timestamp, orderDirection: desc) { id timestamp principalAmount collateralAmount principalReserve { symbol } collateralReserve { symbol } user { id } liquidator } }"}'
```

---

## 2. Reading Data (On-Chain UiPoolDataProvider)

When subgraph data lags or is unavailable, use `UiPoolDataProvider` to get real-time multi-asset metrics in a single RPC call.

### Get Protocol Reserves Info
```bash
cast call 0xbe38809914b552f295cD3e8dF2e77b3DA69cBC8b \
 "getReservesData(address)" 0x9DB9797733FE5F734724Aa05D29Fa39563563Af5 \
 --rpc-url https://galleon-testnet.igralabs.com:8545
```

### Get User Reserve Data (Balances, Borrows)
```bash
cast call 0xbe38809914b552f295cD3e8dF2e77b3DA69cBC8b \
 "getUserReservesData(address,address)" 0x9DB9797733FE5F734724Aa05D29Fa39563563Af5 <USER_WALLET> \
 --rpc-url https://galleon-testnet.igralabs.com:8545
```

---

## 3. Protocol Operations (Writing Data)

To interact with the protocol, you **MUST** ensure the `gas-limit` is ample and `gas-price` is hardcoded to at least `2000 Gwei`.

*Note: `--legacy` flag may be required on some Igra RPC nodes.*

### 3.1. Approving the Pool
```bash
cast send <USDC_ADDRESS> \
 "approve(address,uint256)" 0xA1D84fc43f7F2D803a2d64dbBa4A90A9A79E3F24 <AMOUNT> \
 --rpc-url https://galleon-testnet.igralabs.com:8545 \
 --private-key $PRIVATE_KEY \
 --legacy --gas-price 2000gwei
```

### 3.2. Supplying Assets
```bash
cast send 0xA1D84fc43f7F2D803a2d64dbBa4A90A9A79E3F24 \
 "supply(address,uint256,address,uint16)" <ASSET_ADDRESS> <AMOUNT> <YOUR_WALLET> 0 \
 --rpc-url https://galleon-testnet.igralabs.com:8545 \
 --private-key $PRIVATE_KEY \
 --legacy --gas-price 2000gwei \
 --gas-limit 1700000
```

### 3.3. Borrowing Assets
```bash
cast send 0xA1D84fc43f7F2D803a2d64dbBa4A90A9A79E3F24 \
 "borrow(address,uint256,uint256,uint16,address)" <ASSET_ADDRESS> <AMOUNT> 2 0 <YOUR_WALLET> \
 --rpc-url https://galleon-testnet.igralabs.com:8545 \
 --private-key $PRIVATE_KEY \
 --legacy --gas-price 2000gwei \
 --gas-limit 1700000
```

### 3.4. Repaying Debt
```bash
cast send 0xA1D84fc43f7F2D803a2d64dbBa4A90A9A79E3F24 \
 "repay(address,uint256,uint256,address)" <ASSET_ADDRESS> <AMOUNT> 2 <YOUR_WALLET> \
 --rpc-url https://galleon-testnet.igralabs.com:8545 \
 --private-key $PRIVATE_KEY \
 --legacy --gas-price 2000gwei \
 --gas-limit 1700000
```

---

## 4. Ethers.js & Frontend Agents

```typescript
const tx = await pool.supply(
  asset, amount, user, 0,
  {
    maxPriorityFeePerGas: 2_000_000_000_000n, // 2000 Gwei Minimum!
    maxFeePerGas: 2_001_000_000_000n,
    type: 2,
    gasLimit: 1_700_000n, // 500K is insufficient — Galleon requires ~1.7M for pool ops
  }
);
await tx.wait();
```

---

## 5. Tokenomics Context for Agents

APY on Kaskad = **real yield** (borrower interest) + **KSKD emission incentives**. Without understanding the emission schedule and eligibility rules, agents will systematically misread yield signals.

---

### 5.1 KSKD Token Basics
- **Total supply:** 1,000,000,000 KSKD (fixed at deployment — no future minting)
- **FDV at launch:** $12.5M | **Day 1 price:** $0.0125
- **Mainnet address:** `0x16d92794F5B81d2CdEd0F0958779A410401e6435`
- **Testnet address:** `0x2d17780a59044D49FeEf0AA9cEaB1B6e3161aFf7`
- **Oracle:** Live price feed (Kaskad Oracle V1 — median of 6 sources) on mainnet.
- **Supported launch assets:** USDC, WETH, USDT, cbBTC, iKAS. **KSKD is NOT listed at TGE** (thin liquidity risk). Do not recommend KSKD as supply collateral at launch.

---

### 5.2 Emission Schedule (Immutable)
- **Emission vault:** 39% of total supply = 390,000,000 KSKD — hardcoded at deployment, **not governance-adjustable**
- **Epoch length:** 30 days (mainnet) / 4 days (testnet)

| Phase | Duration | Allocation (% of total supply) | Monthly rate |
|-------|----------|-------------------------------|--------------|
| Phase 1 | 0–6 months | 2% | ~0.33%/month |
| Phase 2 | 6–12 months | 4% | ~0.66%/month |
| Phase 3 | 12–18 months | 6% | ~1%/month |
| Phase 4 | 18–35 months | 27% | ~1.59%/month |

**Critical for agents:** Emission APY is highest in Phase 3–4 but the vault depletes. By month 36, emissions stop entirely. Yield recommendations must account for this decay — "high APY now" ≠ "high APY in 18 months."

---

### 5.3 Emission Split (Governance-Adjustable)
- **Bounded range:** 40–60% to suppliers / 40–60% to borrowers (cannot go outside this range)
- **Formula:** `E_t = E_sup(r_t) + E_bor(1 - r_t)` where `r_t ∈ [0.4, 0.6]`
- **Borrower emissions** are weighted by per-asset utilization: `E_bor,i ∝ TWAL_i / Cap_i`
- **Effect:** Underutilized assets receive reduced emissions. Unallocated borrower emissions are redirected to the DAO Treasury.

---

### 5.4 Eligibility Rules (What qualifies for emissions)

**Suppliers must:**
- Maintain minimum position ≥ $100 default (governance-adjustable, contract floor is $85)
- Maintain ≥ 90% uptime per epoch (adjustable ±2.5%, floor is 80%)
- Sustain position for full epoch — mid-epoch entry/exit reduces proportional allocation

**Borrowers must:**
- Maintain LTV ≥ 15% (floor, not adjustable below this)
- Maintain ≥ 50% uptime per epoch (floor, not adjustable below this)

**Agent implication:** Recommend opening positions at epoch start, not end. Partial-epoch participation yields proportionally less. Closing a supply position mid-epoch forfeits remaining emission allocation for that epoch.

---

### 5.5 Voter Eligibility (Governance Access)
To participate in governance, a user must **simultaneously**:
1. Hold an active supply or borrow position qualifying as a TVL Participant
2. Hold liquid-staked KSKD (staking is non-withdrawable during active voting epochs)
3. Have a history of validated votes (increases Loyalty Score over time)

**Voting power formula:** `Vp = λ1 · TVL_p,t + λ2 · (Stake_p,t + φ · ΣVotes_p)`

**Agent implication:** Staking KSKD for governance does NOT yield financial returns — it only confers governance influence. Do not model staking as yield.

---

### 5.6 Treasury Routing (Immutable)
- **65% of all protocol fees** → DAO Treasury Pool (governed by voters)
- **35%** → Operational Treasury (infrastructure, audits — no user distributions)
- Protocol revenue is **not** automatically recycled to LPs. DAO vote required for any allocation.

**DAO Treasury sub-allocations (governance-adjustable within bounds):**
- Incentives Distributor: min 50%, adjustable up to 80%
- Supply Adjustment Mechanism: min 15%, adjustable up to 20%
- Kaspa Core Funding Wallet: min 5%, adjustable up to 7.5%
- Epoch outflow cap: max 85% of DAO balance per epoch

---

### 5.7 Undistributed Emissions Recycling
When borrower utilization is below the active cap, unused emissions go to the DAO Treasury. Voters decide (within 35–65% bounds) to either:
- Recycle to next epoch's incentive distributor (boosts future APY)
- Send to Supply Adjustment Mechanism (removes from circulation)

---

### 5.8 Milestone Incentives (User Onboarding Phase — 18 months)
TVL milestone unlocks release additional non-KSKD incentives from a Growth Pool:

| Level | TVL Threshold | Allocation (% of Reserved Budget) |
|-------|--------------|-----------------------------------|
| 1 | $1M | 1.4% (one time) |
| 2 | $3M | 1.4% (one time) |
| 3 | $5M | 1.4% (one time) |
| 4 | $10M | 2.8% (one time) |
| 5 | $20M | 2.8% (one time) |
| 6 | $50M | 2.8% (one time) |
| 7 | $100M | 2.8% (one time) |

Milestones use TWAL/TWAP validation (time-weighted — no flash TVL manipulation), with cooldown periods and challenge windows. Distribution requires DAO vote after milestone verification.

---

### 5.9 Bounded Governance Parameters (sourced from DecisionParams.sol)
All parameters below are adjustable by DAO vote within the stated bounds only. **Call `getGovernanceParams()` for current live values.**

| Parameter | Source (DecisionParams.sol) | Floor | Ceiling |
|-----------|----------------------------|-------|---------|
| Emission split (supplier %) | `EMISSION_SUPPLIERS_SHARE_BPS` | 40% | 60% |
| Supplier min uptime | `TVL_MIN_SUPPLY_UPTIME_BPS` | 87.5% | 92.5% |
| Borrower min uptime | `BORROWER_MIN_UPTIME_BPS` | 50% | 55% |
| Borrower min LTV | `BORROWER_MIN_LTV_BPS` | 15% | 20% |
| Supplier min deposit (USD) | `TVL_MIN_SUPPLY_USD` | $85 | $115 |
| Undistributed emissions → next epoch | `UNDISTRIBUTED_TO_NEXT_EPOCH_BPS` | 35% | 65% |
| DAO revenue → TVL incentives | `DAO_TVL_INCENTIVES_SHARE_BPS` | 50% | 80% |
| DAO revenue → Supply Adjustment | `DAO_BURN_SHARE_BPS` | 15% | 20% |
| DAO revenue → Kaspa Core Funding | `DAO_KASPA_CORE_SHARE_BPS` | 5% | 7.5% |
| Milestone bonus split (TVL vs vested) | `MILESTONE_TVL_VS_VESTED_SHARE_BPS` | 35% | 65% |
| DAO epoch outflow cap | — | — | 85% of DAO balance |
| Supply Adjustment size cap | — | 5% | 5% of 30d avg vol |

**What governance CANNOT do:**
- Modify the 65/35 treasury split (hardcoded in routing contracts)
- Change the 39% emission vault allocation (immutable at deployment)
- Reduce any parameter below its contract-enforced floor
- Distribute treasury assets without: governance proposal → 48h timelock → 24h challenge window → execution

**stKSKD note:** The stKSKD vault is deployed at `0xC86764586f2cF1D1014B88E51956965C6d7db524` on mainnet and `0xbA98cd5cC5E99058834072B3428de126b433d594` on testnet. Staking KSKD grants governance eligibility (checked by `isEligibleBorrower`/`isEligibleSupplier` on the activity tracker). Borrowing against stKSKD as collateral is **not yet enabled** — do not model stKSKD as usable collateral.

---

### 5.10 Token Distribution (for context)

| Category | Allocation |
|----------|-----------|
| Activity Incentives (emission vault) | min 39% |
| Ecosystem Liquidity (10% DEX + 8% listings) | 18% |
| Community & Ecosystem Dev Phase 1 | up to 20% |
| Team | 12.5% (0% at TGE, 9-month cliff, 36-month vesting) |
| Advisors | up to 3% |
| Community Phase 2 | up to 3.26% |
| Institutional Participation | 3% |
| Commitment Incentives | 1.24% |

