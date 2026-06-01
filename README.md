# Swappiness — Stellar Path Payment Explore

Proof-of-concept for **bulk, multi-recipient, multi-token transfers** on Stellar using `pathPaymentStrictReceive`. The sender only holds XLM; each recipient receives a different token at a **locked output amount**. Liquidity is provided through AMM pools that this codebase seeds on testnet itself.

## Roles in `.env`

The setup deliberately separates responsibilities across accounts, following Stellar best practice (issuer ≠ distributor ≠ user). Each secret is a Stellar testnet keypair (format `S...`).

| Env var | Account | Role |
|---|---|---|
| `ASSET_ISSUER_SECRET` | **Issuer** | Mints the mock USDT/EURT/IDRT supply once and is then practically untouched. In production: store extra tightly (HSM/multisig) — if the key leaks, an attacker can mint unlimited supply. |
| `PLATFORM_SECRET` | **Platform** | Distributor + LP + fee collector. Holds the mock token supply, seeds the AMM pools, and receives the 0.30% fee on every transfer. This is the account that earns revenue. |
| `SENDER_SECRET` | **Sender** | A regular user. Only holds XLM (funded by friendbot). Signs and executes the bulk path payment to multiple recipients. |
| `RECEIVER_SECRET` | **Receiver 1** | Receives mock USDT (1-hop direct XLM/USDT). |
| `RECEIVER_SECRET_2ND` | **Receiver 2** | Receives mock EURT (2-hop XLM → USDT → EURT). |
| `RECEIVER_SECRET_3RD` | **Receiver 3** | Receives mock IDRT (2-hop XLM → USDT → IDRT). |

Any account that does not yet exist on the ledger will be auto-funded via Friendbot the first time a script needs it. Receivers without a trustline to their destination token will also get one created automatically as a pre-flight step in `get-transfer-quote.ts`.

> Why this separation matters: if the platform key (operational, frequently used) were also the issuer, leaking it would let an attacker mint unlimited mock tokens. Keeping `ASSET_ISSUER_SECRET` cold after the one-time mint is the security posture this codebase enforces.

## Installation

Requires [Bun](https://bun.com) (v1.3+ recommended).

```bash
git clone <repo-url> stellar-path-payment-explore
cd stellar-path-payment-explore

bun install

cp .env.example .env
```

Now fill in `.env`. For each variable above, generate one Stellar testnet keypair. The fastest way: use [Stellar Laboratory](https://laboratory.stellar.org/#account-creator?network=test) → "Generate keypair", then copy the **secret key** (the one starting with `S...`) into the matching line in `.env`. No manual funding required — scripts will hit Friendbot automatically when needed.

```env
ASSET_ISSUER_SECRET="S..."
PLATFORM_SECRET="S..."
SENDER_SECRET="S..."
RECEIVER_SECRET="S..."
RECEIVER_SECRET_2ND="S..."
RECEIVER_SECRET_3RD="S..."
```

> Six keypairs in total: 1 issuer + 1 platform + 1 sender + 3 receivers. All scripts target **Stellar testnet** (`horizon-testnet.stellar.org`). No real funds are at risk.

## Test flow

Run the scripts in this order. Each script is idempotent — safe to re-run; on-chain state is checked and finished work is skipped.

### 1. Create mock tokens

```bash
bun run src/create-mock-tokens.ts
```

Mints three mock assets (USDT, EURT, IDRT) from **ASSET_ISSUER** to **PLATFORM** in a single atomic transaction. Platform creates a trustline to each new asset, then the issuer sends the initial supply. Pre-flight friendbots platform and issuer if they do not yet exist on the ledger. Idempotency is per-token: if PLATFORM already trusts an asset, that token is skipped.

### 2. Fill liquidity pools

```bash
bun run src/fill-liquidity.ts
```

Platform becomes the initial LP by seeding three AMM pools:

- **XLM / USDT** — the gateway from the sender's source token to the hub
- **EURT / USDT** — EUR spoke
- **IDRT / USDT** — IDR spoke

A hub-and-spoke topology with USDT as the hub keeps capital usage low — path payments from XLM to EURT/IDRT route automatically through USDT in two hops. Pools that already have liquidity (`total_shares > 0`) are skipped.

Target prices for the initial deposit are set via the `RATES` constant at the top of the script (XLM = $0.30, EUR = $1.08, USD = Rp 16,000). Adjust these to current market rates before running.

### 3. Verify pools (optional)

```bash
bun run src/verify-pools.ts
```

Queries Horizon directly to confirm all three pools exist, reserves match what we deposited, and `total_shares > 0`. Useful when the testnet block explorer's UI is confusing.

### 4. Get a transfer quote

```bash
bun run src/get-transfer-quote.ts
```

Quotes a bulk transfer to three recipients at once:

- Receiver 1 → 10 USDT (1-hop direct XLM/USDT)
- Receiver 2 → 50 EURT (2-hop XLM → USDT → EURT)
- Receiver 3 → 50,000 IDRT (2-hop XLM → USDT → IDRT)

What it does:

- Pre-flight: creates each receiver's trustline to its destination token if missing (auto-friendbots receiver accounts that don't exist yet).
- **AMM simulator**: fetches each pool's reserves once, then walks each recipient's path sequentially while mutating local pool state using the constant-product formula `(x·Δy) / (0.997·(y−Δy))`. This makes the quote correct for batches — recipient 2 already "sees" the pool state left by recipient 1, and so on. Without this, naive per-recipient quoting under-estimates and submit fails with `op_over_source_max`.
- Computes the platform fee (0.30% of subtotal XLM), the network fee, and a 0.5% slippage ceiling.
- Prints a reconciling breakdown: clean per-token market rate + subtotal swap + platform fee + network fee = total.
- Saves the result to `quote.json` (60-second TTL).

### 5. Submit the transfer

```bash
bun run src/submit-transfer.ts
```

Reads `quote.json`, rejects it if expired, checks that the sender's XLM balance covers the worst-case total, then builds a single atomic transaction containing:

- 3× `pathPaymentStrictReceive` (one op per receiver) with `destAmount` locked and `sendMax` from the quote
- 1× `payment` of XLM to the platform as the fee

Signs with the sender's key and broadcasts to Horizon. Output: transaction hash + explorer link. Atomic guarantee — if any single op fails, the entire transaction rolls back and no recipient is paid halfway.

## Additional notes

- **Network.** Everything runs on Stellar testnet. Switching to mainnet is two constants in `src/lib/swappiness-core.ts` — `HORIZON_URL` and `NETWORK_PASSPHRASE`. No business logic changes.
- **Mock tokens vs. anchor assets.** `src/lib/swappiness-core.ts` also exports `USDC` and `USDT` from third-party testnet anchors (issuers `GA5ZSE…` and `GAHPYW…`). These can be used as an alternative if you want to test against liquidity that's not your own.
- **Stellar AMM fees.** Pool swaps charge a fixed 30 bps (`LiquidityPoolFeeV18`) per swap, on top of the platform's own 30 bps fee. Effective cost ≈ 0.6% for a 1-hop transfer, ≈ 0.9% for a 2-hop transfer. This is protocol-level and non-negotiable — a product design fact to remember when pricing.
- **Stellar is not EVM.** No smart contracts are deployed. Every primitive used here (path payment, AMM, multi-op atomic tx) is built into the L1 protocol.
