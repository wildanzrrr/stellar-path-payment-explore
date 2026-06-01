// Isi 3 AMM liquidity pool agar path-payment XLM -> mock token jalan.
//
// Topology: XLM <-> USDT <-> {EURT, IDRT}
//   - Pool 1: XLM   / USDT  (gateway dari token sumber kita)
//   - Pool 2: EURT  / USDT  (jembatan EUR)
//   - Pool 3: IDRT  / USDT  (jembatan IDR)
// Path-finding XLM -> EURT/IDRT otomatis multi-hop lewat USDT.
//
// Jalankan: bun run src/fill-liquidity.ts
//
// Harga target: ubah RATES di bawah sesuai kurs Google saat kamu jalankan.
// Pool kosong: harga awal ditentukan oleh rasio deposit pertama.

import {
  Asset,
  LiquidityPoolAsset,
  LiquidityPoolFeeV18,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  Memo,
  getLiquidityPoolId,
} from "@stellar/stellar-sdk";
import {
  server,
  NETWORK_PASSPHRASE,
  PLATFORM_KEYPAIR,
  PLATFORM_ACCOUNT,
  MOCK_USDT,
  MOCK_EURT,
  MOCK_IDRT,
} from "./lib/swappiness-core";

// ---------------------------------------------------------------------------
// HARGA TARGET — cek Google sebelum jalankan, sesuaikan kalau perlu.
// (Per 2026, taruh kurs yang masuk akal. Ini cuma jadi harga awal pool.)
// ---------------------------------------------------------------------------
const RATES = {
  XLM_USD: 0.3, // 1 XLM ≈ $0.30
  EUR_USD: 1.08, // 1 EUR ≈ $1.08
  USD_IDR: 16000, // $1 ≈ Rp 16.000  (jadi 1 IDR ≈ $0.0000625)
};

// Ukuran pool. Semakin besar, semakin kecil slippage.
// Sender mulai dengan ~10.000 XLM dari friendbot — sisakan buat tx fee & reserves.
const POOL_SIZES = {
  // XLM/USDT: harga = USDT/XLM = RATES.XLM_USD
  xlmUsdt: { xlm: 1000, usdt: 1000 * 0.3 }, // 1000 XLM + 300 USDT
  // EURT/USDT: harga = USDT/EURT = RATES.EUR_USD
  eurtUsdt: { eurt: 1000, usdt: 1000 * 1.08 }, // 1000 EURT + 1080 USDT
  // IDRT/USDT: harga = USDT/IDRT = 1/RATES.USD_IDR
  idrtUsdt: { idrt: 16_000_000, usdt: 16_000_000 / 16000 }, // 16jt IDRT + 1000 USDT
};

const FEE = LiquidityPoolFeeV18; // 30 = 0.3%

function fmt(n: number): string {
  return n.toFixed(7);
}

async function poolExists(id: string): Promise<boolean> {
  try {
    const pool = await server.liquidityPools().liquidityPoolId(id).call();
    return Number(pool.total_shares) > 0;
  } catch (e: any) {
    if (e?.response?.status === 404 || e?.name === "NotFoundError") return false;
    throw e;
  }
}

interface PoolSpec {
  label: string;
  assetA: Asset; // sudah urut canonical (XLM < alfanum4, lalu alfabet)
  assetB: Asset;
  amountA: string;
  amountB: string;
  displayPrice: number; // untuk log: harga B per 1 A (intuitif ke manusia)
}

