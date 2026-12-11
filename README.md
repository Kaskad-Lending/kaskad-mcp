# kaskad-mcp

MCP (Model Context Protocol) server for **Kaskad Protocol** — reads live on-chain state from the Igra Galleon Testnet, executes transactions, and exposes tokenomics data via 17 tools.

A second, independent entry point, `dist/robinhood-readonly.js`, serves the Kaskad market on **Robinhood Chain** with four read-only tools and no wallet. See [Robinhood Chain (read-only)](#robinhood-chain-read-only).

## Tools

| Tool | Description |
|------|-------------|
| `getMarkets` | Live APY, utilization, liquidity for all active reserves |
| `getPosition` | Wallet collateral, debt, health factor, supplied/borrowed positions, staking balance |
| `getGovernanceParams` | Live DAO-voted parameters from KaskadGovernor (emission split, eligibility thresholds, treasury ratios) |
| `getEmissions` | KSKD emission state: epoch, vault depletion, supplier/borrower split, TWAL TVL |
| `getUserRewards` | Claimable KSKD rewards for a wallet address |
| `getProtocolInfo` | Static metadata + full AGENTS.md integration guide |
| `getHistory` | Subgraph data: liquidations, APY snapshots, user transaction history |
| `getStakingInfo` | stKSKD vault state for a wallet: stKSKD balance, KSKD wallet balance, holding duration |
| `checkHealthFactor` | Checks a wallet's health factor against a threshold; returns `alert: true` when it is below |
| `supply` | Supply an asset into the lending pool |
| `borrow` | Borrow an asset against collateral |
| `repay` | Repay outstanding debt |
| `withdraw` | Withdraw supplied assets |
| `setCollateral` | Enable or disable an asset as collateral for the connected wallet |
| `stakeKSKD` | Stake KSKD into the stKSKD vault (1:1) |
| `unstakeKSKD` | Redeem stKSKD shares back to KSKD (1:1) |
| `claimRewards` | Claim all accrued KSKD rewards for the MCP wallet |

## Quick Start

```bash
npm install
npm run build
npm test        # builds, then runs every test against local stand-ins on 127.0.0.1 (no public network)
node dist/index.js                 # Igra server
node dist/robinhood-readonly.js    # Robinhood Chain read-only server
```

## Wallet Setup

> Applies to the Igra server (`dist/index.js`) only. The Robinhood Chain server takes no key.

> **Security — read before proceeding**
> 
> The MCP server requires a private key to sign transactions. **Always use a dedicated testnet wallet with no real funds.** Never use a wallet that holds mainnet assets.
>
> **Never commit your private key to git.** The `credentials/` directory is gitignored.

The server requires a wallet private key to sign transactions. **Use `MCP_WALLET_KEY` — it is the only recommended method.**

**Recommended — Environment variable**
```bash
export MCP_WALLET_KEY=0xYOUR_TESTNET_PRIVATE_KEY
node dist/index.js
```

For MCP clients (Claude Desktop, OpenClaw, etc.), inject it via the `env` block in your client config (see MCP Client Config section below). The key never touches the filesystem.

> **Why not `wallet.json`?**
> The server also supports `credentials/wallet.json` and `~/.kaskad-mcp/wallet.json` as fallback paths for local development convenience. However, Anton (SC Architect) flagged these as an unnecessary attack surface — file-based key storage introduces git-commit risk, filesystem exposure, and misconfigured permission vectors. **Do not use `wallet.json` in any shared, CI, or production-adjacent environment.** If you must use a file locally, ensure `credentials/` stays gitignored (it is by default) and restrict file permissions (`chmod 600`).

> **Trust boundary:** The server enforces a minimum 100 iKAS reserve in the wallet at all times (to cover gas fees).

## MCP Client Config

Add to your MCP client (e.g. Claude Desktop `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "kaskad": {
      "command": "node",
      "args": ["/path/to/kaskad-mcp/dist/index.js"],
      "env": {
        "MCP_WALLET_KEY": "0xYOUR_PRIVATE_KEY"
      }
    }
  }
}
```

## Network

The Igra server (`dist/index.js`) serves one network per process. `KASKAD_NETWORK=mainnet` selects Igra Mainnet; any other value, or none, selects Igra Galleon Testnet.

| Property | Igra Mainnet | Igra Galleon Testnet |
|----------|--------------|----------------------|
| `KASKAD_NETWORK` | `mainnet` | unset or any other value |
| Chain ID | 38833 | 38836 |
| RPC | `https://rpc.igralabs.com:8545` | `https://galleon-testnet.igralabs.com:8545` |
| Explorer | `https://explorer.igralabs.com` | `https://explorer.galleon-testnet.igralabs.com` |
| dApp | `https://app.kaskad.live` | `https://testnet.kaskad.live` |
| Subgraph | `https://kaskad.live/subgraphs/name/igra-mainnet-aave-v3` | `https://testnet.kaskad.live/subgraphs/name/galleon-testnet-aave-v3` |
| Signed prices | `https://nuntius.kaskad.live/prices` | not requested |

> **Gas note:** Igra Galleon requires a minimum gas price of 2000 Gwei; the server sends every transaction at 2000 Gwei on either network. `eth_estimateGas` underestimates, so each transaction is sent with a fixed gas limit set per operation; only the aToken approval before a native iKAS withdrawal is estimated.

### Environment variables

| Variable | Network | Effect |
|----------|---------|--------|
| `KASKAD_NETWORK` | both | `mainnet` selects Igra Mainnet; anything else selects the testnet. |
| `KASKAD_CHAIN_ID` | mainnet | Expected chain id, default 38833. Signed prices are requested only for 38833. On mainnet a value that is not a positive integer stops the server; the testnet does not read it. |
| `KASKAD_SIGNED_PRICES_URL` | mainnet | Signed price service, default `https://nuntius.kaskad.live/prices`. On mainnet a value that is not an http(s) URL stops the server; the testnet does not read it. |
| `KASKAD_CONTRACT_UI_DATA_PROVIDER_WRAPPER` | both | UiDataProviderWrapper address, used for signed prices on mainnet. Mainnet default `0x072f25f17f8b31a77e7B0e0E4ec10a3E1d75cd1e`; no testnet default. |
| `KASKAD_RPC_URL`, `KASKAD_SUBGRAPH_URL`, `KASKAD_DAPP_URL`, `KASKAD_EXPLORER_URL`, `KASKAD_DOCS_URL` | mainnet | Endpoint overrides. |
| `KASKAD_CONTRACT_PRICE_ORACLE`, `KASKAD_CONTRACT_POOL_PROXY`, `KASKAD_CONTRACT_POOL_ADDRESSES_PROVIDER`, `KASKAD_CONTRACT_UI_POOL_DATA_PROVIDER`, `KASKAD_CONTRACT_REWARDS_CONTROLLER`, `KASKAD_CONTRACT_ACTIVITY_TRACKER`, `KASKAD_CONTRACT_KASKAD_STRATEGY`, `KASKAD_CONTRACT_ST_KSKD_VAULT`, `KASKAD_CONTRACT_GOVERNOR`, `KASKAD_CONTRACT_EMISSION_MANAGER`, `KASKAD_CONTRACT_EMISSION_VAULT`, `KASKAD_CONTRACT_WRAPPED_TOKEN_GATEWAY` | mainnet | Contract address overrides. |
| `KASKAD_TOKEN_KSKD`, `KASKAD_TOKEN_USDC`, `KASKAD_TOKEN_USDT`, `KASKAD_TOKEN_WETH`, `KASKAD_TOKEN_CBBTC`, `KASKAD_TOKEN_IKAS` | mainnet | Token address overrides; `getMarkets` lists only the reserves of these tokens. |
| `MCP_WALLET_KEY` | both | Private key for the write tools (see Wallet Setup). |
| `MCP_HEALTH_PORT` | both | Port of the health HTTP endpoint, default 3001. |
| `RPC_URL` | both | Overrides the RPC of `stakeKSKD`, `unstakeKSKD` and `getStakingInfo` only. |

On the testnet, addresses and endpoints are built in and the mainnet-only variables have no effect.

### Reading the results

`getMarkets`, `getPosition` and `checkHealthFactor` mark every value they could not read: `status`, `gaps`, `priceSource` and `accountPriceSource` give the provenance, `null` means not read (never zero), and a result with an `error` key carries no data to act on. The full rules are in [AGENTS.md → Igra output semantics](AGENTS.md#igra-output-semantics).

## Contract Addresses (Igra Galleon Testnet)

Mainnet addresses are listed in AGENTS.md; `getProtocolInfo` returns the addresses of the configured network.

| Contract | Address |
|----------|---------|
| Pool | `0xA1D84fc43f7F2D803a2d64dbBa4A90A9A79E3F24` |
| PoolAddressesProvider | `0x9DB9797733FE5F734724Aa05D29Fa39563563Af5` |
| PriceOracle | `0xc1198A9d400306a0406fD3E3Ad67140b3D059f48` |
| UIPoolDataProvider | `0xbe38809914b552f295cD3e8dF2e77b3DA69cBC8b` |
| RewardsController | `0x0eB9dc7DD4eDc2226a20093Ca0515D84b7529468` |
| ActivityTracker | `0xa11FbfB7E69c3D8443335d30c5E6271bEE78b128` |
| KaskadStrategy | `0x895016f79282D9A5C8faEA7FcB935310042fF836` |
| EmissionManager | `0xcbcb1c3be7f32bf718b702f7b1700c36058edd8b` |
| EmissionVault | `0x18E5d69862E088B1ca326ACf48615875DF1763Af` |
| KaskadGovernor | `0xE89b59a211C4645150830Bc63c112d01eE47e888` |
| stKSKD Vault | `0xbA98cd5cC5E99058834072B3428de126b433d594` |
| WrappedTokenGateway | `0xaeb50b9b0340f760ab7c17eafcde90971083b4f9` |

| Token | Address |
|-------|---------|
| USDC | `0x32F59763c4b7F385DFC1DBB07742DaD4eeEccdb2` |
| WETH | `0xB4129cEBD85bDEcdD775f539Ec8387619a0f1FAC` |
| WBTC | `0x9dAc4c79bE2C541BE3584CE5244F3942554D6355` |
| IGRA | `0x04443457b050BBaa195bb71Ef6CCDb519CcB1f0f` |
| WIKAS (iKAS) | `0xA7CEd4eFE5C3aE0e5C26735559A77b1e38950a14` |
| KSKD | `0x2d17780a59044D49FeEf0AA9cEaB1B6e3161aFf7` |

## Robinhood Chain (read-only)

`dist/robinhood-readonly.js` is a separate MCP server for the Kaskad market on Robinhood Chain. It constructs no signer, its code reads no environment variable, and it loads no module of the Igra server.

```bash
npm run build
node dist/robinhood-readonly.js
```

Start it with `node` as shown. `npm run start:robinhood-readonly` prints a banner on stdout, which is the MCP channel; add `-s` if you need the script.

```json
{
  "mcpServers": {
    "kaskad-robinhood": {
      "command": "node",
      "args": ["/path/to/kaskad-mcp/dist/robinhood-readonly.js"]
    }
  }
}
```

There is no `env` block: this server takes no key.

| Tool | Description |
|------|-------------|
| `getProtocolInfo` | Static metadata: network, contract addresses, tool list, limitations |
| `getMarkets` | Every reserve at one block: supply/borrow APR and APY, totals, available liquidity, utilization, caps, price and risk parameters |
| `getPosition` | Supplied and borrowed balances of a wallet, with account health as the pool computes it |
| `getProtocolModes` | Risk configuration per reserve (LTV, liquidation threshold and bonus, caps, isolation and siloed flags) and the price-oracle sentinel state |

| Property | Value |
|----------|-------|
| Chain ID | 4663 |
| Network | Robinhood Chain |
| RPC | `https://rpc.mainnet.chain.robinhood.com` |
| Explorer | `https://robinhoodchain.blockscout.com` |
| Signed price service | `https://nuntius.kaskad.live/prices` |

| Contract | Address |
|----------|---------|
| Pool | `0x91D1D9294a5e735746FA3e68BF88286cA6c485d5` |
| PoolAddressesProvider | `0x3e9a28d988eE889B47bF257F0e103960721475d0` |
| UiPoolDataProvider | `0x246d0527B89DA0126876De377666902647600EA9` |
| UiDataProviderWrapper | `0xD0aeCb6d38a09C33d02396ed2D3b0F7eDcF8F669` |
| PriceOracle | `0x1fB1Bb18297467181a0698D2BA332B95cD13FB30` |
| KaskadPriceOracle | `0xB4922b744cc395E05Cc962d55FA63FBab0599ec2` |

The reserve list is not hardcoded: `getMarkets` and `getProtocolModes` read it from the pool on every call.

### How it reads

- **One block per call.** A call checks `eth_chainId` against 4663, pins the latest block and makes every `eth_call` at that block. Each response carries `blockNumber` and `capturedAt`.
- **Prices are pull-based.** Signed prices come from the price service and are applied only inside an `eth_call` simulation; nothing is submitted. `priceSource` is `fresh-signed` when the on-chain oracle accepts the offered update at the pinned block, `stored` when the feed already holds a valid price, and `unavailable` otherwise. An update the oracle does not accept does not fail the call: that reserve is reported as `stored` or `unavailable` and the other reserves are unaffected. USD fields of an unpriced reserve are `null`, never `0`. `oracle.unavailableAssets` lists the unpriced reserves. `oracle.signedPriceService` reports whether the service was readable: `ok`, `unreachable`, `http_error`, `malformed` or `too_large` (a response above 1 MiB is not read).
- **At most 64 signed updates per call.** `oracle.signedUpdatesReceived` counts the well-formed updates in the service response and `oracle.signedUpdatesOffered` those passed to the oracle. Updates for the asset ids of the pool's own price feeds are offered first, the rest follow in service order. When some are left out, `oracle.reason` says how many.
- **Account health comes from the pool.** `accountRisk` holds the values the pool computes, including `healthFactorWad`. `healthFactorBelowOne` is only the comparison of that health factor with 1. It does not say a liquidation call would succeed: the pool also requires both reserves to be active, not paused and out of their liquidation grace period, the chosen collateral to be enabled as collateral for the account and the account to owe the chosen debt asset. While the health factor is at least 0.95 it also requires the price-oracle sentinel to allow liquidations (`sentinel.liquidationAllowed`); below 0.95 the pool does not consult the sentinel. When the pool cannot value the account because an asset it holds has no accepted price, `accountRisk` is `null` and `accountRiskReason` says why; the server does not substitute its own estimate.
- **Four RPC methods.** The provider sends `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber` and `eth_call`, and refuses any other method before it leaves the process.
- **Errors.** A failed call returns `isError: true` with `{ "error": "...", "code": "..." }`. Codes: `invalid_address`, `unknown_tool`, `chain_mismatch`, `rpc_unavailable`, `contract_error`, `method_not_allowed`, `timeout`, `internal_error`. The message never quotes a remote endpoint; the raw cause goes to stderr. A call is bounded by a 30 s deadline and closes its RPC connections when it ends.
- **Not available on Robinhood Chain.** Write tools, emissions, governance and indexed data (past liquidations, APY snapshots, per-wallet transactions).

## Architecture

```
src/
├── abi/              # ABI JSON fragments from Foundry artifacts
├── config.ts         # Network selection, env overrides, addresses, token registry, dead pool list, Igra timeouts
├── contracts.ts      # Re-exports config.ts
├── rpc.ts            # Raw JSON-RPC client at `latest` (fetch-based, no ethers Provider)
├── typed-contracts.ts # Typed wrappers (Pool, Oracle, ERC20, Governor, Rewards, etc.)
├── read-state.ts     # status / gaps types and helpers of the Igra read tools
├── igra-provider.ts  # Read-only provider: chain id check, block pinning, deadlines
├── igra-prices.ts    # Signed price fetch, checks and updatePrice simulation
├── igra-consumer.ts  # Wrapper simulations: signed reserve prices and account data; stored base check
├── index.ts          # MCP server + health HTTP endpoint
├── robinhood-config.ts   # Robinhood Chain constants, tool and RPC-method enums, read-only provider
├── robinhood-codec.ts    # Pure conversions, signed-price payload parsing, error type
├── robinhood-read.ts     # Block-pinned reads: markets, position, protocol modes
├── robinhood-readonly.ts # Robinhood Chain read-only MCP server (separate entry point)
└── tools/
    ├── getMarkets.ts
    ├── getPosition.ts
    ├── checkHealthFactor.ts
    ├── getGovernanceParams.ts
    ├── getTokenomics.ts     # getEmissions + getUserRewards
    ├── getHistory.ts        # Subgraph queries
    ├── getProtocolInfo.ts
    ├── manageStaking.ts     # stakeKSKD/unstakeKSKD/getStakingInfo
    ├── claimRewards.ts
    ├── monitor.ts           # Standalone monitoring script, not an MCP tool
    └── executeTransaction.ts # supply/borrow/repay/withdraw/setCollateral
```

## Maintenance Notes

- **APY formula:** `currentLiquidityRate` from `getReserveData` is in RAY (1e27). `rate / 1e25 = APY%`. Do NOT multiply by seconds_per_year.
- **Dead pools:** On the testnet, 7 deprecated reserve addresses from prior deploys are left out of `getMarkets` and `getPosition`. The mainnet list is empty.
- **iKAS:** Native gas token. Balance via `provider.getBalance()`, not ERC20. WIKAS is the wrapped form used by the pool.
- **Address updates:** After testnet redeploy, re-extract from dApp bundle (`/assets/index-*.js`) and update `src/config.ts`.
