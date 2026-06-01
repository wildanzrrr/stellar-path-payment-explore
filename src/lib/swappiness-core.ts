// Swappiness core — quote + build ops untuk bulk multi-token disperse di Stellar.
// Pakai pathPaymentStrictReceive: lock amount OUT, sendMax dinamis untuk slippage,
// + satu op fee ke akun platform. Semua dalam satu transaksi atomic.

import {
  Horizon,
  Operation,
  Asset,
  Networks,
  BASE_FEE,
  Keypair,
  LiquidityPoolAsset,
  LiquidityPoolFeeV18,
  getLiquidityPoolId,
  type xdr,
} from "@stellar/stellar-sdk";

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------

export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const NETWORK_PASSPHRASE = Networks.TESTNET;

export const SLIPPAGE = 0.005; // 0.5% — quote sudah akurat lewat AMM simulator,
// slippage tipis ini cuma jaga-jaga rounding stroop & race condition pool.
export const FEE_BPS = 30; // 0.30% fee platform
export const FEE_IN_STABLECOIN = false; // false = fee XLM (simpel)
export const QUOTE_TTL_MS = 60_000; // quote berlaku 60 detik

// Address platform & issuer di-derive dari secret di .env.
// PLATFORM: distributor + LP + fee collector (operasional).
// ISSUER  : akun terpisah yang cuma mint mock token. Best practice Stellar.
if (!process.env.PLATFORM_SECRET) throw new Error("Set PLATFORM_SECRET di .env");
if (!process.env.ASSET_ISSUER_SECRET) throw new Error("Set ASSET_ISSUER_SECRET di .env");
export const PLATFORM_KEYPAIR = Keypair.fromSecret(process.env.PLATFORM_SECRET);
export const PLATFORM_ACCOUNT = PLATFORM_KEYPAIR.publicKey();
export const ASSET_ISSUER_KEYPAIR = Keypair.fromSecret(process.env.ASSET_ISSUER_SECRET);
export const ASSET_ISSUER_ACCOUNT = ASSET_ISSUER_KEYPAIR.publicKey();

export const server = new Horizon.Server(HORIZON_URL);

export const SOURCE_ASSET = Asset.native(); // user pegang XLM

// Issuer testnet dengan orderbook XLM yang aktif (anchor pihak ketiga).
export const USDC = new Asset(
  "USDC",
  "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
);
export const USDT = new Asset(
  "USDT",
  "GAHPYWLK6YRN7CVYZOO4H3VDRZ7PVF5UJGLZCSPAEIKJE2XSWF5LAGER",
);

// Mock token — issuer = ASSET_ISSUER_ACCOUNT (akun terpisah dari platform).
// Tiga code berbagi satu issuer; (code, issuer) tetap jadi identity asset.
export const MOCK_USDT = new Asset("USDT", ASSET_ISSUER_ACCOUNT);
export const MOCK_EURT = new Asset("EURT", ASSET_ISSUER_ACCOUNT);
export const MOCK_IDRT = new Asset("IDRT", ASSET_ISSUER_ACCOUNT);

export const FEE_ASSET = USDC;

// ---------------------------------------------------------------------------
// Tipe (serializable)
// ---------------------------------------------------------------------------

export interface AssetRef {
  code: string;
  issuer?: string;
}

export interface RecipientInput {
  destination: string;
  destAsset: AssetRef;
  destAmount: string;
}

export interface QuotedPayout extends RecipientInput {
  estimatedSend: string;
  sendMax: string;
  rateXlmPerUnit: string; // rate pasar bersih (tanpa fee)
  path: AssetRef[];
}

export interface FeeQuote {
  asset: AssetRef;
  amount: string;
  bps: number;
  sourceCostXlm: string;
}

export interface QuoteBreakdown {
  subtotalSwapXlm: string;
  feeSourceXlm: string;
  networkFeeXlm: string;
  totalEstimatedXlm: string;
  totalMaxXlm: string;
}