async function main() {
  // PLATFORM yang jadi LP — supply mock token sudah di platform (lihat create-mock-tokens.ts).
  const lp = PLATFORM_KEYPAIR;
  const USDT = MOCK_USDT;
  const EURT = MOCK_EURT;
  const IDRT = MOCK_IDRT;

  // Urutan canonical: XLM (native) selalu pertama; alfanum4 lain diurut alfabet.
  // EURT < USDT, IDRT < USDT (alfabet) — jadi mock di assetA, USDT di assetB.
  const pools: PoolSpec[] = [
    {
      label: "XLM/USDT",
      assetA: Asset.native(),
      assetB: USDT,
      amountA: fmt(POOL_SIZES.xlmUsdt.xlm),
      amountB: fmt(POOL_SIZES.xlmUsdt.usdt),
      displayPrice: POOL_SIZES.xlmUsdt.usdt / POOL_SIZES.xlmUsdt.xlm,
    },
    {
      label: "EURT/USDT",
      assetA: EURT,
      assetB: USDT,
      amountA: fmt(POOL_SIZES.eurtUsdt.eurt),
      amountB: fmt(POOL_SIZES.eurtUsdt.usdt),
      displayPrice: POOL_SIZES.eurtUsdt.usdt / POOL_SIZES.eurtUsdt.eurt,
    },
    {
      label: "IDRT/USDT",
      assetA: IDRT,
      assetB: USDT,
      amountA: fmt(POOL_SIZES.idrtUsdt.idrt),
      amountB: fmt(POOL_SIZES.idrtUsdt.usdt),
      displayPrice: POOL_SIZES.idrtUsdt.usdt / POOL_SIZES.idrtUsdt.idrt,
    },
  ];

  console.log("LP (platform):", PLATFORM_ACCOUNT);
  console.log("\nPool yang akan diisi:");
  for (const p of pools) {
    const codeA = p.assetA.isNative() ? "XLM" : p.assetA.getCode();
    console.log(
      `  ${p.label.padEnd(11)}  ${p.amountA} ${codeA}` +
        `  +  ${p.amountB} ${p.assetB.getCode()}` +
        `  (harga 1 ${codeA} = ${p.displayPrice} ${p.assetB.getCode()})`,
    );
  }

  // 1) Cek pool yang sudah punya likuiditas → skip biar tidak double-deposit.
  const toFill: PoolSpec[] = [];
  for (const p of pools) {
    const poolAsset = new LiquidityPoolAsset(p.assetA, p.assetB, FEE);
    const id = getLiquidityPoolId("constant_product", poolAsset.getLiquidityPoolParameters()).toString("hex");
    if (await poolExists(id)) {
      console.log(`  ✓ ${p.label} sudah punya likuiditas, skip.`);
    } else {
      toFill.push(p);
    }
  }
  if (toFill.length === 0) {
    console.log("\nSemua pool sudah berisi. Tidak ada yang dikerjakan.");
    return;
  }

  // 2) Bangun satu tx atomic (source = platform): untuk tiap pool yang belum
  //    ada — changeTrust ke pool share asset, lalu liquidityPoolDeposit.
  const account = await server.loadAccount(PLATFORM_ACCOUNT);
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });

  for (const p of toFill) {
    const poolAsset = new LiquidityPoolAsset(p.assetA, p.assetB, FEE);
    const id = getLiquidityPoolId("constant_product", poolAsset.getLiquidityPoolParameters()).toString("hex");

    // Trust pool share (limit besar — kita pemegang LP token-nya).
    builder.addOperation(Operation.changeTrust({ asset: poolAsset, limit: "100000000000" }));

    // Deposit. Parameter minPrice/maxPrice di Stellar = rasio depositA/depositB
    // (BUKAN depositB/depositA — gampang ketuker). Untuk pool kosong, rasio
    // ini ditentukan oleh kita = amountA/amountB. ±2% toleransi untuk rounding.
    const targetAB = Number(p.amountA) / Number(p.amountB);
    builder.addOperation(
      Operation.liquidityPoolDeposit({
        liquidityPoolId: id,
        maxAmountA: p.amountA,
        maxAmountB: p.amountB,
        minPrice: (targetAB * 0.98).toFixed(7),
        maxPrice: (targetAB * 1.02).toFixed(7),
      }),
    );
  }

  const tx = builder.addMemo(Memo.text("Swappiness LP seed")).setTimeout(120).build();
  tx.sign(lp);

  console.log("\nBroadcasting…");
  const res = await server.submitTransaction(tx);
  console.log("Sukses. Hash:", res.hash);
  console.log(`Explorer: https://stellar.expert/explorer/testnet/tx/${res.hash}`);
  console.log(
    "\nSekarang path-payment XLM -> {USDT, EURT, IDRT} bisa di-quote. Jalankan get-transfer-quote.ts.",
  );
}

main().catch((e: any) => {
  const detail =
    e?.response?.data?.extras?.result_codes ?? e?.response?.data ?? e.message ?? e;
  console.error("Gagal:", detail);
  process.exit(1);
});
