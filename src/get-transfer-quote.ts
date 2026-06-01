// CASE 1 — Get transfer quote.
//
// Demo: 1 sender (XLM) -> 3 penerima dengan TOKEN BEDA-BEDA.
//   Receiver 1: 10 USDC
//   Receiver 2: 5  USDC
//   Receiver 3: 20 SRT   (kalau path-finding gagal di testnet, ganti ke USDC)
//
// Pre-flight: pastikan tiap receiver punya trustline ke token tujuannya
// (pakai helper createTrustline dari src/lib/utils.ts punya wildanzrrr).
//
// Output: cetak quote yang nyambung angkanya + tulis ke quote.json.
//
// Jalankan: bun run src/get-transfer-quote.ts

import { writeFileSync } from "node:fs";
import { Keypair, Networks, Asset } from "@stellar/stellar-sdk";
import {
  getTransferQuote,
  printQuote,
  toRef,
  server,
  MOCK_USDT,
  MOCK_EURT,
  MOCK_IDRT,
  PLATFORM_ACCOUNT,
  type RecipientInput,
} from "./lib/swappiness-core";
import { createTrustline, loadAccountFromSecret } from "./lib/utils";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Set ${name} di .env`);
  return v;
}

async function ensureFunded(publicKey: string) {
  try {
    await server.loadAccount(publicKey);
    console.log(`  ✓ ${publicKey.slice(0, 6)}… funded`);
  } catch (e: any) {
    if (e?.response?.status !== 404 && e?.name !== "NotFoundError") throw e;
    console.log(`  + ${publicKey.slice(0, 6)}… funding via friendbot…`);
    const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
    if (!res.ok) throw new Error(`Friendbot gagal: ${res.status} ${await res.text()}`);
    console.log(`    funded`);
  }
}

async function ensureTrustlineIfMissing(receiverSecret: string, asset: Asset) {
  if (asset.isNative()) return; // XLM tidak butuh trustline
  const kp = Keypair.fromSecret(receiverSecret);
  const account = await server.loadAccount(kp.publicKey());
  const has = account.balances.some(
    (b: any) =>
      b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer(),
  );
  if (has) {
    console.log(`  ✓ ${kp.publicKey().slice(0, 6)}… already trusts ${asset.getCode()}`);
    return;
  }
  console.log(
    `  + ${kp.publicKey().slice(0, 6)}… creating trustline ke ${asset.getCode()}…`,
  );
  const { keypair, account: acc } = await loadAccountFromSecret(server, receiverSecret);
  const hash = await createTrustline(
    server,
    Networks.TESTNET,
    keypair,
    acc,
    asset,
    "1000000",
    `Trust ${asset.getCode()}`,
  );
  console.log(`    tx ${hash}`);
}

async function main() {
  // 1) Derive public key tiap receiver dari secret-nya.
  const r1 = Keypair.fromSecret(requireEnv("RECEIVER_SECRET")).publicKey();
  const r2 = Keypair.fromSecret(requireEnv("RECEIVER_SECRET_2ND")).publicKey();
  const r3 = Keypair.fromSecret(requireEnv("RECEIVER_SECRET_3RD")).publicKey();

  console.log("Sender platform fee -> ", PLATFORM_ACCOUNT);
  console.log("Receivers:");
  // MIX TOKEN: tiga penerima, tiga token mock berbeda (USDT 1-hop, EURT & IDRT
  // multi-hop via USDT). Pakai mock token yang likuiditasnya kita kontrol sendiri.
  // AMM simulator di core sudah akurat untuk batch, jadi amount bisa lebih besar
  // dengan slippage tipis (0.5%). Akan kena pool depth — slippage AMM-nya sendiri
  // (bukan drift) akan tetap tercermin di rate.
  console.log(`  R1 ${r1}  -> 10  USDT`);
  console.log(`  R2 ${r2}  -> 50  EURT`);
  console.log(`  R3 ${r3}  -> 50000 IDRT`);

  // 2) Pre-flight: pastikan trustline ada untuk tiap penerima ke token tujuannya.
  console.log("\nPre-flight trustlines…");
  await ensureTrustlineIfMissing(requireEnv("RECEIVER_SECRET"), MOCK_USDT);
  await ensureTrustlineIfMissing(requireEnv("RECEIVER_SECRET_2ND"), MOCK_EURT);
  await ensureTrustlineIfMissing(requireEnv("RECEIVER_SECRET_3RD"), MOCK_IDRT);

  // 3) Susun daftar penerima dengan token tujuan masing-masing (MIX).
  const recipients: RecipientInput[] = [
    { destination: r1, destAsset: toRef(MOCK_USDT), destAmount: "10" },
    { destination: r2, destAsset: toRef(MOCK_EURT), destAmount: "50" },
    { destination: r3, destAsset: toRef(MOCK_IDRT), destAmount: "50000" },
  ];

  // 4) Quote: cari path & rate pasar, hitung sendMax + fee + total.
  console.log("\nQuoting…");
  const quote = await getTransferQuote(recipients);
  printQuote(quote);

  // 5) Simpan untuk submit-transfer.
  writeFileSync("quote.json", JSON.stringify(quote, null, 2));
  console.log("\nQuote tersimpan ke quote.json.");
  console.log("Lanjut: bun run src/submit-transfer.ts");
}

main().catch((e: any) => {
  console.error("Quote gagal:", e?.response?.data ?? e.message ?? e);
  process.exit(1);
});