export interface TransferQuote {
  sourceAsset: AssetRef;
  payouts: QuotedPayout[];
  fee: FeeQuote;
  breakdown: QuoteBreakdown;
  totalSourceMax: string;
  createdAt: number;
  expiresAt: number;
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

export function toRef(a: Asset): AssetRef {
  return a.isNative() ? { code: "XLM" } : { code: a.getCode(), issuer: a.getIssuer() };
}

export function fromRef(r: AssetRef): Asset {
  return r.issuer ? new Asset(r.code, r.issuer) : Asset.native();
}

// ---------------------------------------------------------------------------
// AMM simulator — quote akurat untuk batch yg share pool
// ---------------------------------------------------------------------------
//
// Masalah quote naive: tiap recipient di-quote independen pakai state pool awal.
// Tapi eksekusi atomic = sekuensial; op pertama menggeser pool, op berikutnya
// kena state yg sudah bergeser. Hasilnya `op_over_source_max` di batch.
//
// Solusinya: fetch reserves tiap pool sekali, walk path tiap recipient secara
// berurutan, hitung amountIn pakai constant-product (x*y=k, fee 0.3%), lalu
// update reserves lokal. Quote berikutnya kena state pool yg sudah update.

function assetKey(a: Asset): string {
  return a.isNative() ? "native" : `${a.getCode()}:${a.getIssuer()}`;
}

function poolIdFor(a: Asset, b: Asset): string {
  const [first, second] = Asset.compare(a, b) <= 0 ? [a, b] : [b, a];
  const poolAsset = new LiquidityPoolAsset(first, second, LiquidityPoolFeeV18);
  return getLiquidityPoolId(
    "constant_product",
    poolAsset.getLiquidityPoolParameters(),
  ).toString("hex");
}

// Stellar AMM: (x + 0.997·Δx)·(y − Δy) = x·y  →  Δx = x·Δy / (0.997·(y − Δy))
function ammAmountIn(reserveIn: number, reserveOut: number, amountOut: number): number {
  if (amountOut >= reserveOut) {
    throw new Error(
      `Output ${amountOut} melebihi reserve pool ${reserveOut}. Likuiditas tidak cukup.`,
    );
  }
  const feeFactor = 1 - LiquidityPoolFeeV18 / 10_000; // 0.997
  return (reserveIn * amountOut) / (feeFactor * (reserveOut - amountOut));
}

// State pool yg di-mutate selama simulasi batch. Key: poolId hex.
type PoolStateMap = Map<string, Map<string, number>>;

async function getOrFetchPool(
  states: PoolStateMap,
  a: Asset,
  b: Asset,
): Promise<{ id: string; reserves: Map<string, number> }> {
  const id = poolIdFor(a, b);
  let reserves = states.get(id);
  if (!reserves) {
    const pool = await server.liquidityPools().liquidityPoolId(id).call();
    reserves = new Map();
    for (const r of pool.reserves) reserves.set(r.asset, Number(r.amount));
    states.set(id, reserves);
  }
  return { id, reserves };
}

async function quoteOneSimulated(
  recipient: RecipientInput,
  states: PoolStateMap,
): Promise<QuotedPayout> {
  const destAsset = fromRef(recipient.destAsset);

  // 1) Cari path lewat Horizon (cuma untuk rute; angka source-nya kita hitung sendiri).
  const { records } = await server
    .strictReceivePaths([SOURCE_ASSET], destAsset, recipient.destAmount)
    .call();
  if (records.length === 0) {
    throw new Error(
      `Tidak ada rute likuiditas XLM -> ${recipient.destAsset.code} untuk ${recipient.destAmount}.`,
    );
  }
  const best = records.reduce((a, b) =>
    Number(a.source_amount) <= Number(b.source_amount) ? a : b,
  );
  const intermediates = best.path.map((p) =>
    p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!),
  );

  // 2) Walk path mundur dari destAmount, simulasi tiap hop.
  const sequence: Asset[] = [SOURCE_ASSET, ...intermediates, destAsset];
  let outAmount = Number(recipient.destAmount);
  for (let i = sequence.length - 1; i > 0; i--) {
    const inAsset = sequence[i - 1];
    const outAsset = sequence[i];
    const { reserves } = await getOrFetchPool(states, inAsset, outAsset);
    const reserveIn = reserves.get(assetKey(inAsset));
    const reserveOut = reserves.get(assetKey(outAsset));
    if (reserveIn == null || reserveOut == null) {
      throw new Error(`Reserve hilang untuk hop ${assetKey(inAsset)} → ${assetKey(outAsset)}`);
    }
    const inAmount = ammAmountIn(reserveIn, reserveOut, outAmount);
    // Update state pool lokal: input bertambah, output berkurang.
    reserves.set(assetKey(inAsset), reserveIn + inAmount);
    reserves.set(assetKey(outAsset), reserveOut - outAmount);
    outAmount = inAmount;
  }

  const estimatedSend = outAmount.toFixed(7);
  const sendMax = (outAmount * (1 + SLIPPAGE)).toFixed(7);
  const rateXlmPerUnit = (outAmount / Number(recipient.destAmount)).toFixed(7);
  const path: AssetRef[] = intermediates.map(toRef);

  return { ...recipient, estimatedSend, sendMax, rateXlmPerUnit, path };
}

export async function getTransferQuote(
  recipients: RecipientInput[],
): Promise<TransferQuote> {
  if (recipients.length === 0) throw new Error("Tidak ada penerima.");
  if (recipients.length > 100) throw new Error("Max 100 penerima per transaksi.");

  // SEKUENSIAL, bukan Promise.all: tiap recipient harus lihat state pool yg sudah
  // dimutate oleh recipient sebelumnya. Inilah inti AMM simulator.
  const poolStates: PoolStateMap = new Map();
  const payouts: QuotedPayout[] = [];
  for (const r of recipients) {
    payouts.push(await quoteOneSimulated(r, poolStates));
  }

  const subtotalSwapXlm = payouts.reduce((s, p) => s + Number(p.estimatedSend), 0);
  const feeSourceXlm = (subtotalSwapXlm * FEE_BPS) / 10_000;

  let fee: FeeQuote;
  if (FEE_IN_STABLECOIN) {
    const { records } = await server
      .strictSendPaths(SOURCE_ASSET, feeSourceXlm.toFixed(7), [FEE_ASSET])
      .call();
    const feeUsdc = records.length ? records[0].destination_amount : "0";
    fee = {
      asset: toRef(FEE_ASSET),
      amount: feeUsdc,
      bps: FEE_BPS,
      sourceCostXlm: feeSourceXlm.toFixed(7),
    };
  } else {
    fee = {
      asset: toRef(SOURCE_ASSET),
      amount: feeSourceXlm.toFixed(7),
      bps: FEE_BPS,
      sourceCostXlm: feeSourceXlm.toFixed(7),
    };
  }

  // Fee jaringan: per-op × jumlah op (payouts + 1 op fee).
  const numOps = payouts.length + 1;
  const networkFeeXlm = ((Number(BASE_FEE) * numOps) / 1e7).toFixed(7);

  const totalEstimatedXlm = (
    subtotalSwapXlm + feeSourceXlm + Number(networkFeeXlm)
  ).toFixed(7);

  const sumSendMax = payouts.reduce((s, p) => s + Number(p.sendMax), 0);
  const feeSourceMax = Number(feeSourceXlm) * (FEE_IN_STABLECOIN ? 1 + SLIPPAGE : 1);
  const totalMaxXlm = (sumSendMax + feeSourceMax + Number(networkFeeXlm)).toFixed(7);

  const breakdown: QuoteBreakdown = {
    subtotalSwapXlm: subtotalSwapXlm.toFixed(7),
    feeSourceXlm: feeSourceXlm.toFixed(7),
    networkFeeXlm,
    totalEstimatedXlm,
    totalMaxXlm,
  };

  const createdAt = Date.now();
  return {
    sourceAsset: toRef(SOURCE_ASSET),
    payouts,
    fee,
    breakdown,
    totalSourceMax: totalMaxXlm,
    createdAt,
    expiresAt: createdAt + QUOTE_TTL_MS,
  };
}

// ---------------------------------------------------------------------------
// Build ops dari quote
// ---------------------------------------------------------------------------

export function buildPayoutOps(quote: TransferQuote): xdr.Operation[] {
  const ops = quote.payouts.map((p) =>
    Operation.pathPaymentStrictReceive({
      sendAsset: SOURCE_ASSET,
      sendMax: p.sendMax,
      destination: p.destination,
      destAsset: fromRef(p.destAsset),
      destAmount: p.destAmount,
      path: p.path.map(fromRef),
    }),
  );

  if (FEE_IN_STABLECOIN) {
    ops.push(
      Operation.pathPaymentStrictReceive({
        sendAsset: SOURCE_ASSET,
        sendMax: (Number(quote.fee.sourceCostXlm) * (1 + SLIPPAGE)).toFixed(7),
        destination: PLATFORM_ACCOUNT,
        destAsset: fromRef(quote.fee.asset),
        destAmount: quote.fee.amount,
        path: [],
      }),
    );
  } else {
    ops.push(
      Operation.payment({
        destination: PLATFORM_ACCOUNT,
        asset: SOURCE_ASSET,
        amount: quote.fee.amount,
      }),
    );
  }

  return ops;
}

export function printQuote(quote: TransferQuote): void {
  const b = quote.breakdown;
  console.log("\n=== Transfer Quote ===");
  console.log("Penerima (jumlah diterima DIKUNCI, rate = harga pasar bersih):");
  for (const p of quote.payouts) {
    console.log(
      `  ${p.destination.slice(0, 6)}…  terima ${p.destAmount} ${p.destAsset.code}` +
        `  |  rate 1 ${p.destAsset.code} = ${p.rateXlmPerUnit} XLM` +
        `  |  ~${p.estimatedSend} XLM`,
    );
  }
  console.log("\nRincian biaya (dalam XLM):");
  console.log(`  Subtotal swap        : ${b.subtotalSwapXlm}`);
  console.log(
    `  Fee platform (${quote.fee.bps} bps): ${b.feeSourceXlm}` +
      (FEE_IN_STABLECOIN
        ? `  (platform terima ${quote.fee.amount} ${quote.fee.asset.code})`
        : ""),
  );
  console.log(`  Fee jaringan         : ${b.networkFeeXlm}`);
  console.log(`  ────────────────────────────`);
  console.log(`  Total estimasi       : ~${b.totalEstimatedXlm} XLM`);
  console.log(
    `  Total maksimum       : ${b.totalMaxXlm} XLM  (slippage ${SLIPPAGE * 100}%)`,
  );
  console.log(`\n  Berlaku sampai: ${new Date(quote.expiresAt).toISOString()}`);
}
